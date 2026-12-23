// 登录与续期。浏览器登录由 WorkBuddy 自己的网页完成，插件接触不到密码。
import { HOST, KEYS_URL, PROVIDER_ID, SIGN_IN_PLATFORM } from "./manifest.mjs"
import { accountHeaders, call } from "./http.mjs"

const SIGN_IN_LIMIT = 5 * 60_000
const POLL_MS = 1000
const EARLY_MS = 60_000
const HOLD_MS = 5 * 60_000
const KEEP_RENEWED_MS = 60_000
export const REFRESH_LEAD = 5 * 60_000
const TOKEN_FIELDS = ["access", "refresh", "expires", "refreshExpiresAt", "domain"]

const failed = (error) => ({ type: "failed", error })
const text = (v) => (typeof v === "string" ? v.trim() : "")

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => (clearTimeout(timer), reject(signal.reason))
    const timer = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms)
    if (signal?.aborted) stop()
    else signal?.addEventListener("abort", stop, { once: true })
  })
}

function claims(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")) ?? {}
  } catch {
    return {}
  }
}

// 绝对时间可能是毫秒也可能是秒；两种都说不通（早于 2001 年或 20 年以后）就当不知道。
export function epochMs(value) {
  const n = Number(value)
  for (const ms of [n, n * 1000]) if (ms > 1e12 && ms < Date.now() + 20 * 365 * 86400_000) return Math.round(ms)
  return 0
}

export function applyTokens(a, got, now = Date.now()) {
  const end = (at, inSec, token) => epochMs(at) || (Number(inSec) > 0 ? now + Number(inSec) * 1000 : 0) || epochMs(claims(token).exp)
  const out = { ...a, access: got.accessToken, expires: end(got.expiresAt, got.expiresIn, got.accessToken) }
  if (got.domain) out.domain = got.domain
  if (got.refreshToken) {
    out.refresh = got.refreshToken
    out.refreshExpiresAt = end(got.refreshExpiresAt, got.refreshExpiresIn, got.refreshToken)
  }
  return out
}

// 把 Magpie / OpenCode 存下来的登录变成请求用的账号；没登录返回 null。
export function accountOf(auth) {
  if (auth?.type === "api") {
    const key = text(auth.key)
    // API Key 没有用户 id，按 WorkBuddy CLI 的约定用 key 的末 8 位代替
    return key ? { access: key, uid: `anonymous_${key.slice(-8)}`, isKey: true } : null
  }
  return auth?.type === "oauth" && auth.access ? { ...auth } : null
}

// ---- 续期 ----

const refreshable = (a) => !a.isKey && !!a.refresh && !(epochMs(a.refreshExpiresAt) && epochMs(a.refreshExpiresAt) <= Date.now())

// 一个 refresh token 只能用一次：同时来的请求共用一次续期，刚续完的一分钟内直接复用结果。
const renewals = new Map()
export function renew(a, save) {
  const key = a.refresh
  let entry = renewals.get(key)
  if (!entry) {
    entry = (async () => {
      const got = await call("POST", "/v2/plugin/auth/token/refresh", {
        headers: {
          "X-Refresh-Token": a.refresh,
          "X-Auth-Refresh-Source": "plugin",
          "X-Domain": a.domain || HOST,
          ...(a.enterpriseId ? { "X-Enterprise-Id": a.enterpriseId, "X-Tenant-Id": a.enterpriseId } : {}),
        },
        body: {},
      })
      if (!got?.accessToken) throw new Error("WorkBuddy 续期时没有返回新令牌")
      const next = applyTokens(a, got)
      await save?.(next)
      return next
    })()
    renewals.set(key, entry)
    const drop = () => renewals.get(key) === entry && renewals.delete(key)
    entry.then(() => setTimeout(drop, KEEP_RENEWED_MS).unref?.(), drop)
  }
  return entry.then((next) => ({ ...a, ...Object.fromEntries(TOKEN_FIELDS.map((k) => [k, next[k]])) }))
}

// 令牌快到期必须续；寿命过了三分之二也提前续，避免久不使用后 refresh token 一起过期。
function due(a) {
  const { iat, exp } = claims(a.access)
  const expires = epochMs(a.expires) || epochMs(exp)
  if (!expires) return "no"
  const left = expires - Date.now()
  if (left <= EARLY_MS) return "now"
  const life = exp > iat ? (exp - iat) * 1000 : 0
  return life && left < life / 3 ? "soon" : "no"
}

const held = new Map()
export async function fresh(a, save) {
  const when = a.isKey ? "no" : due(a)
  if (when === "no" || !refreshable(a)) return a
  if (when === "soon" && held.get(a.refresh) > Date.now()) return a
  try {
    return await renew(a, save)
  } catch {
    // 续期失败先用旧令牌；真失效时由 401 处理给出提示
    held.set(a.refresh, Date.now() + HOLD_MS)
    return a
  }
}

// 被 401 后的处理：换到新令牌返回 {account}，否则返回 {gone}（登录是否确定失效）。
export async function reissue(a, getAuth, save, invalidToken) {
  if (a.isKey) return { gone: invalidToken }
  const newer = async () => {
    const now = accountOf(await getAuth().catch(() => null))
    return now && !now.isKey && now.access !== a.access ? now : null
  }
  const saved = await newer()
  if (saved) return { account: saved }
  if (!refreshable(a)) return { gone: invalidToken }
  try {
    const account = await renew(a, save)
    return account.access === a.access ? { gone: false } : { account }
  } catch (e) {
    const refused = e?.status === 401 || /invalid_grant/i.test(e?.message ?? "")
    if (!refused) return { gone: false }
    await sleep(500) // 可能是另一个进程刚用掉它，等它存好再看一眼
    const late = await newer()
    return late ? { account: late } : { gone: true }
  }
}

// Magpie 到期前主动调用，返回变化的字段，由 Magpie 保存。
export async function refreshAuth(auth) {
  const a = accountOf(auth)
  if (!a || a.isKey || !a.refresh) return undefined
  if (!refreshable(a)) throw new Error("WorkBuddy 登录已过期，请重新登录")
  const next = await renew(a)
  const changed = TOKEN_FIELDS.filter((k) => next[k] !== undefined && next[k] !== auth[k])
  return changed.length ? Object.fromEntries(changed.map((k) => [k, next[k]])) : undefined
}

// 同一个人的个人账号和团队账号 uid 相同，要连企业 id 一起比。
export function sameAccount(a, b) {
  if (a?.type !== "oauth" || b?.type !== "oauth" || !a.uid || !b.uid) return undefined
  return a.uid === b.uid && (a.enterpriseId ?? "") === (b.enterpriseId ?? "")
}

// ---- 浏览器登录 ----

// 轮询直到网页那边完成；pending 是服务端表示「还没好」的错误码。
async function until(path, headers, pending, end, signal, pollMs) {
  let missed = 0
  while (Date.now() < end) {
    signal?.throwIfAborted()
    try {
      const data = await call("GET", path, { headers, signal })
      missed = 0
      if (data && Object.keys(data).length) return data
    } catch (e) {
      if (signal?.aborted) throw e
      if (e.answered && e.code !== pending && ![408, 429].includes(e.status)) throw e
      if (!e.answered && ++missed >= 3) throw e
    }
    await sleep(pollMs, signal)
  }
  throw new Error("等待登录超时。如果网页提示已登录却没有反应，请在网页上退出或用无痕窗口再试一次。")
}

async function enterpriseOf(a, who) {
  const own = text(who?.enterpriseId)
  const type = text(who?.type).toLowerCase()
  if (own || !type || type === "personal") return { id: own, name: text(who?.enterpriseName) }
  try {
    const list = await call("GET", "/v2/plugin/accounts", { headers: accountHeaders(a) })
    const mine = (list?.accounts ?? []).filter((x) => x?.uid === who.uid && text(x.enterpriseId))
    const same = mine.filter((x) => text(x.type).toLowerCase() === type)
    const pick = same.length === 1 ? same[0] : mine.length === 1 ? mine[0] : null
    return { id: text(pick?.enterpriseId), name: text(pick?.enterpriseName) }
  } catch {
    return { id: "", name: "" }
  }
}

export async function browserSignIn(_inputs, { pollMs = POLL_MS, limitMs = SIGN_IN_LIMIT } = {}) {
  const begun = await call("POST", `/v2/plugin/auth/state?platform=${SIGN_IN_PLATFORM}`, { body: {} })
  if (!begun?.state || !begun?.authUrl) throw new Error("WorkBuddy 没有返回登录页地址")
  const url = new URL(begun.authUrl)
  if (url.protocol !== "https:" || url.host !== HOST) throw new Error("WorkBuddy 返回的登录页地址不可信，已停止登录")
  return {
    url: url.toString(),
    instructions: "在浏览器里登录 WorkBuddy，完成后这里会自动继续。",
    method: "auto",
    async callback(_code, { signal } = {}) {
      try {
        const end = Date.now() + limitMs
        const state = encodeURIComponent(begun.state)
        const token = await until(`/v2/plugin/auth/token?state=${state}`, {}, 11217, end, signal, pollMs)
        if (!token.accessToken) return failed("WorkBuddy 没有返回登录令牌，请重试")
        const a = applyTokens({}, token)
        const who = await until(`/v2/plugin/login/account?state=${state}`, {
          Authorization: `Bearer ${a.access}`,
          "X-Domain": a.domain || HOST,
        }, 12151, end, signal, pollMs)
        a.uid = text(who.uid)
        const team = await enterpriseOf(a, who)
        const person = text(who.nickname) || text(who.phoneNumber) || a.uid || "WorkBuddy"
        return {
          type: "success",
          provider: PROVIDER_ID,
          refresh: a.refresh ?? "",
          access: a.access,
          expires: a.expires,
          accountId: team.id ? `${person} · ${team.name || team.id.slice(-6)}` : person,
          uid: a.uid,
          domain: a.domain ?? "",
          ...(team.id ? { enterpriseId: team.id } : {}),
          ...(a.refreshExpiresAt ? { refreshExpiresAt: a.refreshExpiresAt } : {}),
        }
      } catch (e) {
        return failed(e?.message || "登录失败")
      }
    },
  }
}

export const expiredText = (a) =>
  a.isKey
    ? `WorkBuddy 不接受这个 API Key，请到 ${KEYS_URL} 检查后重新添加。`
    : "WorkBuddy 登录已失效，请在 Magpie 里重新登录这个账号。"
