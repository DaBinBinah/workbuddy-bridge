// 额度卡片：套餐积分、额外积分、周期重置时间。
import { accountHeaders, call } from "./http.mjs"

const METER = "/billing/meter"
// WorkBuddy 的明细接口必须指明套餐代码；这几个是免费套餐的
const FREE_PACKAGES = ["TCACA_code_001_PqouKr6QWV", "TCACA_code_008_cfWoLwvjU4", "TCACA_code_035_ArVxJcGDsm"]
const PLAN_PACKAGES = new Set(["TCACA_code_002_AkiJS3ZHF5", "TCACA_code_005_maRGyrHhw1", "TCACA_code_003_FAnt7lcmRT", "TCACA_code_023_4xbGhMrE6q", ...FREE_PACKAGES])

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const has = (v) => v !== undefined && v !== null && v !== ""
const compact = (n) => String(Math.round(n * 100) / 100)

// 接口里的时间是北京时间
const beijing = (v) => Date.parse(`${String(v ?? "").trim().replace(" ", "T")}+08:00`) || 0

const creditWindow = (name, used, total) => ({
  name, used: Math.min(100, (100 * used) / total), display: `${compact(used)} / ${compact(total)}`,
  amount: used, limit: total, unit: "credits",
})

function cycle(start, end, now) {
  const [from, to] = [beijing(start), beijing(end)]
  if (to <= now) return {}
  return { resetsAt: new Date(to).toISOString(), ...(from && from < to ? { span: (to - from) / 1000 } : {}) }
}

export function buildUsage(sum, { packages = [], now = Date.now() } = {}) {
  const plan = { used: 0, total: 0 }
  const extra = { used: 0, total: 0 }
  let prepaid = 0
  const add = (to, p) => {
    to.total += num(p.CycleTotalCapacity)
    to.used += num(p.CycleUsedCapacity)
  }
  const groups = (sum?.CreditGroups ?? []).filter((g) => has(g?.CycleTotalCapacity))
  for (const g of groups) add(g.Kind === "plan_base" ? plan : extra, g)
  for (const p of sum?.Packages ?? []) {
    if (has(p?.CycleTotalCapacity)) {
      const isPlan = p.PackageCode === sum.SubscriptionPackageCode || PLAN_PACKAGES.has(p.PackageCode)
      if (!groups.length) add(isPlan ? plan : extra, p)
    } else prepaid += num(p?.CycleRemainCapacity)
  }

  const windows = []
  const mine = plan.total > 0
    ? packages.find((p) => p?.PackageCode && p.PackageCode === sum?.SubscriptionPackageCode) ??
      (sum?.SubscriptionPackageCode ? null : packages.find((p) => String(p?.CapacityType) === "4"))
    : null
  const reset = mine ? cycle(mine.CycleStartTime, mine.CycleEndTime, now) : {}
  if (plan.total > 0 && extra.total > 0) {
    // 两种积分任意一种没用完就还能用，所以由合计决定账号是否用尽
    windows.push(
      { ...creditWindow("套餐积分", plan.used, plan.total), ...reset, aside: true },
      { ...creditWindow("额外积分", extra.used, extra.total), aside: true },
      { ...creditWindow("全部积分", plan.used + extra.used, plan.total + extra.total), ...reset },
    )
  } else if (plan.total > 0) windows.push({ ...creditWindow("套餐积分", plan.used, plan.total), ...reset })
  else if (extra.total > 0) windows.push(creditWindow("额外积分", extra.used, extra.total))
  if (prepaid > 0) windows.push({ name: "预付积分", balance: prepaid, display: `${compact(prepaid)} 积分`, unit: "credits" })
  return { plan: sum?.IsPaidUser ? "Pro" : "Free", windows }
}

export function buildTeamUsage(u, now = Date.now()) {
  const limit = num(u?.limitNum)
  if (!(limit > 0)) return null
  return { plan: "Team", windows: [{ ...creditWindow("团队积分", num(u.credit), limit), ...cycle(u.cycleStartTime, u.cycleResetTime, now) }] }
}

export async function readUsage(a, { signal } = {}) {
  const meter = (name, body = {}) => call("POST", `${METER}/${name}`, { headers: accountHeaders(a), body, signal })
  const sum = await meter("get-user-resource-summary")
  const bare = buildUsage(sum)
  if (!bare.windows.length) {
    const team = await meter("get-enterprise-user-usage").then((u) => buildTeamUsage(u), () => null)
    return team ?? bare
  }
  // 明细只用来补重置时间，读不到不影响额度数字
  const code = sum?.SubscriptionPackageCode
  const page = { PageNumber: 1, PageSize: 200, Status: [0, 3] }
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const detail = await (code && !FREE_PACKAGES.includes(code)
    ? meter("get-user-resource-paid-packages", { ...page, PackageCodes: [code], NeedRenewInfo: true })
    : meter("get-user-resource-free-packages", { ...page, PackageCodes: FREE_PACKAGES, SlicePeriodStartTime: `${day} 00:00:00`, SlicePeriodEndTime: `${day} 23:59:59` })
  ).catch(() => null)
  return buildUsage(sum, { packages: detail?.Accounts ?? [] })
}
