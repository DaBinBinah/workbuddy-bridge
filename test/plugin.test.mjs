import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import * as entry from "../opencode.mjs"
import v2 from "../opencode2.mjs"
import { applyTokens, browserSignIn, epochMs, refreshAuth, sameAccount } from "../src/auth.mjs"
import { adaptChat } from "../src/chat.mjs"
import { checkIn } from "../src/checkin.mjs"
import { redact } from "../src/http.mjs"
import { USER_AGENT } from "../src/manifest.mjs"
import { catalogOf, creditsOf, rateOf, runtimeModel } from "../src/models.mjs"
import { buildTeamUsage, buildUsage } from "../src/usage.mjs"

const real = globalThis.fetch
afterEach(() => (globalThis.fetch = real))

const DAY = 86400_000
const ok = (data) => new Response(JSON.stringify({ code: 0, msg: "OK", data }), { status: 200 })
const fail = (status, code, msg, headers) => new Response(JSON.stringify({ code, msg }), { status, headers })
const sse = (...chunks) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
const jwt = (iat, exp) => `h.${Buffer.from(JSON.stringify({ iat: iat / 1000, exp: exp / 1000 })).toString("base64url")}.s`

// 路由表：路径 → 处理函数；记录每个请求。
function serve(routes) {
  const log = []
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url)
    const req = { host: u.host, path: u.pathname, search: u.search, headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : undefined }
    log.push(req)
    const route = routes[u.pathname]
    if (!route) return new Response("not found", { status: 404 })
    return route(req, log.filter((r) => r.path === u.pathname).length)
  }
  return log
}

let n = 0
const signIn = (extra = {}) => ({ type: "oauth", access: `a${++n}`, refresh: `r${n}`, expires: Date.now() + 20 * DAY, uid: `u${n}`, domain: "www.workbuddy.ai", ...extra })
const CONFIG = {
  agents: [{ name: "cli", models: ["free-one", "paid-one"] }],
  models: [
    { id: "free-one", name: "Free One", credits: "x0.00", maxInputTokens: 1000, maxOutputTokens: 100, supportsImages: true, supportsReasoning: true, reasoning: { supportedEfforts: ["low", "high"] } },
    { id: "paid-one", name: "Paid One", credits: "x0.34 credits" },
    { id: "hidden", name: "Hidden" },
    { id: "custom:a|b", name: "Team model" },
  ],
}

async function open(auth, options = {}, saved = []) {
  let current = auth
  const client = { auth: { set: async ({ body }) => void (saved.push(body), (current = body)) } }
  const plugin = await entry.WorkBuddyBridgePlugin({ client }, options)
  const getAuth = async () => current
  const { fetch } = await plugin.auth.loader(getAuth)
  const chat = (body, url = "https://www.workbuddy.ai/v2/chat/completions") => fetch(url, { method: "POST", body: JSON.stringify(body) })
  return { plugin, getAuth, chat, saved }
}
const ask = { model: "paid-one", messages: [{ role: "user", content: "hi" }] }

test("入口只导出插件函数，2.x 入口可加载", () => {
  assert.deepEqual(Object.keys(entry), ["WorkBuddyBridgePlugin"])
  assert.equal(typeof v2.setup, "function")
})

test("浏览器登录：等待 → 令牌 → 账号，团队账号带企业 id", async () => {
  serve({
    "/v2/plugin/auth/state": () => ok({ state: "S", authUrl: "https://www.workbuddy.ai/login?platform=workbuddy-ai&state=S" }),
    "/v2/plugin/auth/token": (_r, i) => (i < 3 ? fail(200, 11217, "not yet") : ok({ accessToken: "A", refreshToken: "R", expiresIn: 3600, domain: "www.workbuddy.ai" })),
    "/v2/plugin/login/account": () => ok({ uid: "U", nickname: "小明", type: "team", enterpriseId: "E1", enterpriseName: "某公司" }),
  })
  const flow = await browserSignIn({}, { pollMs: 1 })
  const got = await flow.callback()
  assert.equal(got.type, "success")
  assert.deepEqual([got.access, got.refresh, got.uid, got.enterpriseId, got.accountId], ["A", "R", "U", "E1", "小明 · 某公司"])
  assert.ok(got.expires > Date.now())
})

test("浏览器登录：地址不是 workbuddy.ai 就停止；超时与取消都会结束", async () => {
  serve({ "/v2/plugin/auth/state": () => ok({ state: "S", authUrl: "https://evil.example/login" }) })
  await assert.rejects(browserSignIn(), /不可信/)
  serve({
    "/v2/plugin/auth/state": () => ok({ state: "S", authUrl: "https://www.workbuddy.ai/login" }),
    "/v2/plugin/auth/token": () => fail(200, 11217, "not yet"),
  })
  assert.match((await (await browserSignIn({}, { pollMs: 1, limitMs: 20 })).callback()).error, /超时/)
  const stop = new AbortController()
  const waiting = (await browserSignIn({}, { pollMs: 1000 })).callback("", { signal: stop.signal })
  setTimeout(() => stop.abort(), 20)
  assert.equal((await waiting).type, "failed")
})

test("对话：带客户端标识与会话编号，提示词原样发送，流式直接透传", async () => {
  const log = serve({ "/v2/chat/completions": () => sse({ choices: [{ delta: { content: "你好" } }] }) })
  const { chat } = await open(signIn({ enterpriseId: "E" }))
  const system = "You are an AI agent powered by DeepSeek Harness."
  const res = await chat({ ...ask, stream: true, messages: [{ role: "system", content: system }, ...ask.messages] })
  assert.match(await res.text(), /你好/)
  const [req] = log
  assert.equal(req.body.messages[0].content, system)
  assert.match(req.headers.get("user-agent"), /^WorkBuddy\/[\d.]+ workbuddy-ai\//)
  assert.ok(req.headers.get("user-agent").endsWith(USER_AGENT))
  assert.equal(req.headers.get("x-agent-purpose"), "conversation")
  assert.equal(req.headers.get("x-enterprise-id"), "E")
  assert.equal(req.headers.get("x-api-key"), null)
  assert.equal(log.length, 1)
  // 同一段对话会话编号不变，请求编号每次不同
  await (await chat({ ...ask, stream: true, messages: [...ask.messages, { role: "assistant", content: "你好" }, { role: "user", content: "再来" }] })).text()
  assert.equal(log[1].headers.get("x-conversation-id"), req.headers.get("x-conversation-id"))
  assert.notEqual(log[1].headers.get("x-request-id"), req.headers.get("x-request-id"))
})

test("非流式请求：自动改流式再合并，含思考与工具调用", async () => {
  const log = serve({
    "/v2/chat/completions": () => sse(
      { id: "c1", model: "paid-one", choices: [{ index: 0, delta: { reasoning_content: "想" } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "ls", arguments: '{"a"' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { total_tokens: 9 } },
    ),
  })
  const { chat } = await open(signIn())
  const out = await (await chat(ask)).json()
  assert.equal(log[0].body.stream, true)
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.equal(out.choices[0].message.reasoning_content, "想")
  assert.deepEqual(out.choices[0].message.tool_calls, [{ id: "t1", type: "function", function: { name: "ls", arguments: '{"a":1}' } }])
  assert.equal(out.usage.total_tokens, 9)
})

test("请求格式：system 开头、developer、max_tokens、tool_choice", () => {
  const { chat } = adaptChat({ messages: [{ role: "user", content: "x" }], max_completion_tokens: 5, tool_choice: { type: "function", function: { name: "f" } }, tools: [1] })
  assert.equal(chat.messages[0].role, "system")
  assert.equal(chat.max_tokens, 5)
  assert.ok(!("max_completion_tokens" in chat))
  assert.equal(chat.tool_choice, "f")
  assert.equal(adaptChat({ messages: [{ role: "developer", content: "x" }] }).chat.messages[0].role, "system")
  const none = adaptChat({ messages: [], tool_choice: "none", tools: [1] }).chat
  assert.ok(!("tools" in none) && !("tool_choice" in none))
  assert.equal(adaptChat({ messages: [], tool_choice: "auto" }).chat.tool_choice, "auto")
})

test("401：续期一次后重发并保存；同时到达的请求只续一次", async () => {
  const auth = signIn()
  const log = serve({
    "/v2/chat/completions": (r) => (r.headers.get("authorization") === "Bearer NEW" ? sse({ choices: [{ delta: { content: "ok" } }] }) : fail(401, 0, "no")),
    "/v2/plugin/auth/token/refresh": () => ok({ accessToken: "NEW", refreshToken: "NR", expiresIn: 3600 }),
  })
  const { chat, saved } = await open(auth)
  const all = await Promise.all([chat(ask), chat(ask), chat(ask)])
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200])
  assert.equal(log.filter((r) => r.path.endsWith("/refresh")).length, 1)
  assert.equal(saved.length, 1)
  assert.deepEqual([saved[0].access, saved[0].refresh, saved[0].uid], ["NEW", "NR", auth.uid])
})

test("refresh token 被拒绝才标记登录失效；网络故障不标记", async () => {
  serve({ "/v2/chat/completions": () => fail(401, 0, "no"), "/v2/plugin/auth/token/refresh": () => fail(401, 1, "invalid_grant") })
  const dead = await (await open(signIn())).chat(ask)
  assert.deepEqual([dead.status, dead.headers.get("x-magpie-sign-in")], [401, "expired"])
  serve({ "/v2/chat/completions": () => fail(401, 0, "no"), "/v2/plugin/auth/token/refresh": () => fail(503, 0, "busy") })
  const busy = await (await open(signIn())).chat(ask)
  assert.deepEqual([busy.status, busy.headers.get("x-magpie-sign-in")], [401, "kept"])
})

test("寿命过三分之二会提前续期；续期失败继续用旧令牌", async () => {
  const now = Date.now()
  const old = () => signIn({ access: jwt(now - 25 * DAY - ++n, now + 3 * DAY), expires: now + 3 * DAY })
  const chatOk = () => sse({ choices: [{ delta: { content: "ok" } }] })
  let log = serve({ "/v2/chat/completions": chatOk, "/v2/plugin/auth/token/refresh": () => ok({ accessToken: "N2", refreshToken: "R2" }) })
  assert.equal((await (await open(old())).chat(ask)).status, 200)
  assert.equal(log.at(-1).headers.get("authorization"), "Bearer N2")
  log = serve({ "/v2/chat/completions": chatOk, "/v2/plugin/auth/token/refresh": () => fail(500, 0, "x") })
  const { chat } = await open(old())
  assert.equal((await chat(ask)).status, 200)
  assert.equal((await chat(ask)).status, 200)
  assert.equal(log.filter((r) => r.path.endsWith("/refresh")).length, 1)
})

test("Magpie 主动续期只返回变化的字段；过期的给出提示", async () => {
  serve({ "/v2/plugin/auth/token/refresh": () => ok({ accessToken: "X", refreshToken: "Y", expiresIn: 60 }) })
  const got = await refreshAuth(signIn())
  assert.deepEqual([got.access, got.refresh, "domain" in got], ["X", "Y", false])
  await assert.rejects(refreshAuth(signIn({ refreshExpiresAt: Date.now() - DAY })), /重新登录/)
  assert.equal(await refreshAuth({ type: "api", key: "ck_1" }), undefined)
})

test("API Key：两个头都带 key，不带域名；被拒绝时提示检查 key", async () => {
  const log = serve({ "/v2/chat/completions": () => fail(401, 0, "no") })
  const { chat } = await open({ type: "api", key: " ck_abcdefgh12345678 " })
  assert.match((await (await chat(ask)).json()).error.message, /API Key/)
  const h = log[0].headers
  assert.deepEqual([h.get("x-api-key"), h.get("x-user-id"), h.get("x-domain")], ["ck_abcdefgh12345678", "anonymous_12345678", null])
})

test("令牌只发给 workbuddy.ai 的对话接口", async () => {
  const log = serve({})
  const { chat } = await open(signIn())
  assert.equal((await chat(ask, "https://evil.example/v2/chat/completions")).status, 400)
  assert.equal((await chat(ask, "https://www.workbuddy.ai/v2/responses")).status, 404)
  assert.equal(log.length, 0)
})

test("被「未授权渠道」拒绝：不重试不改写，直接说明原因", async () => {
  const log = serve({ "/v2/chat/completions": () => fail(400, 11128, "Illegal API invocation from an unapproved channel") })
  const res = await (await open(signIn())).chat(ask)
  const { error } = await res.json()
  assert.deepEqual([res.status, error.type, log.length], [400, "permission_error", 1])
  assert.match(error.message, /不会改写提示词/)
})

test("报错说明：积分用完、账号受限、普通错误", async () => {
  const say = async (status, code, msg) => {
    serve({ "/v2/chat/completions": () => fail(status, code, msg) })
    return (await (await (await open(signIn())).chat(ask)).json()).error
  }
  assert.equal((await say(429, 14018, "credits exhausted")).type, "insufficient_quota")
  assert.match((await say(403, 11140, "restricted")).message, /申诉/)
  assert.match((await say(400, 11128, "request illegal")).message, /渠道校验/)
  assert.equal((await say(500, 1, "boom")).message, "boom（1）")
  assert.equal((await say(400, 11128, "first message is not system prompt")).type, "upstream_error")
})

test("模型目录：cli 清单 + 企业模型、倍率与免费标记", async () => {
  const list = catalogOf(CONFIG)
  assert.deepEqual(list.map((m) => m.id), ["free-one", "paid-one", "custom:a|b"])
  assert.deepEqual([list[0].free, list[0].efforts, list[1].rate, list[2].free], [true, ["none", "low", "high"], 0.34, false])
  const tiers = (label) => catalogOf({ ...CONFIG, modelTiers: [{ enabled: true, badge: { label }, modelIds: ["paid-one"] }] }).find((m) => m.id === "paid-one")
  assert.equal(runtimeModel(tiers("Pro Only")).name, "Paid One（Pro）")
  assert.equal(runtimeModel(tiers("订阅优先")).name, "Paid One")
  assert.equal(catalogOf({ ...CONFIG, agents: null }).length, 4)
  assert.deepEqual(catalogOf({ models: null }), [])
  assert.deepEqual([creditsOf("0.50x"), creditsOf(0), creditsOf(""), creditsOf("abc")], [0.5, 0, undefined, undefined])
})

test("折扣：整天免费算免费，只在夜间免费不算", () => {
  const promo = (extra, discount) => [{ kind: "discount", modelIds: ["m"], discount, schedule: extra }]
  assert.equal(rateOf({ id: "m", credits: "x1" }, promo({}, { discountedCredits: "0.00x" })), 0)
  assert.equal(rateOf({ id: "m", credits: "x1" }, promo({ daily: [{}] }, { discountedCredits: "0.00x" })), 1)
  assert.equal(rateOf({ id: "m", credits: "x0" }, promo({ daily: [{}] }, { factor: 0 })), undefined)
  assert.equal(rateOf({ id: "m", credits: "x1" }, promo({ validUntil: "2020-01-01" }, { factor: 0 })), 1)
})

test("仅限免模型：列表过滤，付费请求不发出；读不到价格时也不放行", async () => {
  const log = serve({ "/v3/config": () => ok(CONFIG), "/v2/chat/completions": () => sse({ choices: [{ delta: { content: "ok" } }] }) })
  const auth = signIn()
  const { plugin, chat } = await open(auth, { free_only: true })
  const listed = await plugin.provider.models({ models: {} }, { auth })
  assert.deepEqual(Object.keys(listed), ["free-one"])
  assert.match(listed["free-one"].name, /（限免）$/)
  assert.equal(listed["free-one"].free, true)
  assert.equal((await chat(ask)).status, 400)
  assert.equal(log.filter((r) => r.path.endsWith("/completions")).length, 0)
  assert.equal((await chat({ ...ask, model: "free-one" })).status, 200)
  serve({ "/v3/config": () => fail(500, 0, "x") })
  assert.equal((await (await open(signIn(), { free_only: true })).chat({ ...ask, model: "free-one" })).status, 400)
})

test("模型列表读取失败时回退内置列表并注明", async () => {
  serve({ "/v3/config": () => fail(500, 0, "x") })
  const { plugin } = await open(signIn())
  const got = await plugin.provider.models({ models: { a: {} } }, { auth: signIn() })
  assert.deepEqual([Object.keys(got), got[Symbol.for("magpie.fellBack")]], [["a"], true])
  assert.match(got[Symbol.for("magpie.fellBackWhy")], /内置列表/)
})

test("额度：套餐与额外积分分开、合计决定用尽、带重置时间", () => {
  const now = Date.parse("2026-12-20T00:00:00Z")
  const sum = { CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: "100", CycleUsedCapacity: "100" }, { Kind: "bonus", CycleTotalCapacity: "50", CycleUsedCapacity: "5.5" }], SubscriptionPackageCode: "" }
  const packages = [{ PackageCode: "x", CapacityType: 4, CycleStartTime: "2026-12-01 00:00:00", CycleEndTime: "2026-12-31 23:59:59" }]
  const { plan, windows } = buildUsage(sum, { packages, now })
  assert.equal(plan, "Free")
  assert.deepEqual(windows.map((w) => [w.name, w.display, !!w.aside]), [["套餐积分", "100 / 100", true], ["额外积分", "5.5 / 50", true], ["全部积分", "105.5 / 150", false]])
  assert.equal(windows[2].resetsAt, "2026-12-31T15:59:59.000Z")
  assert.deepEqual(buildUsage(null).windows, [])
  assert.equal(buildTeamUsage({ limitNum: 200, credit: 50, cycleStartTime: "2026-12-01 00:00:00", cycleResetTime: "2027-01-01 00:00:00" }, now).windows[0].used, 25)
  assert.equal(buildTeamUsage({}), null)
})

test("额度读取：401 续期后重读；团队账号走团队额度", async () => {
  serve({
    "/billing/meter/get-user-resource-summary": (r) => (r.headers.get("authorization") === "Bearer NEW" ? ok({}) : fail(401, 0, "no")),
    "/billing/meter/get-enterprise-user-usage": () => ok({ limitNum: 10, credit: 1 }),
    "/v2/plugin/auth/token/refresh": () => ok({ accessToken: "NEW", refreshToken: "NR" }),
  })
  const { plugin, getAuth } = await open(signIn({ enterpriseId: "E" }))
  const out = await plugin.auth.usage(getAuth)
  assert.deepEqual([out.plan, out.signIn, out.windows[0].display], ["Team", "renewed", "1 / 10"])
})

test("账号区分、时间单位与脱敏", () => {
  const a = { type: "oauth", uid: "1" }
  assert.deepEqual([sameAccount(a, { ...a }), sameAccount(a, { ...a, enterpriseId: "E" }), sameAccount(a, { type: "api" })], [true, false, undefined])
  assert.deepEqual([epochMs(1798000000), epochMs(1798000000000), epochMs(5183999000), epochMs("x")], [1798000000000, 1798000000000, 0, 0])
  assert.equal(applyTokens({}, { accessToken: "a" }).expires, 0)
  assert.equal(redact("Bearer abc ck_secret eyJhbGci.eyJzdWIi.sig"), "Bearer *** ck_*** eyJ***")
})

const STATUS = "/v2/billing/meter/checkin-activity-status"
const CLAIM = "/v2/billing/meter/daily-checkin"
const checkin = async (auth, saved) => {
  const { plugin, getAuth } = await open(auth, {}, saved)
  return plugin.auth.checkin(getAuth)
}

test("签到：先查状态，没签才领取，带回积分和连签天数", async () => {
  const log = serve({
    [STATUS]: () => ok({ active: true, today_checked_in: false }),
    [CLAIM]: () => ok({ credit: 25, streak_days: 2, message: "OK" }),
  })
  const auth = signIn()
  assert.deepEqual(await checkin(auth), { outcome: "claimed", credit: 25, streak: 2, message: "OK" })
  assert.deepEqual(log.map((r) => r.path), [STATUS, CLAIM])
  assert.equal(log[1].host, "www.workbuddy.ai")
  assert.equal(log[1].headers.get("authorization"), `Bearer ${auth.access}`)
  assert.deepEqual(log[1].body, {})
})

test("签到：已签、活动没开、API Key 都不会去领取", async () => {
  let log = serve({ [STATUS]: () => ok({ active: true, today_checked_in: true, today_credit: 25, streak_days: 0 }) })
  assert.deepEqual(await checkin(signIn()), { outcome: "done", credit: 25 })
  assert.equal(log.length, 1)
  log = serve({ [STATUS]: () => ok({ active: false }) })
  assert.equal((await checkin(signIn())).outcome, "inactive")
  assert.equal(log.length, 1)
  log = serve({})
  assert.equal((await checkin({ type: "api", key: "ck_x" })).outcome, "ineligible")
  assert.equal(log.length, 0)
})

test("签到：业务码分别对应已签、不符合条件、活动结束；被安全检查拦下当天不再重试", async () => {
  const claim = (reply) => serve({ [STATUS]: () => ok({ active: true }), [CLAIM]: reply })
  for (const [code, outcome] of [[1001, "done"], [1002, "ineligible"], [1003, "inactive"]]) {
    claim(() => fail(200, code, "said"))
    assert.equal((await checkin(signIn())).outcome, outcome)
  }
  const log = claim(() => fail(500, 10000, "This check-in was blocked for security reasons. Please try again later."))
  const out = await checkin(signIn())
  assert.equal(out.outcome, "failed")
  assert.equal(log.filter((r) => r.path === CLAIM).length, 1)
  const wait = Date.parse(out.until) - Date.now()
  assert.ok(wait > 0 && wait <= DAY)
  assert.equal(new Date(Date.parse(out.until) + 8 * 3600_000).toISOString().slice(11, 19), "00:00:00")
})

test("签到：服务端临时出错最多再试两次；断网抛出，由 Magpie 稍后再试", async () => {
  const log = serve({ [STATUS]: () => ok({ active: true }), [CLAIM]: () => fail(502, 0, "bad gateway") })
  assert.equal((await checkIn(signIn(), { waits: [0, 0] })).outcome, "failed")
  assert.equal(log.filter((r) => r.path === CLAIM).length, 3)
  globalThis.fetch = async () => { throw new TypeError("fetch failed") }
  await assert.rejects(checkin(signIn()), /连不上/)
})

test("签到：401 续期后再签；续期后仍被拒就不再重复", async () => {
  const saved = []
  const refresh = () => ok({ accessToken: "new", refreshToken: "r-new", expiresIn: 3600 })
  let log = serve({
    [STATUS]: (r) => (r.headers.get("authorization") === "Bearer new" ? ok({ active: true }) : fail(401, 401, "no")),
    [CLAIM]: () => ok({ credit: 25 }),
    "/v2/plugin/auth/token/refresh": refresh,
  })
  assert.deepEqual(await checkin(signIn(), saved), { outcome: "claimed", credit: 25, signIn: "renewed" })
  assert.equal(saved.length, 1)
  log = serve({ [STATUS]: () => ok({ active: true }), [CLAIM]: () => fail(401, 401, "no"), "/v2/plugin/auth/token/refresh": refresh })
  assert.equal((await checkin(signIn())).outcome, "ineligible")
  assert.equal(log.filter((r) => r.path === CLAIM).length, 2)
})
