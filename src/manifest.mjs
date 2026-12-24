import { readFileSync } from "node:fs"

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

export const PLUGIN_VERSION = manifest.version
export const PACKAGE_NAME = manifest.name
export const PROVIDER_ID = "workbuddy-bridge"
export const PROVIDER_NAME = "WorkBuddy Bridge"

export const ORIGIN = "https://www.workbuddy.ai"
export const HOST = new URL(ORIGIN).host
export const BASE_URL = `${ORIGIN}/v2`
export const KEYS_URL = `${ORIGIN}/profile/keys`
export const USAGE_URL = `${ORIGIN}/profile/usage`
export const SIGN_IN_PLATFORM = "workbuddy-ai"

export const USER_AGENT = `workbuddy-bridge/${PLUGIN_VERSION}`

// WorkBuddy 会从客户端标识里读版本号，读不到就拒绝模型列表（12403）和对话（11128）。
// 所以账号请求按国际版桌面端的格式写，末尾仍注明本插件（2026-12-24 真实账号实测可用）。版本取自 magpie-community/plugins 核对过的 5.12.5（从这版起有每日签到）。
const APP_VERSION = "5.12.5"
const CLI_VERSION = "2.181.0"
export const CLIENT_HEADERS = {
  "User-Agent": `WorkBuddy/${APP_VERSION} workbuddy-ai/${APP_VERSION} CLI/${CLI_VERSION} ${USER_AGENT}`,
  "X-IDE-Type": "WorkBuddy",
  "X-IDE-Name": "WorkBuddy",
  "X-IDE-Version": APP_VERSION,
  "X-Requested-With": "XMLHttpRequest",
}

export const CHAT = "@ai-sdk/openai-compatible"
export const MAX_CONCURRENCY = 4

// WorkBuddy 官网图标（商标归腾讯所有）。
export const PROVIDER_ICON = `data:image/svg+xml;base64,${readFileSync(new URL("../icon.svg", import.meta.url)).toString("base64")}`

export const FREE_ONLY = {
  key: "free_only",
  label: "仅限免模型",
  description: "只列出当前限免（0 积分）的模型；请求其它模型会在本机直接拒绝，不会发出去，也就不消耗积分",
  labels: { en: "Free models only" },
  descriptions: { en: "List only models that currently cost 0 credits, and turn away requests for any other model before they are sent" },
  default: false,
  filtersModels: true,
}
