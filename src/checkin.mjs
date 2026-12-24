// 每日签到：Magpie 开启后每天为每个账号调用一次；先查活动状态，今天没签才领取。
import { accountHeaders, call } from "./http.mjs"

const METER = "/v2/billing/meter"
const DAY = 86400_000
const BEIJING = 8 * 3600_000

const positive = (v) => (Number(v) > 0 ? Number(v) : undefined)
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""))
const nextBeijingDay = (now) => new Date((Math.floor((now + BEIJING) / DAY) + 1) * DAY - BEIJING).toISOString()

// WorkBuddy 答复了但没成功 → 结果；401 和没有答复（断网、超时）交给调用方。
function refused(e, now) {
  if (!e?.answered || e.status === 401) throw e
  if (e.code === 1001) return { outcome: "done" }
  if (e.code === 1002) return { outcome: "ineligible", message: e.message }
  if (e.code === 1003) return { outcome: "inactive", message: e.message }
  // 被安全检查拦下就到此为止，当天不再重试
  if (/blocked for security/i.test(e.message))
    return { outcome: "failed", message: "WorkBuddy 的安全检查拦下了这次签到，今天不再自动重试，请到官方客户端签到", until: nextBeijingDay(now) }
  return { outcome: "failed", message: e.message }
}

export async function checkIn(a, { waits = [2000, 4000], now = Date.now() } = {}) {
  const meter = (name) => call("POST", `${METER}/${name}`, { headers: accountHeaders(a), body: {} })
  let status
  try {
    status = await meter("checkin-activity-status")
  } catch (e) {
    return refused(e, now)
  }
  if (!status?.active) return { outcome: "inactive", message: "WorkBuddy 现在没有签到活动" }
  if (status.today_checked_in ?? status.todayCheckedIn)
    return clean({ outcome: "done", credit: positive(status.today_credit ?? status.daily_credit), streak: positive(status.streak_days) })

  for (let i = 0; ; i++) {
    try {
      const got = await meter("daily-checkin")
      return clean({ outcome: "claimed", credit: positive(got?.credit), streak: positive(got?.streak_days), message: got?.message ? String(got.message) : "" })
    } catch (e) {
      const busy = e?.answered && (e.status >= 500 || e.code === 10000) && !/blocked for security/i.test(e.message)
      if (!busy || i >= waits.length) return refused(e, now)
      await new Promise((r) => setTimeout(r, waits[i]))
    }
  }
}
