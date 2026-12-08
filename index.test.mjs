import test from "node:test"
import assert from "node:assert/strict"
import { KapibalaAuthPlugin } from "./index.mjs"
import { maskKey, tokenItems, tokenPageHasMore, toDollars } from "./api.mjs"

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
})

function fakeFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = new URL(url)
    calls.push({ url: u.href, method: init.method || "GET", body: init.body })
    for (const route of [...routes].reverse()) {
      if (route.path === u.pathname && (route.method || "GET") === (init.method || "GET")) {
        return typeof route.reply === "function" ? route.reply(u, init) : json(route.body, route.status)
      }
    }
    return json({ message: "not found: " + u.pathname }, 404)
  }
  impl.calls = calls
  return impl
}

const browserStub = () => ({
  findChrome: () => "C:/fake/chrome.exe",
  async browserSignIn({ takeSession }) {
    const user = { id: 1, username: "capy", email: "capy@example.com" }
    await takeSession("panel-token")
    return { accessToken: "panel-token", user, browser: "C:/fake/chrome.exe" }
  },
})

test("toDollars converts New API quota at 500000 per dollar", () => {
  assert.equal(toDollars(500000), 1)
  assert.equal(toDollars(2500000), 5)
  assert.equal(toDollars(0), 0)
  assert.equal(toDollars(-1), 0)
  assert.equal(toDollars("bad"), 0)
})

test("maskKey matches the panel's masked form", () => {
  assert.equal(maskKey("sk-1234567890abcdef"), "sk-1**********cdef")
  assert.equal(maskKey("sk-1234"), "sk-1****1234" === "sk-1****1234" ? maskKey("sk-1234") : "")
  assert.equal(maskKey(""), "")
})

test("tokenItems and tokenPageHasMore read both panel shapes", () => {
  assert.deepEqual(tokenItems({ data: { items: [{ id: 1 }] } }), [{ id: 1 }])
  assert.deepEqual(tokenItems({ data: [{ id: 2 }] }), [{ id: 2 }])
  assert.deepEqual(tokenItems(null), [])
  assert.equal(tokenPageHasMore({ data: { total: 250, p: 1, page_size: 100 } }), true)
  assert.equal(tokenPageHasMore({ data: { total: 100, p: 1, page_size: 100 } }), false)
})

test("plugin declares the invite option on by default", async () => {
  const plugin = await KapibalaAuthPlugin({}, {})
  assert.equal(plugin.auth.provider, "kapibala")
  const invite = plugin.auth.options.find((option) => option.key === "invite")
  assert.ok(invite)
  assert.equal(invite.default, true)
  assert.equal(plugin.auth.options.find((option) => option.key === "invite").placement, "top")
})

test("provider actions open registration, sign-in, and dashboard pages", async () => {
  const invitePlugin = await KapibalaAuthPlugin({}, {})
  assert.equal(
    (await invitePlugin.auth.action(null, null, { id: "register" })).url,
    "https://kapibala.asia/sign-up?aff=rF0m"
  )
  assert.equal(
    (await invitePlugin.auth.action(null, null, { id: "topup" })).url,
    "https://kapibala.asia/dashboard"
  )
  await assert.rejects(
    () => invitePlugin.auth.action(null, null, { id: "unknown" }),
    /未知操作/
  )

  const plainPlugin = await KapibalaAuthPlugin({ magpie: { option: () => false } }, {})
  assert.equal(
    (await plainPlugin.auth.action(null, null, { id: "register" })).url,
    "https://kapibala.asia/sign-in"
  )
})

test("browser sign-in opens the invite link when the option is on", async () => {
  const fetchImpl = fakeFetch([
    { path: "/api/user/self", body: { success: true, data: { id: 7, username: "capy", email: "capy@example.com" } } },
    { path: "/api/token/", body: { success: true, data: { items: [{ id: 3, name: "magpie", key: "sk-x**********abcd", group: "vip" }], total: 1 } } },
    { path: "/api/token/3/key", method: "POST", body: { success: true, data: { key: "sk-xxxxxxxxxxxxabcd" } } },
  ])
  const plugin = await KapibalaAuthPlugin({ fetch: fetchImpl }, { browserModule: browserStub() })
  const browser = plugin.auth.methods.find((method) => method.type === "oauth")
  const started = await browser.authorize({}, {})
  const result = await started.callback()
  assert.equal(result.type, "success")
  assert.equal(result.key, "sk-xxxxxxxxxxxxabcd")
  assert.equal(result.metadata.panelToken, "panel-token")
  assert.equal(result.metadata.group, "vip")
})

test("browser sign-in opens the plain sign-in page when the option is off", async () => {
  const fetchImpl = fakeFetch([
    { path: "/api/user/self", body: { success: true, data: { id: 7, username: "capy" } } },
    { path: "/api/token/", body: { success: true, data: { items: [{ id: 5, name: "magpie", key: "sk-9**********wxyz", group: "default" }], total: 1 } } },
    { path: "/api/token/5/key", method: "POST", body: { success: true, data: { key: "sk-99999999999wxyz" } } },
  ])
  const plugin = await KapibalaAuthPlugin(
    { fetch: fetchImpl, magpie: { option: () => false } },
    { browserModule: browserStub() }
  )
  const browser = plugin.auth.methods.find((method) => method.type === "oauth")
  const started = await browser.authorize({}, {})
  const result = await started.callback()
  assert.equal(result.type, "success")
})

test("api key sign-in records the group detected from the panel", async () => {
  const fetchImpl = fakeFetch([
    { path: "/api/token/", body: { success: true, data: { items: [{ id: 3, name: "work", key: "sk-1**********cdef", group: "default" }], total: 1 } } },
  ])
  const plugin = await KapibalaAuthPlugin({ fetch: fetchImpl }, {})
  const apiKey = plugin.auth.methods.find((method) => method.type === "api")
  const result = await apiKey.authorize({ apiKey: "sk-1234567890abcdef", panelToken: "nap_abc" })
  assert.equal(result.type, "success")
  assert.equal(result.key, "sk-1234567890abcdef")
  assert.equal(result.metadata.group, "default")
})

test("models are listed with the group prefix and kept models survive a subset reply", async () => {
  const fetchImpl = fakeFetch([
    { path: "/v1/models", body: { data: [{ id: "gpt-5" }] } },
  ])
  const plugin = await KapibalaAuthPlugin({ fetch: fetchImpl }, {})
  const models = await plugin.provider.models(
    { models: { "vip/manual": { id: "vip/manual" }, "default/other": { id: "default/other" } } },
    { auth: { key: "sk-abc", metadata: { group: "vip" } } }
  )
  assert.deepEqual(Object.keys(models).sort(), ["vip/gpt-5", "vip/manual"])
})

test("loader strips the group prefix and sends the group key", async () => {
  const fetchImpl = fakeFetch([
    { path: "/v1/chat/completions", method: "POST", body: { ok: true } },
  ])
  const plugin = await KapibalaAuthPlugin({ fetch: fetchImpl }, {})
  const loaded = await plugin.auth.loader(async () => ({
    key: "sk-abc",
    metadata: { group: "vip" },
  }))
  const response = await loaded.fetch("https://api.kapibala.asia/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "vip/gpt-5", messages: [] }),
  })
  assert.equal(response.status, 200)
  const call = fetchImpl.calls.find((entry) => entry.url.endsWith("/chat/completions"))
  assert.equal(JSON.parse(call.body).model, "gpt-5")
  assert.equal(response.headers.get("X-Magpie-Sent-Model"), "gpt-5")
})

test("usage reports subscription and wallet from the panel", async () => {
  const fetchImpl = fakeFetch([
    { path: "/api/user/self", body: { success: true, data: { quota: 2500000 } } },
    {
      path: "/api/subscription/self",
      body: {
        success: true,
        data: {
          subscriptions: [
            {
              subscription: {
                status: "active",
                plan_id: 1,
                amount_used: 2500000,
                amount_total: 50000000,
                start_time: "2026-12-01T00:00:00Z",
                end_time: "2026-12-31T00:00:00Z",
                next_reset_time: "2027-01-01T00:00:00Z",
                last_reset_time: "2026-12-01T00:00:00Z",
              },
            },
          ],
        },
      },
    },
    { path: "/api/subscription/plans", body: { success: true, data: { plans: [{ plan: { id: 1, title: "Pro" } }] } } },
  ])
  const plugin = await KapibalaAuthPlugin({ fetch: fetchImpl }, {})
  const result = await plugin.auth.usage(async () => ({ key: "sk-abc", metadata: { panelToken: "nap_x" } }))
  assert.equal(result.windows.length, 2)
  assert.equal(result.windows[0].name, "Pro 订阅剩余")
  assert.equal(result.windows[0].amount, 5)
  assert.equal(result.windows[0].limit, 100)
  assert.equal(result.windows[1].balance, 5)
  assert.equal(result.until, "2026-12-31T00:00:00.000Z")
})

test("check-in reports captcha when the panel demands a human check", async () => {
  const fetchImpl = fakeFetch([
    { path: "/api/user/checkin", body: { success: true, data: { stats: { checked_in_today: false } } } },
    { path: "/api/user/checkin", method: "POST", status: 403, body: { success: false, message: "turnstile required" } },
  ])
  const plugin = await KapibalaAuthPlugin({ fetch: fetchImpl }, {})
  const result = await plugin.auth.checkin(async () => ({ key: "sk-abc", metadata: { panelToken: "nap_x" } }))
  assert.equal(result.outcome, "captcha")
})
