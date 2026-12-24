// 「web」模式：Gemini App（gemini.google.com 那条后端）。
//
// 实现是原生移植（vendor/gemini-app）：OAuth 凭据 + HTTP/2 + protobuf 都在本地，
// 不再经过 magpie 网关，也不依赖其他插件。
//
// 凭据来源：magpie 的 plugin-auth.json（`gemini-web`，其次兼容旧的 `gemini-app`）。

import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { BASE_URL } from "../vendor/gemini-app/lib/constants.mjs"
import { createGeminiFetch } from "../vendor/gemini-app/lib/fetch.mjs"
import { refreshOAuthCredential } from "../vendor/gemini-app/lib/oauth.mjs"
import { markUnavailable } from "../vendor/gemini-app/index.mjs"

const AUTH_FILE = join(homedir(), ".config", "magpie", "plugin-auth.json")

function readAuthFile() {
  try {
    return JSON.parse(readFileSync(AUTH_FILE, "utf8"))
  } catch {
    return {}
  }
}

/** 取 web 模式的凭据（优先我们自己的 gemini-web，其次旧的 gemini-app） */
export function webCredential() {
  const all = readAuthFile()
  // 旧的 gemini-web 是「本地网关」那种 api 凭据，不能拿来发请求
  for (const id of ["gemini-desktop", "gemini-web", "gemini-app"]) {
    const c = all[id]
    if (c && c.type === "oauth" && c.access) return c
  }
  return null
}

function saveCredential(cred) {
  try {
    const all = readAuthFile()
    all["gemini-desktop"] = cred
    writeFileSync(AUTH_FILE, JSON.stringify(all, null, 1))
  } catch {}
}

export async function freshCredential(log = () => {}) {
  let cred = webCredential()
  if (!cred) {
    throw new Error(
      "没有 Gemini App 凭据。先执行：magpie plugin login gemini-web" +
        "（会用浏览器走一次 Google 授权）",
    )
  }
  if (cred.expires && cred.expires - 60_000 < Date.now() && cred.refresh) {
    try {
      const next = await refreshOAuthCredential(cred)
      if (next && next.access) {
        cred = { ...cred, ...next }
        saveCredential(cred)
        log("refreshed gemini credential")
      }
    } catch (e) {
      log("refresh failed: " + (e && e.message))
    }
  }
  return cred
}

/** web 模式：一次问答（没有文件系统） */
export async function webRun({ prompt, model, timeoutSec = 300, history = [], log = () => {} }) {
  const cred = await freshCredential(log)
  const mid = String(model || "gemini-auto").replace(/^gemini-app\//, "")
  const doFetch = createGeminiFetch(async () => cred)

  const body = {
    model: mid,
    messages: [...history, { role: "user", content: prompt }],
    stream: false,
  }

  const t0 = Date.now()
  let res
  try {
    res = await doFetch(BASE_URL + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutSec * 1000),
    })
  } catch (e) {
    throw new Error("请求 Gemini App 失败：" + (e.message || e))
  }

  let j
  try {
    j = await res.json()
  } catch {
    throw new Error("Gemini App 返回了非 JSON（HTTP " + res.status + "）")
  }
  if (!res.ok || j.error) {
    const msg = (j.error && (j.error.message || j.error)) || ("HTTP " + res.status)
    const downgraded = /DOWNGRADE|downgraded or unavailable/i.test(String(msg))
    if (downgraded) {
      markUnavailable(mid, msg)      // 记下来，24 小时内不再推荐给 agent
      throw new Error(msg + "（当前账号没有这个模型，已记为不可用）")
    }
    throw new Error(msg)
  }

  const text = (((j.choices || [])[0] || {}).message || {}).content || ""
  return {
    result: text,
    from: "web",
    slot: "-",
    seconds: (Date.now() - t0) / 1000,
    artifacts: [],
    model: mid,
    usage: j.usage || null,
  }
}

export function webModels() {
  const cred = webCredential()
  if (!cred) return []
  return ["gemini-neon", "gemini-carbon", "gemini-flash-lite", "gemini-auto"]
}

/** 图像生成（OpenAI /images/generations）：供 agy provider 等入口复用 */
export async function webImages(init) {
  const { handleImageGeneration } = await import("../vendor/gemini-app/lib/images.mjs")
  return handleImageGeneration(() => freshCredential(), init)
}
