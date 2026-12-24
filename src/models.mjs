// 模型目录：登录后读账号自己的实时列表，读不到时用内置列表。
import { BASE_URL, CHAT, PROVIDER_ID } from "./manifest.mjs"
import { accountHeaders, call } from "./http.mjs"

// 读不到实时列表时的备用，取自 2026-12-24 真实账号的列表
// [id, 名称, 上下文, 输出上限, 思考档位]
const BUILT_IN = [
  ["auto", "Fast", 176000, 24000],
  ["max-model", "Max", 272000, 72000],
  ["hy4std", "Hy4", 960000, 64000, ["high"]],
  ["hy4flash", "Hy4 flash", 960000, 64000, ["high"]],
  ["hy4flash-free", "Hy4 flash", 960000, 64000, ["high"]],
  ["deepseek-v4.1-flash-sg", "DeepSeek-V4.1-Flash", 1000000, 128000, ["low", "high", "max"]],
  ["deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 1000000, 393216, ["low", "high", "max"]],
  ["kimi-k3.2-flash", "Kimi-K3.2-Flash", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["kimi-k3.2-flash-paid", "Kimi-K3.2-Flash", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["qwen4-max", "Qwen4-Max", 1000000, 128000, ["low", "high", "xhigh"]],
  ["gpt-6.3-astra", "GPT-6.3-Astra", 1000000, 128000, ["low", "medium", "high", "xhigh"]],
  ["gpt-6.2-astra", "GPT-6.2-Astra", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6-astra", "GPT-6-Astra", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6.2-sol", "GPT-6.2-Sol", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6.1-sol", "GPT-6.1-Sol", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6-sol", "GPT-6-Sol", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6.1-terra", "GPT-6.1-Terra", 1000000, 128000],
  ["gpt-6-luna", "GPT-6-Luna", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-5.6-sol", "GPT-5.6-Sol", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-5.6-terra", "GPT-5.6-Terra", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-5.6-luna", "GPT-5.6-Luna", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["grok-4.7", "Grok-4.7", 500000, 128000, ["low", "medium", "high", "xhigh"]],
  ["gemini-3.8-flash", "Gemini-3.8-Flash", 1000000, 65536, ["low", "medium", "high"]],
  ["gemini-4-hydrogen", "Gemini-4-Hydrogen", 1000000, 65536, ["low", "medium", "high", "xhigh"]],
  ["gemini-4-argon", "Gemini-4-Argon", 1000000, 65536, ["low", "medium", "high"]],
  ["glm-5.4", "GLM-5.4", 1000000, 32768, ["low", "high", "max"]],
  ["glm-5.3", "GLM-5.3", 1000000, 64000, ["low", "high", "max"]],
  ["glm-5.3-flash", "GLM-5.3-Flash", 1000000, 131072, ["low", "high", "max"]],
  ["kimi-k3.1-pro", "Kimi-K3.1-Pro", 1000000, 32000, ["low", "high", "max"]],
  ["kimi-k3.1-pro-highspeed", "Kimi-K3.1-Pro-Highspeed", 1000000, 32000, ["low", "high", "max"]],
  ["kimi-k3", "Kimi-K3", 1000000, 32000],
  ["minimax-m4", "MiniMax-M4", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["minimax-m3.1-flash", "MiniMax-M3.1-Flash", 1000000, 128000, ["low", "medium", "high", "xhigh", "max"]],
  ["step-5", "Step-5", 1000000, 64000, ["low", "medium", "high", "xhigh", "max"]],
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

// 只对付费套餐开放的模型（角标为 Pro Only）；「订阅优先」只是排队靠后，不算
const isExclusive = (t) => t?.enabled !== false && /only|专属|仅限/i.test(`${t?.badge?.label ?? ""} ${t?.badge?.labelEn ?? ""}`)

export function catalogOf(cfg) {
  const all = (Array.isArray(cfg?.models) ? cfg.models : []).filter((m) => typeof m?.id === "string" && m.id)
  const agents = cfg?.agents ?? cfg?.agent?.agents ?? []
  const cli = Array.isArray(agents) ? agents.find((x) => x?.name === "cli") : null
  const listed = Array.isArray(cli?.models) ? cli.models : []
  const byId = new Map(all.map((m) => [m.id, m]))
  // 有 cli 清单就按它来，再加上企业自定义模型；没有就用全部模型
  const ids = listed.length ? [...listed, ...all.filter((m) => m.id.startsWith("custom:")).map((m) => m.id)] : all.map((m) => m.id)
  const tiers = (Array.isArray(cfg?.modelTiers) ? cfg.modelTiers : []).filter(isExclusive)
  const pro = new Set(tiers.flatMap((t) => (Array.isArray(t.modelIds) ? t.modelIds : [])))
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
      pro: pro.has(id),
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
  // 在名字上标出限免和 Pro 专属，列表里一眼能区分
  name: m.name + (m.free ? "（限免）" : m.pro ? "（Pro）" : ""),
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
