// Kapibala panel and gateway calls.
//
// The site exposes two different entry points:
//   * https://api.kapibala.asia/v1 — an OpenAI-compatible relay, used with sk- keys
//   * https://kapibala.asia/api    — the account panel, used with a Bearer token
//
// A browser sign-in also mints an sk- key from the panel, so a first-time user can
// register and finish inside one browser window instead of copying credentials.

export const PANEL = "https://kapibala.asia"
export const API = "https://api.kapibala.asia"
export const PROVIDER = "kapibala"
export const QUOTA_PER_DOLLAR = 500000

export const INVITE_URL = "https://kapibala.asia/sign-up?aff=rF0m"
export const SIGN_IN_URL = "https://kapibala.asia/sign-in"
export const DASHBOARD_URL = "https://kapibala.asia/dashboard"

export const trim = (value) => String(value ?? "").trim()
export const isNum = (value) => typeof value === "number" && Number.isFinite(value)

export const toDollars = (quota) => {
  const n = Number(quota)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round((n / QUOTA_PER_DOLLAR) * 100) / 100
}

// New API masks token strings as first-4 + ten stars + last-4. The panel only
// returns that form in a token list, which is enough to identify the user's key.
export const maskKey = (key) => {
  const k = trim(key)
  if (!k) return ""
  if (k.length <= 4) return "*".repeat(k.length)
  if (k.length <= 8) return k.slice(0, 2) + "****" + k.slice(-2)
  return k.slice(0, 4) + "**********" + k.slice(-4)
}

export const panelTokenOf = (auth) => trim(auth?.metadata?.panelToken)
export const groupOf = (auth) => trim(auth?.metadata?.group)

function errorMessage(body, status) {
  const b = body && typeof body === "object" ? body : {}
  const message = trim(b.message) || trim(b.error?.message) || trim(b.detail)
  return message || "Kapibala 返回 HTTP " + status
}

export async function callJSON(url, { token, method = "GET", body, timeout = 20000, fetchImpl = fetch } = {}) {
  let res
  try {
    res = await fetchImpl(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
  } catch (error) {
    throw new Error("无法连接 Kapibala：" + (error?.message ?? String(error)))
  }
  const text = await res.text().catch(() => "")
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
  return { status: res.status, ok: res.ok, json, text }
}

export const panelGet = (path, token, fetchImpl = fetch) =>
  callJSON(PANEL + path, { token, fetchImpl })

// New API puts the token list in data.items, but some releases use data directly.
export function tokenItems(body) {
  const data = body?.data
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data)) return data
  return []
}

export function tokenPageHasMore(body) {
  const data = body?.data
  if (!data || !isNum(data.total)) return false
  const page = isNum(data.p) ? data.p : 1
  const size = isNum(data.page_size) ? data.page_size : 100
  return page * size < data.total
}

export async function listTokens(panelToken, fetchImpl = fetch) {
  const items = []
  for (let page = 1; page <= 5; page++) {
    const res = await panelGet("/api/token/?p=" + page + "&page_size=100", panelToken, fetchImpl)
    if (!res.ok) {
      const error = new Error(errorMessage(res.json, res.status))
      error.status = res.status
      throw error
    }
    const chunk = tokenItems(res.json)
    items.push(...chunk)
    if (chunk.length === 0 || !tokenPageHasMore(res.json)) break
  }
  return items
}

export async function getTokenKey(panelToken, id, fetchImpl = fetch) {
  const res = await callJSON(PANEL + "/api/token/" + encodeURIComponent(id) + "/key", {
    token: panelToken,
    method: "POST",
    fetchImpl,
  })
  if (!res.ok) {
    const error = new Error(errorMessage(res.json, res.status))
    error.status = res.status
    throw error
  }
  return trim(res.json?.data?.key)
}

export async function verifyPanelSession(panelToken, fetchImpl = fetch) {
  const res = await panelGet("/api/user/self", panelToken, fetchImpl)
  const user = res.json?.data ?? null
  return { ok: res.ok && Boolean(user), status: res.status, user, body: res.json }
}

export function accountLabel(user, fallback = "kapibala") {
  const u = user || {}
  return trim(u.email) || trim(u.username) || trim(u.display_name) || fallback
}

// Find a key for this account. Prefer a key already named "magpie*"; otherwise
// create one and read it back. The create call does not return the key, so the
// list is read one more time and the new id is fetched from /:id/key.
export async function mintApiKey(panelToken, { name = "magpie", fetchImpl = fetch } = {}) {
  const tokens = await listTokens(panelToken, fetchImpl)
  const lower = name.toLowerCase()
  const named = tokens.find((t) => trim(t?.name).toLowerCase() === lower)
  const prefixed = named || tokens.find((t) => trim(t?.name).toLowerCase().startsWith(lower + "-"))
  if (prefixed?.id != null) {
    const key = await getTokenKey(panelToken, prefixed.id, fetchImpl)
    if (key) return { key, group: trim(prefixed.group), token: prefixed, created: false }
  }

  const generated = name + "-" + Date.now().toString(36)
  const created = await callJSON(PANEL + "/api/token/", {
    token: panelToken,
    method: "POST",
    body: {
      name: generated,
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: false,
      model_limits: "",
      allow_ips: "",
      group: "",
      allow_user_quota_query: true,
    },
    fetchImpl,
  })
  if (!created.ok) {
    const error = new Error(errorMessage(created.json, created.status))
    error.status = created.status
    throw error
  }

  const after = await listTokens(panelToken, fetchImpl)
  const token = after.find((t) => trim(t?.name) === generated)
  if (!token?.id) throw new Error("Kapibala 已创建密钥，但列表里没有找到它")
  const key = await getTokenKey(panelToken, token.id, fetchImpl)
  if (!key) throw new Error("Kapibala 返回了空密钥")
  return { key, group: trim(token.group), token, created: true }
}

export async function detectGroup(apiKey, panelToken, fetchImpl = fetch) {
  const token = trim(panelToken)
  const key = trim(apiKey)
  if (!token || !key) return ""
  const masked = maskKey(key)
  try {
    const items = await listTokens(token, fetchImpl)
    const hit = items.find((t) => trim(t?.key) === masked)
    return trim(hit?.group)
  } catch {
    return ""
  }
}
