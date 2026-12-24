// 对话请求的格式适配与报错说明。
// 只做格式上的必要转换；提示词原样发送，被 WorkBuddy 拒绝时如实告诉用户。
import { createHash, randomBytes } from "node:crypto"
import { redact } from "./http.mjs"

const DEFAULT_SYSTEM = "You are a helpful assistant."

export const jsonError = (status, message, type = "workbuddy_bridge_error", headers = {}) =>
  new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

// 对话还要带用途和会话编号，缺了会被当成非官方渠道拒绝（11128 request illegal）。
// 同一段对话（同账号、同开头）用同一个会话编号，每次请求各有自己的编号。
export function chatHeaders(a, chat) {
  const first = chat.messages.find((m) => m?.role === "user")?.content ?? ""
  const message = randomBytes(16).toString("hex")
  return {
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "X-Conversation-ID": createHash("sha256").update(JSON.stringify([a.uid, a.enterpriseId ?? "", first])).digest("hex").slice(0, 32),
    "X-Conversation-Request-ID": randomBytes(16).toString("hex"),
    "X-Conversation-Message-ID": message,
    "X-Request-ID": message,
  }
}

export function adaptChat(input) {
  const chat = { ...input }
  const wantsStream = chat.stream === true
  chat.stream = true // WorkBuddy 只支持流式

  if (chat.max_completion_tokens !== undefined) {
    chat.max_tokens ??= chat.max_completion_tokens
    delete chat.max_completion_tokens
  }
  // 必须以 system 消息开头，且不认识 developer 角色
  const messages = (Array.isArray(chat.messages) ? chat.messages : []).map((m) => (m?.role === "developer" ? { ...m, role: "system" } : m))
  chat.messages = messages[0]?.role === "system" ? messages : [{ role: "system", content: DEFAULT_SYSTEM }, ...messages]

  // tool_choice 只接受字符串：auto / required / 工具名
  if ("tool_choice" in chat) {
    const c = chat.tool_choice
    const kind = typeof c === "string" ? c : c?.type
    if (kind === "none") {
      delete chat.tool_choice
      delete chat.tools
    } else if (typeof c !== "string") {
      const choice = kind === "function" ? c.function?.name || "auto" : ["auto", "required"].includes(kind) ? kind : undefined
      if (choice) chat.tool_choice = choice
      else delete chat.tool_choice
    }
  }
  return { chat, wantsStream }
}

const REASONS = [
  {
    match: (text) => /unapproved channel|illegal api invocation/i.test(text),
    type: "permission_error",
    hint: "WorkBuddy 不允许这个客户端的提示词（多见于 Claude Code、Codex、DSH）。本插件不会改写提示词，请换 OpenCode、Pi 等客户端，或换别的供应商。",
  },
  {
    match: (text, codes) => codes.has(11128) && !/first message/i.test(text),
    type: "permission_error",
    hint: "WorkBuddy 的渠道校验没通过，可能是它更新了规则。请先更新本插件；仍不行请到 GitHub 提 Issue。",
  },
  {
    match: (text, codes) => codes.has(11140) || /restricted due to unusual activity|账号存在异常行为/i.test(text),
    type: "permission_error",
    hint: "WorkBuddy 因异常活动限制了这个账号，请到 WorkBuddy 里提交反馈申诉。",
  },
  {
    match: (text, codes) => codes.has(14018) || /credits exhausted|额度已用尽/i.test(text),
    type: "insufficient_quota",
    hint: "积分已用完。WorkBuddy 的 0 积分模型也要求账号有可用的积分包。",
  },
]

export async function explainError(res) {
  const text = await res.text().catch(() => "")
  let body = null
  try {
    body = JSON.parse(text)
  } catch {}
  const at = body?.error && typeof body.error === "object" ? body.error : body ?? {}
  const codes = new Set([body?.code, at.code, at.internal_code, at.data?.code].map(Number).filter(Boolean))
  const said = [at.message, at.msg, at.data?.msg, typeof body?.error === "string" ? body.error : "", body?.msg].find((v) => typeof v === "string" && v.trim())
  const detail = typeof body?.extError?.message === "string" ? body.extError.message : ""
  const message = redact([said || (body || /^\s*</.test(text) ? "" : text) || `HTTP ${res.status}`, detail].filter(Boolean).join("：")) + (codes.size ? `（${[...codes].join(" / ")}）` : "")
  const reason = REASONS.find((r) => r.match(text, codes))
  const retry = res.headers.get("retry-after")
  return jsonError(res.status, reason ? `${message} — ${reason.hint}` : message, reason?.type ?? "upstream_error", {
    "X-Magpie-Sign-In": "kept",
    ...(retry ? { "retry-after": retry } : {}),
  })
}

// 客户端要的是非流式：把流合并成一个完整回复。
export async function collect(res) {
  const out = { id: "", object: "chat.completion", created: 0, model: "", choices: [] }
  const choices = new Map()
  let error = null
  const take = (line) => {
    if (!line.startsWith("data:")) return
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") return
    let chunk
    try {
      chunk = JSON.parse(data)
    } catch {
      return
    }
    if (chunk.error) error = chunk.error
    for (const k of ["id", "created", "model"]) if (chunk[k]) out[k] = chunk[k]
    if (chunk.usage) out.usage = chunk.usage
    for (const c of chunk.choices ?? []) {
      const index = c.index ?? 0
      if (!choices.has(index)) choices.set(index, { index, message: { role: "assistant", content: "" }, finish_reason: null, tools: new Map() })
      const mine = choices.get(index)
      if (c.finish_reason) mine.finish_reason = c.finish_reason
      const d = c.delta ?? {}
      if (typeof d.content === "string") mine.message.content += d.content
      if (typeof d.reasoning_content === "string") mine.message.reasoning_content = (mine.message.reasoning_content ?? "") + d.reasoning_content
      for (const t of d.tool_calls ?? []) {
        const i = t.index ?? 0
        if (!mine.tools.has(i)) mine.tools.set(i, { id: "", type: "function", function: { name: "", arguments: "" } })
        const tool = mine.tools.get(i)
        if (t.id) tool.id = t.id
        if (t.function?.name) tool.function.name = t.function.name
        if (t.function?.arguments) tool.function.arguments += t.function.arguments
      }
    }
  }
  const decoder = new TextDecoder()
  let rest = ""
  for await (const part of res.body ?? []) {
    const lines = (rest + decoder.decode(part, { stream: true })).split(/\r?\n/)
    rest = lines.pop()
    lines.forEach(take)
  }
  take(rest + decoder.decode())
  if (error || !choices.size) return jsonError(502, redact(error?.message ?? error ?? "WorkBuddy 返回了空回复"), "upstream_error")
  out.choices = [...choices.values()].map(({ tools, ...c }) => {
    if (tools.size) c.message.tool_calls = [...tools.values()]
    if (tools.size && !c.message.content) c.message.content = null
    return c
  })
  return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } })
}
