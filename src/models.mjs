// 模型目录：登录后读账号自己的实时列表，读不到时用内置列表。
import { BASE_URL, CHAT, PROVIDER_ID } from "./manifest.mjs"
import { accountHeaders, call } from "./http.mjs"

// [id, 名称, 上下文, 输出上限, 思考档位]
const BUILT_IN = [
  ["default-model", "Default", 176000, 24000],
  ["fast-model", "Fast", 200000, 32000],
  ["balanced-model", "Balanced", 256000],
  ["primary-model", "Primary", 272000, 72000],
  ["deep-model", "Deep", 176000],
  ["gpt-5.5", "GPT-5.5", 1000000],
  ["gpt-5.4", "GPT-5.4", 272000],
  ["gpt-5.3-codex", "GPT-5.3-Codex", 272000],
  ["gemini-3.1-pro", "Gemini-3.1-Pro", 400000],
  ["gemini-3.5-flash", "Gemini-3.5-Flash", 1000000, 65536],
  ["glm-5.3", "GLM-5.3", 1000000, undefined, ["low", "high", "max"]],
  ["glm-5.2", "GLM-5.2", 1000000, 48000, ["high", "xhigh"]],
  ["hy3", "Hy3", 192000, 64000, ["low", "high"]],
  ["kimi-k3", "Kimi-K3", 1000000, 32000],
  ["kimi-k2.6", "Kimi-K2.6", 256000],
  ["minimax-m3", "MiniMax-M3", 512000],
]
// 目录说支持图片，但服务端实际会把图片删掉的模型（参考项目实测）
const NO_IMAGES = new Set(["glm-5.3-flash", "glm-5.3", "glm-5.2"])
const LEVELS = ["low", "medium", "high", "xhigh", "max"]
const CACHE_MS = 60_000

const DEFAULTS = BUILT_IN.map(([id, name, context, output, efforts]) => ({
  id, name, context, output, efforts: efforts ?? [], images: !NO_IMAGES.has(id),
}))

// "x0.34 credits"、"0.50x"、0 都要能读；读不出来就是未知，不能当成免费。
export function creditsOf(value) {
  const s = String(value ?? "").trim().toLowerCase().replace(/\s*credits?$/, "").replace(/^x|x$/g, "")
  const n = Number(s)
  return s && Number.isFinite(n) && n >= 0 ? n : undefined
}

// 整天有效的折扣按折后价算；只在部分时段有效的（如夜间免费）按原价算，免得误判成免费。
export function rateOf(model, promotions, now = Date.now()) {
  const base = creditsOf(model.credits)
  const active = (Array.isArray(promotions) ? promotions : []).filter((p) =>
    p?.kind === "discount" && p.enabled !== false && p.modelIds?.includes?.(model.id) &&
    !(Date.parse(p.schedule?.validFrom ?? "") > now) && !(Date.parse(p.schedule?.validUntil ?? "") <= now))
  const hourly = active.some((p) => p.schedule?.daily?.length)
  if (hourly) return base === 0 ? undefined : base
  const prices = active.map((p) => {
    const said = creditsOf(p.discount?.discountedCredits)
    if (said !== undefined) return said
    const factor = Number(p.discount?.factor ?? NaN)
    return factor >= 0 && base !== undefined ? base * factor : undefined
  }).filter((n) => n !== undefined)
  return prices.length ? Math.min(...prices) : base
}

function effortsOf(m) {
  const said = m.reasoning?.supportedEfforts
  let levels = Array.isArray(said) ? said.filter((e) => typeof e === "string") : []
  if (!levels.length) {
    if (m.supportsReasoning !== true) return []
    levels = LEVELS.filter((e) => ["low", "high", "max", m.reasoning?.effort].includes(e))
  }
  const canTurnOff = !m.onlyReasoning && m.reasoning?.canDisableThinking !== false
  return canTurnOff && !levels.includes("none") ? ["none", ...levels] : levels
}

export function catalogOf(cfg) {
  const all = (Array.isArray(cfg?.models) ? cfg.models : []).filter((m) => typeof m?.id === "string" && m.id)
  const agents = cfg?.agents ?? cfg?.agent?.agents ?? []
  const cli = Array.isArray(agents) ? agents.find((x) => x?.name === "cli") : null
  const listed = Array.isArray(cli?.models) ? cli.models : []
  const byId = new Map(all.map((m) => [m.id, m]))
  // 有 cli 清单就按它来，再加上企业自定义模型；没有就用全部模型
  const ids = listed.length ? [...listed, ...all.filter((m) => m.id.startsWith("custom:")).map((m) => m.id)] : all.map((m) => m.id)
  return [...new Set(ids)].map((id) => {
    const m = byId.get(id) ?? { id }
    const rate = rateOf(m, cfg.modelPromotions)
    return {
      id,
      name: m.name || id,
      context: m.maxInputTokens,
      output: m.maxOutputTokens,
      images: m.supportsImages === true && !NO_IMAGES.has(id),
      efforts: effortsOf(m),
      rate,
      free: rate === 0,
    }
  })
}

const cache = new Map()
export async function liveModels(a, { signal, force = false } = {}) {
  const key = `${a.uid}\n${a.enterpriseId ?? ""}`
  const hit = cache.get(key)
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.models
  const models = catalogOf(await call("GET", "/v3/config", { headers: accountHeaders(a), signal }))
  if (!models.length) throw new Error("WorkBuddy 没有返回模型列表")
  cache.set(key, { at: Date.now(), models })
  return models
}

const variants = (efforts) => Object.fromEntries(efforts.map((e) => [e, { reasoningEffort: e }]))

export const configModels = () => Object.fromEntries(DEFAULTS.map((m) => [m.id, {
  name: m.name,
  limit: { context: m.context, output: m.output ?? 0 },
  tool_call: true,
  attachment: m.images,
  modalities: { input: m.images ? ["text", "image"] : ["text"], output: ["text"] },
  ...(m.efforts.length ? { reasoning: true, variants: variants(m.efforts) } : {}),
}]))

export const runtimeModel = (m) => ({
  id: m.id,
  providerID: PROVIDER_ID,
  name: m.name,
  api: { id: m.id, url: BASE_URL, npm: CHAT },
  status: "active",
  headers: {},
  options: {},
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: m.context ?? 0, output: m.output ?? 0 },
  capabilities: {
    temperature: true,
    reasoning: m.efforts.length > 0,
    attachment: m.images,
    toolcall: true,
    input: { text: true, image: m.images, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    interleaved: false,
  },
  release_date: "",
  variants: variants(m.efforts),
  free: !!m.free,
  rate: m.rate ?? 0,
})
