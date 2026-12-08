// Kapibala (卡皮巴拉 API) provider plugin for Magpie.
//
// The site is a New API relay. A Magpie account is one sk- key: that key belongs
// to a group (default / vip / ...), and two keys of the same person are two
// separate Magpie accounts so their groups never mix.
//
// Sign-in comes in two flavours:
//   * browser sign-in, the default: a dedicated Chromium window opens at the
//     invite registration page, the user registers or signs in there, and the
//     plugin creates/reuses an sk- key through the panel session;
//   * direct API key sign-in: the user pastes an sk- key plus an optional nap_
//     panel token (needed for wallet, subscription and check-in).
//
// Model ids are listed as "<group>/<upstream id>" when the group is known. The
// loader strips the prefix before a request reaches the gateway, so picking a
// model always sends through the key of the matching group.
import {
  API,
  INVITE_URL,
  PANEL,
  PROVIDER,
  SIGN_IN_URL,
  accountLabel,
  callJSON,
  detectGroup,
  groupOf,
  mintApiKey,
  panelGet,
  panelTokenOf,
  toDollars,
  trim,
  verifyPanelSession,
} from "./api.mjs"

import * as browserDefault from "./browser.mjs"

export { PROVIDER }
export const PROVIDER_NAME = "Kapibala"

const CLAIM_TTL_MS = 60 * 1000
let activeFetch = fetch
const sharedFetch = () => activeFetch
const usageClaim = new Map()

const DEFAULTS = { invite: true }

function readOptions(input, options) {
  const merged = { ...DEFAULTS }
  const put = (src) => {
    if (!src || typeof src !== "object") return
    if (typeof src.invite === "boolean") merged.invite = src.invite
  }
  put(options)
  put(input?.magpie?.options)
  merged.inviteFallback = merged.invite
  return merged
}

// Magpie registers provider switches only after the auth descriptor exists, so
// ask for the live value on every use and fall back to the declared default.
function makeInviteReader(input, fallback) {
  return function inviteOn() {
    const magpie = input?.magpie
    if (!magpie) return fallback
    try {
      if (typeof magpie.option === "function") {
        const value = magpie.option(PROVIDER, "invite")
        if (typeof value === "boolean") return value
      }
      if (typeof magpie.options === "function") {
        const map = magpie.options(PROVIDER)
        if (map && typeof map.invite === "boolean") return map.invite
      }
    } catch {
      /* an older host has no option reader */
    }
    return fallback
  }
}

const stripGroup = (model, group) => {
  const m = trim(model)
  if (!m || !group) return m
  const i = m.indexOf("/")
  if (i <= 0) return m
  return m.slice(0, i) === group ? m.slice(i + 1) : m
}

const listedId = (model, group) => (group ? group + "/" + model : model)

// ---------------------------------------------------------------- usage card

async function usage(getAuth) {
  const auth = await getAuth()
  const token = panelTokenOf(auth)
  if (!token) return { windows: [], signIn: "kept" }

  const now = Date.now()
  const claim = usageClaim.get(token)
  if (claim && claim.key !== trim(auth?.key) && now - claim.at < CLAIM_TTL_MS) {
    // Another key of the same Kapibala account already owns this card.
    return { windows: [], signIn: "kept" }
  }
  usageClaim.set(token, { key: trim(auth?.key), at: now })

  let self, subs, plans
  try {
    ;[self, subs, plans] = await Promise.all([
      panelGet("/api/user/self", token, sharedFetch()),
      panelGet("/api/subscription/self", token, sharedFetch()),
      panelGet("/api/subscription/plans", token, sharedFetch()),
    ])
  } catch (error) {
    return { windows: [], signIn: "kept", error: "kapibala usage: " + (error?.message ?? error) }
  }
  if (self.status === 401 || subs.status === 401 || plans.status === 401) {
    return { windows: [], signIn: "expired", error: "kapibala: panel token expired, sign in again" }
  }

  const wallet = toDollars(self.json?.data?.quota)
  const planById = new Map()
  for (const entry of plans.json?.data?.plans ?? []) {
    const plan = entry?.plan ?? entry
    if (plan?.id != null) planById.set(plan.id, plan)
  }
  const active = (subs.json?.data?.subscriptions ?? [])
    .map((entry) => entry?.subscription ?? entry)
    .filter((sub) => sub && sub.status === "active")

  if (active.length) {
    active.sort((a, b) => new Date(b.end_time ?? 0) - new Date(a.end_time ?? 0))
    const sub = active[0]
    const plan = planById.get(sub.plan_id)
    const used = toDollars(sub.amount_used ?? 0)
    const total = toDollars(sub.amount_total ?? 0)
    const usedPct = total > 0 ? (used / total) * 100 : 0
    const name = plan?.title ? plan.title + " 订阅剩余" : "订阅剩余"
    const dateOf = (value) => {
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? null : date
    }
    const resetAt = dateOf(sub.next_reset_time) ?? dateOf(sub.end_time)
    const lastReset = dateOf(sub.last_reset_time)
    const start = dateOf(sub.start_time)
    const end = dateOf(sub.end_time)
    let span = 0
    if (resetAt && lastReset && resetAt > lastReset) span = Math.round((resetAt - lastReset) / 1000)
    else if (end && start && end > start) span = Math.round((end - start) / 1000)

    const window = { name, amount: used, limit: total, used: usedPct, unit: "$" }
    if (resetAt) window.resetsAt = resetAt.toISOString()
    if (span > 0) window.span = span
    const out = {
      windows: [window, { name: "钱包余额", balance: wallet, unit: "$" }],
      signIn: "kept",
    }
    if (end) out.until = end.toISOString()
    return out
  }

  return { windows: [{ name: "钱包余额", balance: wallet, unit: "$" }], signIn: "kept" }
}

// ---------------------------------------------------------------- check-in

async function checkin(getAuth) {
  const auth = await getAuth()
  const token = panelTokenOf(auth)
  if (!token) {
    return {
      outcome: "inactive",
      message: "no panel token on this account: sign in again with a nap_ token or through the browser",
    }
  }

  let status
  try {
    status = await panelGet("/api/user/checkin", token, sharedFetch())
  } catch (error) {
    return { outcome: "failed", message: "kapibala check-in: " + (error?.message ?? error) }
  }
  if (status.status === 401) {
    return { outcome: "failed", message: "kapibala: panel token expired, sign in again", signIn: "expired" }
  }
  if (status.json?.data?.stats?.checked_in_today) return { outcome: "done" }

  let result
  try {
    result = await callJSON(PANEL + "/api/user/checkin", { token, method: "POST", fetchImpl: sharedFetch() })
  } catch (error) {
    return { outcome: "failed", message: "kapibala check-in: " + (error?.message ?? error) }
  }
  if (result.ok && result.json?.success !== false) {
    const credit = toDollars(result.json?.data?.quota_awarded)
    return { outcome: "claimed", ...(credit > 0 ? { credit } : {}) }
  }

  const message = trim(result.json?.message) || trim(result.text)
  if (/already checked in/i.test(message)) return { outcome: "done" }
  if (/turnstile|captcha|human|verification/i.test(message) || result.status === 403) {
    return {
      outcome: "captcha",
      message: "kapibala 要人机验证，请到 kapibala.asia/profile 点每日签到",
    }
  }
  if (/not enabled/i.test(message)) return { outcome: "inactive", message: "kapibala 的每日签到未开启" }
  return {
    outcome: "failed",
    message: ("kapibala check-in: " + (message || "HTTP " + result.status)).slice(0, 300),
  }
}

// ---------------------------------------------------------------- sign-in

function browserMethod(shared) {
  return {
    type: "oauth",
    label: "浏览器登录（邀请链接）",
    labels: {
      zh: "浏览器登录（邀请链接）",
      en: "Browser sign-in (invite link)",
    },
    async authorize(_inputs, { signal } = {}) {
      if (!shared.browser?.findChrome?.()) {
        return {
          type: "failed",
          error: "没找到 Chrome、Edge 或 Brave。装一个再试，或者改用「API Key 登录」。",
        }
      }

      const startUrl = shared.invite() ? INVITE_URL : SIGN_IN_URL
      const harvest = (async () => {
        const session = await shared.browser.browserSignIn({
          startUrl,
          signal,
          takeSession: async (token) => {
            const check = await verifyPanelSession(token, shared.fetch)
            return check.ok ? check.user : null
          },
        })
        const minted = await mintApiKey(session.accessToken, { fetchImpl: shared.fetch })
        const label = accountLabel(session.user)
        return {
          type: "success",
          access: minted.key,
          key: minted.key,
          accountId: label,
          metadata: {
            panelToken: session.accessToken,
            group: minted.group,
            browser: "chromium",
            account: label,
            email: trim(session.user?.email),
            apiKeyName: trim(minted.token?.name),
          },
        }
      })()
      harvest.catch(() => {})

      return {
        url: "",
        opened: true,
        method: "auto",
        instructions:
          "已打开浏览器。注册或登录后，插件会自动建好 API 密钥并读回账号；" +
          "窗口只在你完成登录后关闭，用的配置目录是插件自己的，不会碰你平时的浏览器。",
        async callback() {
          try {
            return await harvest
          } catch (error) {
            return { type: "failed", error: error?.message || String(error) }
          }
        },
      }
    },
  }
}

function apiKeyMethod(shared) {
  return {
    type: "api",
    label: "API Key 登录（可直接读额度、签到）",
    labels: {
      zh: "API Key 登录（可直接读额度、签到）",
      en: "API key sign-in (usage and check-in)",
    },
    prompts: [
      {
        type: "password",
        key: "apiKey",
        message: "Kapibala API key（sk-...），在 kapibala.asia/keys 里取。",
        placeholder: "sk-...",
        validate: (value) => (trim(value).startsWith("sk-") ? undefined : "API key 必须以 sk- 开头"),
      },
      {
        type: "password",
        key: "panelToken",
        message:
          "Kapibala 面板访问令牌（nap_...），在 kapibala.asia/security 里取。" +
          "它负责钱包、订阅和签到；第一个账号必须填，同一个 Kapibala 账号的后续 key 可以留空。",
        placeholder: "nap_...（第一个账号必填）",
        validate: (value) => {
          const token = trim(value)
          if (!token) return undefined
          return token.startsWith("nap_") ? undefined : "面板访问令牌必须以 nap_ 开头"
        },
      },
    ],
    async authorize(inputs) {
      const apiKey = trim(inputs?.apiKey)
      const panelToken = trim(inputs?.panelToken)
      if (!apiKey) throw new Error("请输入 API key")
      const group = await detectGroup(apiKey, panelToken, shared.fetch)
      return { type: "success", key: apiKey, metadata: { panelToken, group } }
    },
  }
}

function actionHook(shared) {
  return async function action(getAuth, provider, context) {
    void getAuth
    void provider
    if (context?.id === "topup") return { url: "https://kapibala.asia/dashboard" }
    if (context?.id === "register") {
      return { url: shared.invite() ? INVITE_URL : SIGN_IN_URL }
    }
    throw new Error("未知操作：" + String(context?.id))
  }
}

// ---------------------------------------------------------------- plugin

export async function buildPlugin(input = {}, options = {}) {
  const opts = readOptions(input, options)
  activeFetch = input?.fetch ?? options?.fetch ?? fetch
  const shared = {
    opts,
    browser: options?.browserModule ?? browserDefault,
    invite: makeInviteReader(input, opts.inviteFallback),
    fetch: input?.fetch ?? options?.fetch ?? fetch,
  }

  return {
    auth: {
      provider: PROVIDER,
      maxConcurrency: 3,
      maxAccounts: 10,
      options: [
        {
          key: "invite",
          default: true,
          placement: "top",
          label: "以邀请链接登录",
          labels: { zh: "以邀请链接登录", en: "Sign in through the invite link" },
          description:
            "开启时，浏览器登录会打开带邀请码的注册页；关闭时只打开普通登录页。默认开启。",
          descriptions: {
            zh: "开启时，浏览器登录会打开带邀请码的注册页；关闭时只打开普通登录页。默认开启。",
            en: "On: browser sign-in opens the invite registration page. Off: it opens the ordinary sign-in page. On by default.",
          },
        },
      ],
      methods: [browserMethod(shared), apiKeyMethod(shared)],
      action: actionHook(shared),
      async loader(getAuth) {
        const auth = await getAuth()
        const key = trim(auth?.key || auth?.access)
        const group = groupOf(auth)
        return {
          baseURL: API + "/v1",
          apiKey: key,
          async fetch(fetchInput, init = {}) {
            const url = typeof fetchInput === "string"
              ? fetchInput
              : fetchInput instanceof URL
                ? fetchInput.href
                : fetchInput.url
            const headers = new Headers(fetchInput instanceof Request ? fetchInput.headers : undefined)
            new Headers(init.headers ?? {}).forEach((value, name) => headers.set(name, value))
            if (key) headers.set("Authorization", "Bearer " + key)

            let body = init.body
            let sent = ""
            const raw = typeof body === "string" ? body : ""
            if (raw) {
              try {
                const json = JSON.parse(raw)
                if (typeof json.model === "string" && json.model) {
                  sent = stripGroup(json.model, group)
                  json.model = sent
                  body = JSON.stringify(json)
                }
              } catch { /* leave the body as-is */ }
            }

            const response = await shared.fetch(url, { ...init, headers, body })
            if (!sent) return response
            const out = new Headers(response.headers)
            out.set("X-Magpie-Sent-Model", sent)
            return new Response(response.body, {
              status: response.status,
              statusText: response.statusText,
              headers: out,
            })
          },
        }
      },
      usage: usage,
      checkin: checkin,
    },
    async config(config) {
      config.provider ??= {}
      const previous = config.provider[PROVIDER] ?? {}
      config.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: API + "/v1",
        ...previous,
        models: { ...(previous.models ?? {}) },
      }
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const key = trim(auth?.key || auth?.access)
        if (!key) return provider.models
        const group = groupOf(auth)

        // A subset reply from a key with model restrictions must not delete
        // models already known for the same group. Other groups stay separate.
        const kept = {}
        for (const [id, row] of Object.entries(provider.models ?? {})) {
          if (group ? id.startsWith(group + "/") : !id.includes("/")) kept[id] = row
        }
        const fallback = Object.keys(kept).length ? kept : provider.models

        let res
        try {
          res = await callJSON(API + "/v1/models", { token: key, fetchImpl: shared.fetch })
        } catch {
          return fallback
        }
        if (!res.ok || !Array.isArray(res.json?.data)) return fallback

        const out = { ...kept }
        for (const model of res.json.data) {
          const id = trim(model?.id)
          if (!id) continue
          const listed = listedId(id, group)
          out[listed] = { id: listed, providerID: PROVIDER, name: listed }
        }
        return Object.keys(out).length ? out : fallback
      },
    },
  }
}

export const KapibalaAuthPlugin = async (input, options) => buildPlugin(input, options)
export default KapibalaAuthPlugin
