#!/usr/bin/env node
// 体检：插件装没装、登没登录、额度还剩多少、模型通不通。
// 只访问 WorkBuddy 和本机 Magpie 网关，不读取任何凭证文件；--chat 会真实发一条消息（消耗少量额度）。
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { HOST, ORIGIN, PACKAGE_NAME, PLUGIN_VERSION, PROVIDER_ID } from "../src/manifest.mjs"
import { redact } from "../src/http.mjs"

const DEFAULT_GATEWAY = "http://127.0.0.1:3425"
const CHEAP = ["deepseek-v4.1-flash", "hy3", "fast-model", "default-model"]

export async function runDoctor({ gateway = DEFAULT_GATEWAY, chat = false, fetchImpl = fetch, log = console.log } = {}) {
  let failures = 0
  const report = (level, title, detail = "") => {
    if (level === "fail") failures++
    log(`${{ ok: "✅", warn: "⚠️ ", fail: "❌" }[level]} ${title}${detail ? `\n   ${detail}` : ""}`)
  }
  const get = async (url, init = {}, ms = 15_000) => {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(ms) })
    return { status: res.status, ok: res.ok, body: await res.json().catch(() => null) }
  }
  log(`workbuddy-bridge ${PLUGIN_VERSION} 体检\n`)

  try {
    // 不带登录访问，只看服务是否可达。
    const { status } = await get(`${ORIGIN}/v3/config`)
    if (status < 500) report("ok", `能连上 ${HOST}`)
    else report("fail", `${HOST} 返回 HTTP ${status}`, "可能在维护，请稍后再试")
  } catch (e) {
    report("fail", `连不上 ${HOST}`, `检查网络 / 代理（${redact(e?.message)}）`)
  }

  let ready = false
  let ids = []
  try {
    const models = await get(`${gateway}/v1/models`)
    ids = (models.body?.data ?? []).map((m) => String(m?.id ?? "")).filter((id) => id.startsWith(`${PROVIDER_ID}/`))
    if (!models.ok) report("fail", `Magpie 网关返回 HTTP ${models.status}`, gateway)
    else if (ids.length) report("ok", `Magpie 里有 ${ids.length} 个 WorkBuddy 模型`)
    else report("warn", "Magpie 里还没有 WorkBuddy 模型", `没安装：magpie plugin add ${PACKAGE_NAME}；没登录：magpie plugin login ${PROVIDER_ID}`)
    if (models.ok) {
      const quotas = await get(`${gateway}/v1/magpie/quotas`, {}, 30_000)
      const card = (quotas.body?.data ?? []).find((q) => q?.provider === PROVIDER_ID)
      if (!card) report("fail", "还没登录", `运行：magpie plugin login ${PROVIDER_ID}`)
      else if (card.error) report("fail", `账号有问题：${redact(card.error)}`, `可尝试重新登录：magpie plugin login ${PROVIDER_ID}`)
      else {
        ready = true
        const detail = (card.windows ?? []).map((w) => `${w.name} ${w.display ?? (Number.isFinite(w.used) ? `已用 ${Math.round(w.used)}%` : "")}`)
        report("ok", `已登录${card.plan ? `（${card.plan}）` : ""}`, detail.join("；"))
      }
    }
  } catch (e) {
    report("fail", "没检测到本机 Magpie 网关", `地址 ${gateway}，可用 MAGPIE_GATEWAY 指定（${redact(e?.message)}）`)
  }

  if (chat && ready) {
    const started = Date.now()
    // 优先挑便宜的模型来测，列表里没有就用第一个
    const model = CHEAP.map((id) => `${PROVIDER_ID}/${id}`).find((id) => ids.includes(id)) ?? ids[0]
    try {
      const res = await get(`${gateway}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "只回复 OK" }] }),
      }, 120_000)
      const reply = String(res.body?.choices?.[0]?.message?.content ?? "").trim()
      if (res.ok && reply) report("ok", `${model} 回复正常（${((Date.now() - started) / 1000).toFixed(1)} 秒）`, reply.slice(0, 60))
      else report("fail", `对话失败：HTTP ${res.status}`, redact(res.body?.error?.message ?? ""))
    } catch (e) {
      report("fail", "对话请求失败", redact(e?.message))
    }
  } else if (chat) report("warn", "跳过对话测试", "先解决上面的问题")

  log(failures ? `\n有 ${failures} 项需要处理` : "\n体检完成，没有发现故障")
  return { ok: failures === 0 }
}

// npx 会通过软链接启动，所以比较真实路径。
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ok } = await runDoctor({
    gateway: (process.env.MAGPIE_GATEWAY || DEFAULT_GATEWAY).replace(/\/+$/, ""),
    chat: process.argv.includes("--chat"),
  })
  process.exitCode = ok ? 0 : 1
}
