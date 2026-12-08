import test from "node:test"
import assert from "node:assert/strict"
import { chromeCandidates, findChrome, profileDir } from "./browser.mjs"

test("profileDir is a dedicated folder under the home directory", () => {
  const dir = profileDir("C:/Users/tester")
  assert.ok(dir.includes(".magpie-kapibala-auth"))
  assert.ok(dir.endsWith("chrome-profile"))
})

test("findChrome honours KAPIBALA_BROWSER_PATH and falls back to candidates", () => {
  const env = { KAPIBALA_BROWSER_PATH: "C:/custom/chrome.exe" }
  const exists = (path) => path === "C:/custom/chrome.exe"
  assert.equal(findChrome({ env, platform: "win32", exists }), "C:/custom/chrome.exe")
  assert.equal(findChrome({ env: {}, platform: "win32", exists: () => false }), null)
})

test("chromeCandidates lists the usual Windows locations", () => {
  const list = chromeCandidates({ PROGRAMFILES: "C:/Program Files" }, "win32")
  assert.ok(list.some((path) => /chrome\.exe$/i.test(path)))
  assert.ok(list.some((path) => /msedge\.exe$/i.test(path)))
})
