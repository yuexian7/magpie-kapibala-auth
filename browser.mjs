// Browser sign-in for Kapibala.
//
// A dedicated Chrome profile is opened at the registration page. The user can
// create an account or sign in normally; once the site has a session cookie, the
// page's own /api/user/auth/refresh endpoint is called through DevTools, and the
// short-lived access token it returns is handed back to the plugin. The profile
// stays on disk, so a later sign-in does not need a fresh password.
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function chromeCandidates(env = process.env, platform = process.platform) {
  const out = []
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA, env.APPDATA].filter(Boolean)
    for (const root of roots) {
      for (const rel of [
        ["Google", "Chrome", "Application", "chrome.exe"],
        ["Microsoft", "Edge", "Application", "msedge.exe"],
        ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
      ]) out.push(join(root, ...rel))
    }
    return out
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ]
  }
  return [
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium",
    "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/usr/bin/brave-browser",
  ]
}

export function findChrome(options = {}) {
  const exists = options.exists || existsSync
  const env = options.env || process.env
  const platform = options.platform || process.platform
  for (const key of ["KAPIBALA_BROWSER_PATH", "CHROME_PATH"]) {
    const custom = env[key]
    if (!custom) continue
    const path = String(custom).replace(/^~(?=$|[\\/])/, homedir())
    if (exists(path)) return path
  }
  for (const path of chromeCandidates(env, platform)) {
    if (exists(path)) return path
  }
  return null
}

export function profileDir(home = homedir()) {
  return join(home, ".magpie-kapibala-auth", "chrome-profile")
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

function launchArgs(port, dir, url) {
  return [
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + dir,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--start-maximized",
    "--new-window",
    url,
  ]
}

export function launchBrowser({ chrome, port, dir, url, spawnImpl = spawn }) {
  const child = spawnImpl(chrome, launchArgs(port, dir, url), {
    stdio: "ignore",
    windowsHide: false,
    detached: false,
  })
  child?.on?.("error", () => {})
  return child
}

async function getJson(url, timeoutMs = 1500) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

export async function waitForDevtools(port, { timeoutMs = 25000, pollMs = 250, get = getJson } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = await get("http://127.0.0.1:" + port + "/json/version", 1200)
    if (info?.webSocketDebuggerUrl) return info
    await sleep(pollMs)
  }
  return null
}

export async function cdp(url, method, params = {}, timeoutMs = 8000) {
  const socket = new WebSocket(url)
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { socket.close() } catch {}
      reject(new Error("CDP 超时"))
    }, timeoutMs)
    const done = (fn, value) => {
      clearTimeout(timer)
      try { socket.close() } catch {}
      fn(value)
    }
    socket.addEventListener("open", () => {
      try {
        socket.send(JSON.stringify({ id: 1, method, params }))
      } catch (error) {
        done(reject, error)
      }
    })
    socket.addEventListener("message", (event) => {
      let msg
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data))
      } catch {
        return
      }
      if (msg?.id !== 1) return
      if (msg.error) done(reject, new Error(msg.error.message || "CDP 报错"))
      else done(resolve, msg.result)
    })
    socket.addEventListener("error", () => done(reject, new Error("CDP 连接失败")))
  })
}

async function pageTarget(port, get = getJson) {
  const list = await get("http://127.0.0.1:" + port + "/json/list", 1200)
  if (!Array.isArray(list)) return null
  return list.find((t) => t?.type === "page" && /kapibala\.asia/i.test(String(t.url || ""))) ||
    list.find((t) => t?.type === "page" && t?.webSocketDebuggerUrl) || null
}

const SESSION_EXPRESSION = `(async()=>{try{
  const r=await fetch('/api/user/auth/refresh',{method:'POST',credentials:'include',headers:{Accept:'application/json'}});
  const text=await r.text();let body=null;try{body=JSON.parse(text)}catch{}
  return {status:r.status,body,text:String(text).slice(0,400)};
}catch(e){return {status:0,error:String(e)}}})()`

export async function readSession(webSocketDebuggerUrl, cdpImpl = cdp) {
  const evaluated = await cdpImpl(webSocketDebuggerUrl, "Runtime.evaluate", {
    expression: SESSION_EXPRESSION,
    awaitPromise: true,
    returnByValue: true,
  })
  if (evaluated?.exceptionDetails) {
    throw new Error(evaluated.exceptionDetails.text || "浏览器执行登录检查失败")
  }
  const value = evaluated?.result?.value
  return value && typeof value === "object" ? value : null
}

/**
 * Open a browser window, wait for a panel session and return its access token.
 * A dedicated profile is used, never the user's everyday Chrome profile.
 */
export async function browserSignIn({
  startUrl,
  takeSession,
  home = homedir(),
  chrome,
  timeoutMs = 300000,
  pollMs = 1200,
  signal,
  onStatus,
  findChromeImpl = findChrome,
  freePortImpl = freePort,
  launchImpl = launchBrowser,
  waitImpl = waitForDevtools,
  pageTargetImpl = pageTarget,
  readSessionImpl = readSession,
  sleepImpl = sleep,
  mkdirImpl = mkdirSync,
  existsImpl = existsSync,
} = {}) {
  const exe = chrome || findChromeImpl()
  if (!exe) {
    throw Object.assign(new Error("没找到 Chrome、Edge 或 Brave，请先装一个，或者改用 API Key 登录"), {
      code: "no_browser",
    })
  }

  const dir = profileDir(home)
  try {
    if (!existsImpl(dir)) mkdirImpl(dir, { recursive: true })
  } catch { /* Chrome will complain if it cannot create the profile */ }

  const port = await freePortImpl()
  const child = launchImpl({ chrome: exe, port, dir, url: startUrl })
  onStatus?.({ stage: "opened", browser: exe, port })

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try { child?.kill?.() } catch {}
  }
  let keepWindow = false

  try {
    const info = await waitImpl(port)
    if (!info) throw new Error("浏览器起来了，但调试接口没响应，请再点一次登录")

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const error = new Error("登录已取消")
        error.name = "AbortError"
        throw error
      }
      try {
        const page = await pageTargetImpl(port)
        if (page?.webSocketDebuggerUrl) {
          const snapshot = await readSessionImpl(page.webSocketDebuggerUrl)
          const token = snapshot?.body?.data?.access_token
          if (snapshot?.status === 200 && snapshot?.body?.success === true && token) {
            onStatus?.({ stage: "token" })
            const user = await takeSession?.(token)
            if (user) {
              close()
              return { accessToken: token, user, browser: exe }
            }
          }
        }
      } catch {
        // page is still navigating, or the user has not logged in yet
      }
      await sleepImpl(pollMs)
    }
    keepWindow = true
    throw new Error("还没等到登录完成。窗口给你留着，在里面登录好之后再点一次登录就行。")
  } finally {
    if (!keepWindow) close()
  }
}

export { sleep }
