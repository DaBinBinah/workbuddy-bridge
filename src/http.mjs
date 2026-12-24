import { CLIENT_HEADERS, HOST, ORIGIN, USER_AGENT } from "./manifest.mjs"

export const REQUEST_TIMEOUT = 20_000

export function deadline(signal, ms = REQUEST_TIMEOUT) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

// 报错会显示在界面和日志里，令牌和 key 先抹掉。
export function redact(text) {
  return String(text ?? "")
    .replace(/\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, "eyJ***")
    .replace(/\b(ck|pt|sk)_[\w.-]+/g, "$1_***")
    .replace(/(Bearer\s+)\S+/gi, "$1***")
    .slice(0, 400)
}

export function networkError(e) {
  if (e?.name === "TimeoutError") return new Error("WorkBuddy 响应超时，请稍后再试或检查代理")
  if (e?.name === "AbortError") return new Error("请求已取消")
  return new Error(`连不上 ${HOST}（${redact(e?.cause?.code || e?.message || "网络错误")}），请检查网络或代理`)
}

// 账号相关的请求头。团队账号必须带企业 id，否则会按个人账号处理。
export function accountHeaders(a) {
  const out = {
    Authorization: `Bearer ${a.access}`,
    "X-User-Id": a.uid ?? "",
    "X-Product": "SaaS",
    ...CLIENT_HEADERS,
  }
  if (a.isKey) out["X-API-Key"] = a.access
  else out["X-Domain"] = a.domain || HOST
  if (a.enterpriseId) Object.assign(out, { "X-Enterprise-Id": a.enterpriseId, "X-Tenant-Id": a.enterpriseId })
  return out
}

// WorkBuddy 的接口都返回 {code, msg, data}，code 不为 0 就是出错。
export async function call(method, path, { headers = {}, body, signal, timeoutMs } = {}) {
  let res, text
  try {
    res = await globalThis.fetch(ORIGIN + path, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: deadline(signal, timeoutMs),
    })
    text = await res.text()
  } catch (e) {
    if (signal?.aborted) throw signal.reason ?? e
    throw networkError(e)
  }
  let env = null
  try {
    env = JSON.parse(text)
  } catch {}
  const code = Number.parseInt(env?.code, 10) || 0
  if (res.ok && env && !code) return env.data ?? null
  const said = redact(env?.msg || env?.message || env?.error?.message || "")
  const why = said || (res.ok ? "返回了无法识别的内容" : `HTTP ${res.status}`)
  throw Object.assign(new Error(`WorkBuddy：${why}${code ? `（${code}）` : ""}`), {
    answered: true,
    status: res.status,
    code,
    // 服务端明确说令牌本身无效，才算登录失效
    invalidToken: res.status === 401 && /invalid_token/i.test(res.headers.get("www-authenticate") ?? ""),
  })
}
