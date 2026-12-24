import { BASE_URL, CHAT, FREE_ONLY, KEYS_URL, MAX_CONCURRENCY, ORIGIN, PROVIDER_ICON, PROVIDER_ID, PROVIDER_NAME, USAGE_URL } from "./manifest.mjs"
import { accountOf, browserSignIn, expiredText, fresh, refreshAuth, REFRESH_LEAD, reissue, sameAccount } from "./auth.mjs"
import { accountHeaders, networkError } from "./http.mjs"
import { checkIn } from "./checkin.mjs"
import { adaptChat, chatHeaders, collect, explainError, jsonError } from "./chat.mjs"
import { configModels, liveModels, runtimeModel } from "./models.mjs"
import { readUsage } from "./usage.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")

async function bodyText(input, init) {
  const body = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  if (body === undefined || body === null || typeof body === "string") return body ?? ""
  return new Response(body).text()
}

export async function WorkBuddyBridgePlugin({ client, magpie } = {}, pluginOptions = {}) {
  const freeOnly = () => {
    if (typeof pluginOptions?.[FREE_ONLY.key] === "boolean") return pluginOptions[FREE_ONLY.key]
    try {
      return Boolean(magpie?.option?.(PROVIDER_ID, FREE_ONLY.key) ?? FREE_ONLY.default)
    } catch {
      return FREE_ONLY.default
    }
  }
  // 续期后旧的 refresh token 立即作废，新的必须存住，所以失败要重试
  const save = async (a) => {
    if (typeof client?.auth?.set !== "function") return
    for (let i = 0; ; i++) {
      try {
        return await client.auth.set({ path: { id: PROVIDER_ID }, body: a })
      } catch (e) {
        if (i >= 2) return console.error(`workbuddy-bridge: 保存续期后的登录失败：${e?.message ?? e}`)
        await new Promise((r) => setTimeout(r, 100 * (i + 1)))
      }
    }
  }
  const keyPage = magpie?.cardActions
    ? [
        { id: "usage", label: "Usage", labels: { zh: "用量", "zh-TW": "用量" } },
        { id: "api-keys", label: "API keys", labels: { zh: "API 密钥", "zh-TW": "API 金鑰" } },
      ]
    : undefined

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: PROVIDER_ICON,
      keysUrl: KEYS_URL,
      maxConcurrency: MAX_CONCURRENCY,
      options: [FREE_ONLY],
      same: sameAccount,
      rotating: true,
      refreshLead: REFRESH_LEAD,
      refresh: refreshAuth,
      methods: [
        { type: "oauth", label: "浏览器登录（推荐）", labels: { en: "Browser sign-in (recommended)" }, authorize: browserSignIn },
        { type: "api", label: "WorkBuddy API Key", placeholder: "www.workbuddy.ai/profile/keys" },
      ],

      async loader(getAuth) {
        if (!accountOf(await getAuth())) return {}
        return {
          baseURL: BASE_URL,
          apiKey: "",
          async fetch(input, init = {}) {
            const stored = accountOf(await getAuth())
            if (!stored) return jsonError(401, "WorkBuddy Bridge 还没有登录", "authentication_error", { "X-Magpie-Sign-In": "expired" })
            // 登录令牌只发给 WorkBuddy，其它地址一律拒绝
            const url = new URL(input instanceof Request ? input.url : String(input))
            if (url.origin !== ORIGIN) return jsonError(400, `WorkBuddy Bridge 只会把请求发到 ${ORIGIN}`)
            if (!url.pathname.endsWith("/chat/completions")) return jsonError(404, "WorkBuddy 只提供 Chat Completions 接口")

            let parsed
            try {
              parsed = JSON.parse(await bodyText(input, init))
            } catch {
              return jsonError(400, "请求内容不是有效的 JSON", "invalid_request_error")
            }
            const { chat, wantsStream } = adaptChat(parsed)
            const signal = init.signal ?? (input instanceof Request ? input.signal : undefined)
            let a = await fresh(stored, save)

            if (freeOnly()) {
              const models = await liveModels(a, { signal }).catch(() => [])
              if (!models.some((m) => m.id === chat.model && m.free))
                return jsonError(400, `已开启「仅限免模型」，${chat.model} 当前不是 0 积分（或读不到价格），请求没有发出`, "invalid_request_error")
            }

            const body = JSON.stringify(chat)
            const send = () => globalThis.fetch(url, {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...accountHeaders(a), ...chatHeaders(a, chat) },
              body,
              signal,
            })
            const refused = (res) => res.status === 401 && /invalid_token/i.test(res.headers.get("www-authenticate") ?? "")
            const signedOut = (gone) => jsonError(401, expiredText(a), "authentication_error", { "X-Magpie-Sign-In": gone ? "expired" : "kept" })

            let res
            try {
              res = await send()
              if (res.status === 401) {
                const invalid = refused(res)
                await res.body?.cancel().catch(() => {})
                const { account, gone } = await reissue(a, async () => getAuth(), save, invalid)
                if (!account) return signedOut(gone)
                a = account
                res = await send()
                if (res.status === 401) return signedOut(refused(res))
              }
            } catch (e) {
              if (signal?.aborted) throw e
              throw networkError(e)
            }
            if (!res.ok) return explainError(res)
            return wantsStream ? res : collect(res)
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        let a = accountOf(auth)
        if (!a) return { error: "还没有登录", signIn: "kept", windows: [] }
        const done = (out) => (keyPage ? { ...out, actions: keyPage } : out)
        if (a.isKey) return done({ plan: "API Key", windows: [], signIn: "kept" })
        let signIn = "kept"
        try {
          a = await fresh(a, save)
          try {
            return done({ ...(await readUsage(a)), signIn })
          } catch (e) {
            if (e?.status !== 401) throw e
            const { account, gone } = await reissue(a, async () => getAuth(), save, e.invalidToken)
            if (!account) return { error: expiredText(a), signIn: gone ? "expired" : "kept", windows: [] }
            signIn = "renewed"
            return done({ ...(await readUsage(account)), signIn })
          }
        } catch (e) {
          return { error: e?.message || "读取额度失败", signIn: "kept", windows: [] }
        }
      },

      // Magpie 的每日签到（设置 → 用量 → 插件，默认关闭）
      async checkin(getAuth) {
        let a = accountOf(await getAuth())
        if (!a) return { outcome: "failed", message: "还没有登录" }
        if (a.isKey) return { outcome: "ineligible", message: "API Key 不能签到，请改用浏览器登录" }
        a = await fresh(a, save)
        try {
          return await checkIn(a)
        } catch (e) {
          if (e?.status !== 401) throw e
          const { account, gone } = await reissue(a, async () => getAuth(), save, e.invalidToken)
          if (!account) return { outcome: gone ? "ineligible" : "failed", message: expiredText(a), signIn: gone ? "expired" : "kept" }
          try {
            return { ...(await checkIn(account)), signIn: "renewed" }
          } catch (again) {
            if (again?.status !== 401) throw again
            return { outcome: "ineligible", message: "WorkBuddy 不接受插件签到，请到官方客户端签到" }
          }
        }
      },

      async action(_getAuth, _provider, { id } = {}) {
        if (id === "usage") return { url: USAGE_URL }
        if (id === "api-keys") return { url: KEYS_URL }
        throw new Error(`未知操作：${id}`)
      },
    },

    async config(config) {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: CHAT,
        api: BASE_URL,
        website: `${ORIGIN}/`,
        keysUrl: KEYS_URL,
        ...was,
        models: { ...configModels(), ...was.models },
      }
    },

    provider: {
      id: PROVIDER_ID,
      // 必须返回以模型 id 为键的对象
      async models(provider, { auth, signal } = {}) {
        let a = accountOf(auth)
        if (!a) return provider.models
        try {
          a = await fresh(a, save)
          const all = await liveModels(a, { signal, force: true })
          const list = freeOnly() ? all.filter((m) => m.free) : all
          return Object.fromEntries(list.map((m) => [m.id, runtimeModel(m)]))
        } catch (e) {
          if (freeOnly()) throw e // 不知道价格时不能把付费模型列出来
          return Object.assign({ ...provider.models }, { [FELL_BACK]: true, [FELL_BACK_WHY]: `没读到账号的实时模型列表，显示的是内置列表。${e?.message ?? ""}` })
        }
      },
    },
  }
}
