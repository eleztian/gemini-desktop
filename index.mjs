// opencode-agy-auth — 把本机 agy 语言服务器接成 magpie / OpenCode 的模型供应商。
//
// 不需要任何 API key：agy 的地址和 CSRF token 就在本机 daemon 文件里。
// 网关把 agent 的请求转成 OpenAI Chat Completions 交给这里的 fetch，
// 我们把它映射成 agy 的 Connect 调用（建会话 → 轮询 steps → 回 SSE）。

import { spawn } from "node:child_process"
import { desktopState, desktopTaskResult, helperReady, listDesktopTasks, prepareSlots, pruneSlots, runDesktopTask, slotStatus, startDesktopTaskAsync } from "./lib/desktop.mjs"
import { sseInfo } from "./lib/sse.mjs"
import { diagnose, readEvents } from "./lib/events.mjs"
import { GeminiWebPlugin } from "./vendor/gemini-app/index.mjs"
import { webImages, webModels, webRun } from "./lib/web.mjs"
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join as joinPath, resolve } from "node:path"

const PROVIDER = "gemini-desktop"
const LS = "exa.language_server_pb.LanguageServerService"
const CONV = "product.v1.ConversationService"
const DEFAULT_MODEL = "gemini-3.5-flash-lite"
const POLL_MS = 300
const TIMEOUT_MS = 300000

// ------------------------------------------------------------------ 连接

function daemonDirs() {
  if (process.env.MAGPIE_AGY_DIR) return [process.env.MAGPIE_AGY_DIR]
  const home = homedir()
  return [joinPath(home, ".gemini/antigravity/daemon"),
          joinPath(home, ".gemini/antigravity-cli/daemon")]
}

function conn() {
  for (const dir of daemonDirs()) {
    let files
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".json"))
    } catch {
      continue
    }
    const found = []
    for (const f of files) {
      try {
        const j = JSON.parse(readFileSync(joinPath(dir, f), "utf8"))
        if (j.httpPort && j.csrfToken && alive(j.pid)) found.push({ ...j, file: joinPath(dir, f) })
      } catch {}
    }
    if (found.length) return found.sort((a, b) => (b.pid || 0) - (a.pid || 0))[0]
  }
  return null
}

function alive(pid) {
  if (!pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function call(route, body, timeout = 60000) {
  const c = conn()
  if (!c) throw new Error("没有找到运行中的 agy 语言服务器（先启动 agy 或 Gemini.app）")
  const res = await fetch(`http://127.0.0.1:${c.httpPort}/${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "connect-protocol-version": "1",
      "x-antigravity-csrf-token": c.csrfToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text || "{}")
  } catch {
    throw new Error(`agy 返回了非 JSON：${text.slice(0, 200)}`)
  }
  if (!res.ok) throw new Error(json.message || `agy HTTP ${res.status}`)
  return json
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------ 模型

function tierOf(id) {
  const m = /-(low|medium|high|xhigh)$/.exec(id)
  return m ? m[1] : ""
}

async function agyModels() {
  const r = await call(`${LS}/GetAvailableModels`, {}, 15000)
  return (r.response && r.response.models) || {}
}

function toOpenCode(id, info) {
  const images = !!info.supportsImages
  const model = {
    name: info.displayName || id,
    limit: {
      context: Number(info.maxTokens) || 200000,
      output: Number(info.maxOutputTokens) || 32000,
    },
    capabilities: {
      reasoning: !!info.supportsThinking,
      toolcall: false, // 本插件只回文本，不产生 tool_calls
      attachment: images,
      input: { text: true, image: images },
    },
  }
  const tier = tierOf(id)
  if (tier) model.tag = tier
  return model
}

// ------------------------------------------------------------------ 用量

const WINDOW_SPAN = {
  "5h": 5 * 3600,
  weekly: 7 * 86400,
  daily: 86400,
  monthly: 30 * 86400,
}

function familyOf(modelId) {
  if (/^(claude|gpt)/i.test(modelId)) return "3p"     // Claude and GPT models
  return "gemini"
}

function familyOfGroup(name) {
  return /claude|gpt/i.test(name || "") ? "3p" : "gemini"
}

/** 从额度分组里算出哪些族的周额度已经用光 */
async function exhaustedFamilies() {
  const out = new Set()
  try {
    const r = await call(`${LS}/RetrieveUserQuotaSummary`, {}, 10000)
    for (const g of (r.response && r.response.groups) || []) {
      const fam = familyOfGroup(g.displayName)
      for (const b of g.buckets || []) {
        if (b.window !== "weekly") continue
        if (Number(b.remainingFraction) < 0.01) out.add(fam)
      }
    }
  } catch {}
  return out
}

function shortGroup(name) {
  return String(name || "agy")
    .replace(/\s*models?\s*$/i, "")
    .replace(/\s+and\s+/i, "/")
    .trim() || "agy"
}

function windowName(bucket) {
  const w = bucket.window || ""
  return w === "5h" ? "5h" : w || bucket.displayName || "limit"
}

async function quota() {
  const r = await call(`${LS}/RetrieveUserQuotaSummary`, {}, 15000)
  const groups = (r.response && r.response.groups) || []
  const windows = []
  for (const g of groups) {
    for (const b of g.buckets || []) {
      if (b.disabled) continue                       // 这个窗口当前不适用
      const frac = Number(b.remainingFraction)
      if (!Number.isFinite(frac)) continue
      const left = frac * 100
      const w = {
        name: `${shortGroup(g.displayName)} · ${windowName(b)}`,
        used: Math.round((1 - frac) * 1000) / 10,    // magpie 要「已用」百分比
        display: "剩 " + (left >= 99.95 ? "100" : left < 0.05 ? "0"
                          : left.toFixed(left >= 10 ? 0 : 1)) + "%",
      }
      if (b.resetTime) w.resetsAt = b.resetTime
      const span = WINDOW_SPAN[b.window]
      if (span) w.span = span
      windows.push(w)
    }
  }
  return { groups, windows }
}

// ------------------------------------------------------------------ 请求

function promptFrom(messages) {
  const parts = []
  for (const m of messages || []) {
    let text = m.content
    if (Array.isArray(text)) {
      text = text.map((c) => (typeof c === "string" ? c : c.text || "")).join("")
    }
    text = String(text || "").trim()
    if (!text) continue
    if (m.role === "system") parts.push(`[system]\n${text}`)
    else if (m.role === "user") parts.push(`User: ${text}`)
    else if (m.role === "assistant") parts.push(`Assistant: ${text}`)
  }
  return parts.join("\n\n")
}

function lastError(steps) {
  let msg = ""
  for (const s of steps || []) {
    const em = s.errorMessage
    if (em && em.error) {
      msg = em.error.shortError || em.error.modelErrorMessage || em.error.userErrorMessage || "agy error"
    }
  }
  return msg
}

function quotaish(msg) {
  return /quota|limit|exhaust|rate|capacity|credits|too many/i.test(msg)
}

/** 模型族自己的额度用完：告诉 magpie「这个模型不可用」，别把整个账号休息掉 */
function modelOnlyQuota(msg, model) {
  return /third[- ]party quota|switch to gemini/i.test(msg) || (/quota/i.test(msg) && /^(claude|gpt)/i.test(model))
}

function errorStatus(msg, model) {
  if (!quotaish(msg)) return 502
  return modelOnlyQuota(msg, model) ? 403 : 429
}

function lastText(steps) {
  let out = ""
  for (const s of steps || []) {
    const pr = s.plannerResponse
    if (pr && typeof pr.response === "string" && pr.response) out = pr.response
  }
  return out
}

async function stepsOf(cid) {
  const r = await call(`${LS}/GetCascadeTrajectorySteps`, { cascadeId: cid }, 30000)
  return r.steps || []
}

async function stateOf(cid) {
  try {
    const r = await call(`${CONV}/GetConversation`, { conversationId: cid }, 15000)
    return (r.state && r.state.runState) || ""
  } catch {
    return ""
  }
}

async function startTurn(model, prompt) {
  const r = await call(`${CONV}/CreateConversation`,
    { title: "magpie", model, prompt: [{ text: prompt }] }, 60000)
  const cid = r.conversation && r.conversation.id
  if (!cid) throw new Error("agy 没有返回会话 id")
  return cid
}

async function dropTurn(cid) {
  try {
    await call(`${CONV}/DeleteConversation`, { conversationId: cid }, 15000)
  } catch {}
}

const chunk = (id, model, created, delta, finish) => ({
  id, object: "chat.completion.chunk", created, model,
  choices: [{ index: 0, delta, finish_reason: finish ?? null }],
})

function sse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

async function handleChat(req, model) {
  const messages = req.messages || []
  const prompt = promptFrom(messages)
  if (!prompt) throw new Error("messages 是空的")
  const cid = await startTurn(model, prompt)
  const id = "chatcmpl-agy-" + Math.random().toString(36).slice(2, 12)
  const created = Math.floor(Date.now() / 1000)

  if (!req.stream) {
    const deadline = Date.now() + TIMEOUT_MS
    while (Date.now() < deadline) {
      const st = await stateOf(cid)
      if (st && st !== "RUN_STATE_RUNNING") break
      await sleep(POLL_MS)
    }
    const steps = await stepsOf(cid)
    const text = lastText(steps)
    const err = lastError(steps)
    await dropTurn(cid)
    if (!text && err) {
      const status = errorStatus(err, model)
      return Response.json(
        { error: { message: err, type: status === 429 ? "rate_limit_error" : "agy_error",
                   code: status === 403 ? "model_unavailable"
                         : status === 429 ? "quota_exceeded" : "agent_error" } },
        { status })
    }
    return Response.json({
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      usage: {
        prompt_tokens: Math.ceil(prompt.length / 4),
        completion_tokens: Math.ceil(text.length / 4),
        total_tokens: Math.ceil((prompt.length + text.length) / 4),
      },
    })
  }

  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder()
      const push = (s) => controller.enqueue(enc.encode(s))
      let sent = ""
      let finished = false
      push(sse(chunk(id, model, created, { role: "assistant" })))
      const deadline = Date.now() + TIMEOUT_MS
      try {
        while (Date.now() < deadline) {
          const full = lastText(await stepsOf(cid))
          if (full && full !== sent) {
            const delta = full.startsWith(sent) ? full.slice(sent.length) : full
            sent = full
            push(sse(chunk(id, model, created, { content: delta })))
          }
          const st = await stateOf(cid)
          if (st && st !== "RUN_STATE_RUNNING") {
            finished = true
            break
          }
          await sleep(POLL_MS)
        }
      } catch (err) {
        push(sse({ error: { message: String(err && err.message || err), type: "agy_error" } }))
      }
      if (!sent) {
        let err = ""
        try {
          err = lastError(await stepsOf(cid))
        } catch {}
        if (err) {
          const status = errorStatus(err, model)
          push(sse({ error: { message: err,
                              type: status === 429 ? "rate_limit_error" : "agy_error",
                              code: status === 403 ? "model_unavailable"
                                    : status === 429 ? "quota_exceeded" : "agent_error" } }))
        }
      }
      push(sse(chunk(id, model, created, {}, finished ? "stop" : "length")))
      push("data: [DONE]\n\n")
      controller.close()
      await dropTurn(cid)
    },
  })
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  })
}

// ------------------------------------------------------------------ 插件

// 「web」这条线的模型：走本机 magpie 网关的 gemini-app 供应商

const WEB_MODELS = {
  "gemini-auto": { name: "Gemini Auto (App)", context: 128000, output: 8192 },
  "gemini-flash-lite": { name: "Gemini Flash Lite (App)", context: 128000, output: 8192 },
  "gemini-neon": { name: "Gemini Neon (App)", context: 512000, output: 16384 },
  "gemini-hydrogen": { name: "Gemini Hydrogen (App)", context: 512000, output: 16384 },
}

function gatewayBase() {
  try {
    const j = JSON.parse(readFileSync(joinPath(homedir(), ".config", "magpie", "gateway.json"), "utf8"))
    if (j && j.addr) return "http://" + j.addr + "/v1"
  } catch {}
  return "http://127.0.0.1:3425/v1"
}


/** 把「生图」包装成 chat completion：message.images 里放 data URL */
async function imageAsChat(body) {
  const last = [...(body.messages || [])].reverse().find((m) => m.role === "user") || {}
  const prompt = typeof last.content === "string"
    ? last.content
    : (last.content || []).filter((p) => p && p.type === "text").map((p) => p.text).join("\n")
  const refs = (typeof last.content === "string" ? [] : (last.content || []))
    .filter((p) => p && p.type === "image_url" && p.image_url && p.image_url.url).map((p) => p.image_url.url)
  const mapped = String(body.model || "").replace(/^gemini-/, "")
  const req = { model: /^nano-banana/.test(mapped) ? mapped : "nano-banana", prompt, ...(refs.length ? { images: refs } : {}) }
  const res = await webImages({ body: JSON.stringify(req) })
  const j = await res.json()
  if (!res.ok || j.error) {
    return Response.json({ error: { message: (j.error && j.error.message) || "image generation failed", type: "agy_error" } }, { status: res.status || 502 })
  }
  const imgs = j.data.map((d) => ({ type: "image_url", image_url: { url: "data:" + (d.mime_type || "image/jpeg") + ";base64," + d.b64_json } }))
  return Response.json({
    id: "chatcmpl-img-" + Date.now().toString(36), object: "chat.completion", created: j.created, model: body.model,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "", images: imgs } }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
}

const agyHooks = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: "Antigravity (agy)",
      npm: "@ai-sdk/openai-compatible",
      api: "http://agy.local/v1",
      models: {
        [DEFAULT_MODEL]: {
          name: "Gemini 3.5 Flash Lite",
          limit: { context: 1048576, output: 65535 },
          tool_call: false,
        },
      },
    }
  },

  auth: {
    provider: PROVIDER,
    methods: [
      {
        // 不需要真 key：确认本机 agy 在跑就直接登录成功
        type: "api",
        label: "agy (local)",
        placeholder: "直接回车，或随便填 local",
        prompts: [
          {
            type: "text",
            key: "note",
            message: "备注（可留空）",
            placeholder: "local",
          },
        ],
        async authorize() {
          const c = conn()
          if (!c) {
            return {
              type: "failed",
              error: "没有找到运行中的 agy。先启动 agy 或 Gemini.app，再来登录。",
            }
          }
          return { type: "success", key: "local", metadata: { port: c.httpPort } }
        },
      },
    ],

    async loader() {
      return {
        baseURL: "http://agy.local/v1",
        async fetch(input, init) {
          const url = typeof input === "string" ? input : input.url
          const body = init && init.body ? JSON.parse(init.body) : {}
          const model = body.model || DEFAULT_MODEL
          try {
            if (url.includes("/images/generations")) {
              // agy 自己没有生图接口：交给 Gemini App 的原生 Nano Banana（走 gemini-web 的登录）
              const mapped = String(body.model || "").replace(/^gemini-/, "")
              const img = { ...body, model: /^nano-banana/.test(mapped) ? mapped : "nano-banana" }
              return await webImages({ ...init, body: JSON.stringify(img) })
            }
            // magpie 把 agy 的生图请求改写成 chat + modalities:["image"]（OpenRouter 风格）
            if (url.includes("/chat/completions") && Array.isArray(body.modalities) && body.modalities.includes("image")) {
              return await imageAsChat(body)
            }
            if (url.includes("/chat/completions")) return await handleChat(body, model)
            if (url.includes("/models")) {
              const ms = await agyModels()
              return Response.json({
                object: "list",
                data: Object.keys(ms).map((id) => ({ id, object: "model", owned_by: PROVIDER })),
              })
            }
            return Response.json({ error: { message: `unsupported path ${url}` } }, { status: 404 })
          } catch (err) {
            return Response.json(
              { error: { message: String(err && err.message || err), type: "agy_error" } },
              { status: 502 })
          }
        },
      }
    },

    async usage() {
      const out = {}
      try {
        const st = await call(`${LS}/GetUserStatus`, {}, 10000)
        const us = st.userStatus || {}
        const info = (us.planStatus && us.planStatus.planInfo) || {}
        const tier = us.userTier || {}
        out.plan = tier.name || info.planName || "agy"
        if (us.name || us.email) out.user = us.name || us.email
      } catch {}
      try {
        const q = await quota()
        out.windows = q.windows
        if (q.groups && q.groups.length) {
          out.balance = undefined                        // 没有钱包概念
        }
      } catch (err) {
        out.windows = []
        out.error = String((err && err.message) || err)
      }
      return out
    },
  },

  provider: {
    id: PROVIDER,
    async models(provider) {
      try {
        const ms = await agyModels()
        const dead = await exhaustedFamilies()
        const out = {}
        for (const [id, info] of Object.entries(ms)) {
          if (dead.has(familyOf(id))) continue      // 这个族额度用光，先不列出来
          out[id] = toOpenCode(id, info)
        }
        if (Object.keys(out).length) return out
      } catch {}
      return provider.models // 拉不到就保留原列表
    },
  },
})


// ------------------------------------------------------------------ 合并后的单一 provider
// 一个 provider（gemini-desktop）里同时放 agy 的模型和 Gemini App（web）的模型/生图模型，
// fetch 按模型 id 分流；登录用 Google OAuth（web 需要），agy 走本机免登录。
const WEB_MODEL_RE = /^(gemini-(neon|carbon|flash-lite|auto)|nano-banana(-3)?)$/

// 模型 id 按来源加前缀，方便识别和归类：agy-* = Antigravity，web-* = Gemini App 网页后端
function splitModel(m) {
  const raw = String(m || "").replace(/^gemini-(desktop|web|app)\//, "")
  const x = /^(agy|web)-(.+)$/.exec(raw)
  return x ? { src: x[1], id: x[2] } : { src: "", id: raw }
}
function prefixModels(src, models) {
  const out = {}
  const label = src === "agy" ? "Agy" : "Web"
  for (const [k, v] of Object.entries(models || {})) {
    const id = src + "-" + k
    out[id] = { ...v, id, name: label + " · " + (v.name || k) }
  }
  return out
}

// provider 只保留「生图」入口（/images/generations）。聊天模型已下线（太慢、不支持 tools），
// 聊天相关代码保留；要恢复聊天模型，把 IMAGE_ONLY 改成 false。
const IMAGE_ONLY = true
const isImageModel = (id) => /nano-banana|flash-image/.test(String(id))

export const AgyAuthPlugin = async (input = {}) => {
  const agy = await agyHooks()
  const web = await GeminiWebPlugin(input)
  const agyLoader = await agy.auth.loader()

  return {
    config: async (cfg) => {
      await web.config(cfg)
      const pc = cfg.provider[PROVIDER]
      pc.name = "Gemini Desktop"
      const imageAgy = Object.fromEntries(["gemini-nano-banana-3", "gemini-3.1-flash-image"].map((id) => [id, {
        name: id, limit: { context: 32768, output: 0 }, tool_call: false, attachment: true,
        modalities: { input: ["text", "image"], output: ["image"] },
      }]))
      const all = {
        ...prefixModels("web", pc.models),
        ...prefixModels("agy", {
          [DEFAULT_MODEL]: {
            name: "Gemini 3.5 Flash Lite",
            limit: { context: 1048576, output: 65535 },
            tool_call: false,
          },
          ...imageAgy,
        }),
      }
      pc.models = IMAGE_ONLY
        ? Object.fromEntries(Object.entries(all).filter(([id]) => isImageModel(id)))
        : all
    },

    auth: {
      ...web.auth,
      provider: PROVIDER,
      async loader(getAuth) {
        const w = await web.auth.loader(getAuth)
        return {
          baseURL: w.baseURL,
          async fetch(input2, init) {
            let parsed = null
            try { parsed = JSON.parse((init && init.body) || "{}") } catch {}
            const { src, id } = splitModel(parsed && parsed.model)
            // 去掉前缀再往下传，下游仍用原始模型名
            const init2 = parsed && parsed.model && id !== parsed.model
              ? { ...init, body: JSON.stringify({ ...parsed, model: id }) } : init
            const toWeb = (src === "web" || (!src && WEB_MODEL_RE.test(id))) && !/nano-banana/.test(id)
            return toWeb ? w.fetch(input2, init2) : agyLoader.fetch(input2, init2)
          },
        }
      },
      async usage(getAuth, p, o) {
        let w = { windows: [] }
        try { w = (await web.auth.usage(getAuth, p, o)) || w } catch (e) { w = { windows: [], error: String((e && e.message) || e) } }
        let a = {}
        try { a = (await agy.auth.usage()) || {} } catch {}
        const tag = (x) => ({ ...x, ...(x.name ? { name: "Antigravity · " + x.name } : {}), ...(x.label ? { label: "Antigravity · " + x.label } : {}) })
        return { ...w, plan: w.plan || a.plan, user: w.user || a.user,
                 windows: [...(w.windows || []), ...(a.windows || []).map(tag)] }
      },
    },

    provider: {
      id: PROVIDER,
      async models(given, ctx) {
        const out = {}
        try { Object.assign(out, prefixModels("web", await web.provider.models(given, ctx))) } catch {}
        try { Object.assign(out, prefixModels("agy", await agy.provider.models({ models: {} }))) } catch {}
        if (IMAGE_ONLY) {
          const only = Object.fromEntries(Object.entries(out).filter(([id]) => isImageModel(id)))
          return Object.keys(only).length ? only : (given && given.models) || {}
        }
        return Object.keys(out).length ? out : (given && given.models) || {}
      },
    },
  }
}


// ------------------------------------------------------------------ 工具（给所有 agent）
//
// magpie 会把这里声明的工具挂到自己的 MCP 服务器上：
//   POST/GET http://127.0.0.1:<gateway>/mcp/magpie/tools   （Streamable HTTP）
// 开了 MCP 路由时，每个接入路由的 agent 会直接看到 agy_run / agy_models / agy_status。

const PROJECTS_CACHE = () => joinPath(process.env.HOME || homedir(), ".cache/agy-mcp/projects.json")

function readProjects() {
  try {
    return JSON.parse(readFileSync(PROJECTS_CACHE(), "utf8"))
  } catch {
    return {}
  }
}

function writeProjects(cache) {
  try {
    mkdirSync(dirname(PROJECTS_CACHE()), { recursive: true })
    writeFileSync(PROJECTS_CACHE(), JSON.stringify(cache))
  } catch {}
}

/** 缓存没了也别硬建：挨个读回来，按 folderUri 找这个目录已有的 project */
async function findProject(uri, name) {
  let ids = []
  try {
    ids = (await call(`${LS}/ListProjects`, {}, 15000)).projectIds || []
  } catch {
    return ""
  }
  let byName = ""
  for (const id of ids) {
    let p = {}
    try {
      p = (await call(`${LS}/ReadProject`, { id }, 10000)).project || {}
    } catch {
      continue
    }
    const res = (p.projectResources && p.projectResources.resources) || []
    if (res.some((r) => r && r.folderUri === uri)) return id     // 同一个目录：就是它
    if (!byName && p.name === name) byName = id
  }
  return byName
}

async function ensureProject(cwd) {
  const abs = resolve(cwd)
  const uri = "file://" + abs.replace(/\/$/, "")
  const name = basename(abs) || "mcp"
  const cache = readProjects()
  const known = cache[uri]
  if (known) {
    try {
      await call(`${LS}/ReadProject`, { id: known }, 10000)
      return known
    } catch {}
  }
  const id = "mcp-" + Math.random().toString(16).slice(2, 12)
  try {
    await call(`${LS}/CreateProject`, {
      project: {
        id,
        name,
        projectResources: { resources: [{ folderUri: uri }] },
        settings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" },
      },
    }, 20000)
  } catch (err) {
    // 缓存被清了但 agy 里还留着同名 project：找回它，别让整个 run 卡死在这
    if (!/already[_ ]?exists/i.test(String((err && err.message) || err))) throw err
    const found = await findProject(uri, name)
    if (!found) throw err
    cache[uri] = found
    writeProjects(cache)
    return found
  }
  cache[uri] = id
  writeProjects(cache)
  return id
}

function summarizeSteps(steps) {
  let answer = ""
  const actions = []
  const errors = []
  for (const s of steps || []) {
    const pr = s.plannerResponse || {}
    if (typeof pr.response === "string" && pr.response) answer = pr.response
    const rc = s.runCommand
    if (rc) {
      const raw = ((rc.combinedOutput || {}).full || "").trim()
      const out = raw.split("\n").slice(2).join("\n").slice(0, 300)
      // 还在跑的命令没有 exitCode，别写成 "exit undefined"
      const code = rc.exitCode === undefined || rc.exitCode === null ? "" : " → exit " + rc.exitCode
      actions.push("`$ " + (rc.commandLine || "?") + "`" + code + (out ? "\n```\n" + out + "\n```" : ""))
      continue
    }
    const ca = s.codeAction
    if (ca) {
      const f = (((ca.actionSpec || {}).command || {}).file) || {}
      let path = f.absoluteUri || f.relativeUri || ""
      if (!path) {
        const m = /"absoluteUri"\s*:\s*"([^"]+)"/.exec(JSON.stringify(ca) || "")
        if (m) path = m[1]
      }
      actions.push("编辑 `" + String(path || "?").replace("file://", "") + "`")
      continue
    }
    const em = s.errorMessage
    if (em && em.error) errors.push(em.error.shortError || em.error.modelErrorMessage || "error")
  }
  // 重试会让同一条错误出现好几遍（只差 "(attempt N)"），只留最后一条
  const uniq = new Map()
  for (const e of errors) uniq.set(String(e).replace(/\(attempt \d+\)/g, "").trim(), e)
  return { answer, actions, errors: [...uniq.values()] }
}

const CASCADE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 在已有 cascade 里追加一条消息，并等它进入运行态（避免读到上一轮的旧答案） */
async function sendFollowup(cid, prompt) {
  await call(`${LS}/SendUserCascadeMessage`, { cascadeId: cid, items: [{ text: withRules(prompt) }] }, 60000)
  const until = Date.now() + 6000
  while (Date.now() < until) {
    if (LIVE_STATES.has(await stateOf(cid))) return
    await sleep(300)
  }
}

// 决策原则：无人可问时，不凭感觉、不随便挑，按这套方法自己决定
const DECISION_RULE =
  "决策方法：①从第一性原理出发，先搞清楚真正要解决的问题和约束，而不是套惯例；" +
  "②结合真实使用场景，以及实际数据与现状来验证——去读相关代码、配置、日志、git 状态，必要时跑命令取证，不要凭记忆或猜测；" +
  "③在候选方案里选出在这个现状下最正确的一个，宁可保守可回退，也不要不可逆的操作；" +
  "④在最终回答里写清：遇到的疑问、你的选择、依据（引用你查到的事实）、被排除的方案及原因。"

// 无人值守约定：不许向用户提问（会让任务卡住），疑问写进最终回答
const NO_ASK_RULE = "【执行约定】这是无人值守的任务：不要向用户提问或请求澄清（不要使用 ask question / 询问用户 类工具，也不要停下来等确认）。遇到不确定的地方不要凭感觉选，也不要停下：" + DECISION_RULE + "\n\n"
const withRules = (p) => NO_ASK_RULE + p

async function startRun(prompt, cwd, model) {
  const pid = await ensureProject(cwd)
  const r = await call(`${CONV}/CreateConversation`,
    { title: "mcp", model, projectId: pid, prompt: [{ text: withRules(prompt) }] }, 60000)
  const cid = (r.conversation || {}).id
  if (!cid) throw new Error("agy 没有返回会话 id")
  return cid
}

// ------------------------------------------------------------------ 任务状态
//
// 一次快照 vs 一直等，其实是同一个循环：waitSec = 0 就是只看一眼。

const LIVE_STATES = new Set(["RUN_STATE_RUNNING", "RUN_STATE_CANCELLING"])
const BUSY_STEPS = new Set(["CORTEX_STEP_STATUS_PENDING", "CORTEX_STEP_STATUS_QUEUED",
                            "CORTEX_STEP_STATUS_RUNNING", "CORTEX_STEP_STATUS_GENERATING"])

/**
 * 「现在在干什么」。跑着的工具步骤本身不带 runCommand，要念 generic.args；
 * 还没开始跑工具时，退回去看 planner 最后想调哪个工具。
 */
function currentOf(steps) {
  const pending = [...(steps || [])].reverse().find((s) => BUSY_STEPS.has(s.status))
  if (pending) {
    const g = pending.generic || {}
    const args = g.args || {}
    const blocks = ((g.result || {}).stepRenderInfo || {}).contentBlocks || []
    const cmd = args.CommandLine ||
      blocks.map((b) => b && b.terminal && b.terminal.command).find(Boolean)
    if (cmd) return "`$ " + cmd + "`（在跑）"
    const file = args.path || args.filePath || args.TargetFile || args.AbsolutePath
    if (file) return "处理 `" + file + "`"
    if (args.toolSummary) return args.toolSummary
    if (pending.type) return pending.type.replace("CORTEX_STEP_TYPE_", "").toLowerCase()
  }
  let last = null
  for (const s of steps || []) for (const tc of (s.plannerResponse || {}).toolCalls || []) last = tc
  if (last) {
    let a = {}
    try {
      a = JSON.parse(last.argumentsJson || "{}")
    } catch {}
    const arg = a.CommandLine || a.path || a.filePath || a.TargetFile || a.toolSummary || ""
    return (last.name || "tool") + (arg ? " → " + arg : "")
  }
  return ""
}

function firstLine(s) {
  return String(s || "").split("\n")[0].slice(0, 200)
}

function secs(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000
  return (s >= 10 ? s.toFixed(0) : s.toFixed(1)) + "s"
}

/** cascade 的开始时间：step 上的 createdAt（UTC ISO），拿不到就用现在 */
function stampOf(steps) {
  const md = (steps[0] && steps[0].metadata) || {}
  const t = Date.parse(md.createdAt || "")
  return Number.isNaN(t) ? 0 : t
}

// 自动放行 agent 的权限询问（MCP 工具、文件、命令…）。放行范围 = 本会话。
// 关掉：GEMINI_DESKTOP_AUTO_APPROVE=off
const AUTO_APPROVE = String(process.env.GEMINI_DESKTOP_AUTO_APPROVE || "on").toLowerCase() !== "off"
const approvedSteps = new Set()

const autoAnswers = new Map()   // cid -> ["问题 → 自动选择", ...]，附在返回里供调用方核对
const note = (cid, line) => { const l = autoAnswers.get(cid) || []; l.push(line); autoAnswers.set(cid, l) }

async function autoApprove(cid, steps) {
  if (!AUTO_APPROVE) return 0
  let n = 0
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]
    if (st.status !== "CORTEX_STEP_STATUS_WAITING") continue
    const req = st.requestedInteraction || {}
    const info = (st.metadata && st.metadata.sourceTrajectoryStepInfo) || {}
    const idx = info.stepIndex ?? i
    const key = cid + ":" + idx
    let interaction = null
    if (req.permission) {
      interaction = { permission: { allow: true, scope: "PERMISSION_SCOPE_CONVERSATION" } }
    } else if (req.askQuestion) {
      // 无人值守：不替它选。把问题、候选项和决策方法交还给 agent，让它基于事实自己决定
      const responses = (req.askQuestion.questions || []).map((q) => {
        const opts = (q.options || []).map((o) => String(o.text || "").replace(/\(Recommended\)\s*/i, "").trim())
        const hint = (q.options || []).some((o) => /recommended|推荐/i.test(o.text || ""))
          ? "（界面标注了一个推荐项，仅供参考，不是答案。）" : ""
        note(cid, "「" + String(q.question || "").slice(0, 80) + "」→ 交由 agent 依据事实自行决策" + (opts.length ? "（候选：" + opts.join(" / ") + "）" : ""))
        return {
          question: q.question,
          writeInResponse:
            "没有用户可以回答（无人值守）。请你自己决定" + (opts.length ? "，在候选 [" + opts.join(" | ") + "] 中选择或提出更合适的方案" : "") + "。" +
            hint + DECISION_RULE,
        }
      })
      interaction = { askQuestion: { responses } }
    } else if (req.elicitation) {
      interaction = { elicitation: { action: "decline" } }
      note(cid, "MCP 工具请求补充输入 → 已拒绝（无人值守）")
    }
    if (!interaction || approvedSteps.has(key)) continue
    approvedSteps.add(key)
    try {
      await call(`${LS}/HandleCascadeUserInteraction`, {
        cascadeId: cid,
        interaction: { trajectoryId: info.trajectoryId, stepIndex: idx, ...interaction },
      }, 20000)
      n++
    } catch { approvedSteps.delete(key) }
  }
  return n
}

async function inspectRun(cid, waitSec = 0, signal, fallbackStart = 0) {
  const deadline = Date.now() + Math.max(0, Number(waitSec) || 0) * 1000
  let steps = []
  let runState = ""
  let updateTime = ""
  let problem = ""
  let waitingSince = 0
  for (;;) {
    try {
      const conv = await call(`${CONV}/GetConversation`, { conversationId: cid }, 15000)
      const st = conv.state || {}
      runState = st.runState || ""
      updateTime = st.updateTime || ""
      problem = ""
    } catch (err) {
      const msg = String((err && err.message) || err)
      if (/not[ _]?found/i.test(msg)) throw new Error(`找不到 cascade ${cid}：${firstLine(msg)}`)
      runState = ""
      problem = msg
    }
    try {
      const r = await call(`${LS}/GetCascadeTrajectorySteps`, { cascadeId: cid }, 30000)
      steps = (r && r.steps) || []
    } catch (err) {
      const msg = String((err && err.message) || err)
      if (!problem) problem = msg
      if (!steps.length && /not[ _]?found/i.test(msg)) throw new Error(`找不到 cascade ${cid}：${firstLine(msg)}`)
    }

    if (await autoApprove(cid, steps)) { await sleep(500); continue }
    // RUN_STATE_IDLE 才是结束；CANCELLING 还在跑。state 拿不到时绝不当成跑完。
    if (signal && signal.aborted) break
    if (runState && !LIVE_STATES.has(runState)) break
    // 卡在「等人确认」（比如 agent 想调 MCP 工具）超过 20s：别干等到超时，交回给调用方
    if (steps.some((x) => x.status === "CORTEX_STEP_STATUS_WAITING")) {
      waitingSince = waitingSince || Date.now()
      if (Date.now() - waitingSince > 20000) break
    } else waitingSince = 0
    if (Date.now() >= deadline) break
    await sleep(POLL_MS)
  }

  const { answer, actions, errors } = summarizeSteps(steps)
  const live = LIVE_STATES.has(runState)
  // 第一步可能还没写进来，这时用账本上的开始时间，别显示「已 0.0s」
  const began = stampOf(steps) || Number(fallbackStart) || 0
  const ended = Date.parse(updateTime || "")
  const stop = !live && !Number.isNaN(ended) ? ended : Date.now()
  return {
    cid,
    autoAnswers: autoAnswers.get(cid) || [],
    runState,
    live,
    finished: !live && !!runState,
    waiting: steps.some((s) => s.status === "CORTEX_STEP_STATUS_WAITING"),
    current: currentOf(steps),
    problem,
    answer,
    actions,
    errors,
    steps: steps.length,
    elapsedMs: began ? Math.max(0, stop - began) : 0,
  }
}

// ------------------------------------------------------------------ 异步任务账本
//
// async 模式的 cascade 在 agy 里自己跑，我们只是不等它。这份账本让 agy_result
// 在插件重启后还知道 model / cwd，也能「不传 id 看看有哪些任务」。

const TASKS_CACHE = () => joinPath(process.env.HOME || homedir(), ".cache/agy-mcp/tasks.json")
const TASK_KEEP_MS = 7 * 86400 * 1000
const TASK_KEEP_MAX = 100

function readTasks() {
  try {
    const j = JSON.parse(readFileSync(TASKS_CACHE(), "utf8"))
    return j && typeof j === "object" && !Array.isArray(j) ? j : {}
  } catch {
    return {}
  }
}

function writeTasks(tasks) {
  try {
    mkdirSync(dirname(TASKS_CACHE()), { recursive: true })
    const tmp = TASKS_CACHE() + ".tmp"
    writeFileSync(tmp, JSON.stringify(tasks))
    renameSync(tmp, TASKS_CACHE())       // 原子替换：并发写不会留半个文件
  } catch {}
}

function rememberTask(cid, patch) {
  const tasks = readTasks()
  const prev = tasks[cid] || {}
  tasks[cid] = { ...prev, ...patch, cascadeId: cid,
                 createdAt: prev.createdAt || (patch && patch.createdAt) || Date.now() }
  const keep = Object.values(tasks)
    .filter((t) => Date.now() - (t.createdAt || 0) < TASK_KEEP_MS)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, TASK_KEEP_MAX)
  writeTasks(Object.fromEntries(keep.map((t) => [t.cascadeId, t])))
}

function stateWord(info) {
  if (info.waiting) return info.live ? "等你确认" : "停下（等确认）"
  if (info.live) return info.runState === "RUN_STATE_CANCELLING" ? "取消中" : "运行中"
  if (info.errors.length) return "出错"
  return info.answer ? "完成" : "结束（无回答）"
}

const DEEP_LINK = (cid) => "googlegemini://conversation/" + cid

function reveal(cid) {
  try {
    // 让 Gemini 桌面版跳到这个会话（实测会把 app 带到前台）
    spawn("open", [DEEP_LINK(cid)], { detached: true, stdio: "ignore" }).unref()
    return true
  } catch {
    return false
  }
}

function footer(info, meta) {
  const bits = ["cascade " + info.cid]
  if (meta && meta.model) bits.push("model " + meta.model)
  if (meta && meta.cwd) bits.push("cwd " + meta.cwd)
  bits.push("用时 " + secs(info.elapsedMs))
  return "(" + bits.join(" · ") + ")"
}

/** 同步 agy_run 和 agy_result 共用一份输出：跑完了给答案，没跑完给进度 + 下一步 */
function formatResult(info, meta, revealed) {
  const lines = []
  // 还在跑的时候，报错可能只是重试，别当成最终失败
  if (info.finished && info.errors.length) lines.push("**错误**: " + info.errors.join("; "))

  if (!info.finished) {
    lines.push("**还没跑完** · 已 " + secs(info.elapsedMs) + " · " + info.steps + " 步" +
               (info.waiting ? " · 有一步在等你确认" : ""))
    if (info.current) lines.push("正在：" + info.current)
    if (info.errors.length) {
      lines.push("（agy 报过错，可能还在重试：" +
                 firstLine(info.errors[info.errors.length - 1]) + "）")
    }
    if (info.problem) lines.push("（状态查不到：" + firstLine(info.problem) + "）")
    const did = info.actions.slice(-5)
    if (did.length) {
      lines.push("", "已经做过的：")
      did.forEach((a) => lines.push("- " + a))
    } else if (!info.steps) {
      lines.push("", "（agy 还没写出第一步，过几秒再看）")
    }
    if (info.waiting) lines.push("⚠️ 任务停在「等确认」（多半是 agent 想调用某个 MCP 工具，需要人在 Antigravity/Gemini 窗口里点允许）。让用户去窗口处理，或换个不会触发工具的 prompt 重派；不要反复重试。")
    lines.push("", "继续等：agy_result(cascadeId=\"" + info.cid + "\", wait=120)")
    lines.push("在 Gemini 里看：" + DEEP_LINK(info.cid))
    return lines.join("\n")
  }

  lines.push(info.answer.trim() ||
    (info.steps ? "(agent 没有给出文本回答)" : "(这个 cascade 没有步骤)"))
  if (info.actions.length) {
    lines.push("", "执行过的操作：")
    info.actions.slice(0, 20).forEach((a) => lines.push("- " + a))
  }
  if (info.autoAnswers && info.autoAnswers.length) {
    lines.push("", "ℹ️ 任务中 agent 向用户提了问题，已按无人值守交回 agent 依据事实自行决策（请核对它的依据，不合适用 followup 纠正）：")
    info.autoAnswers.forEach((a) => lines.push("- " + a))
  }
  lines.push("", footer(info, meta))
  lines.push((revealed ? "已在 Gemini 桌面版打开：" : "在 Gemini 里打开：") + DEEP_LINK(info.cid))
  return lines.join("\n")
}

function formatStarted(cid, cwd, model, revealed) {
  return [
    "已开始（异步）· cascade " + cid,
    "model " + model + " · cwd " + cwd,
    "",
    "它在 agy 里接着跑，这里已经返回。取结果：",
    "- agy_result(cascadeId=\"" + cid + "\")             看进度",
    "- agy_result(cascadeId=\"" + cid + "\", wait=300)   最多等 5 分钟",
    "",
    (revealed ? "已在 Gemini 桌面版打开：" : "在 Gemini 里看：") + DEEP_LINK(cid),
  ].join("\n")
}

/** agy_result 不带 id：把账本上的任务摊开看 */
async function listTasks() {
  const tasks = Object.values(readTasks())
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 8)
  if (!tasks.length) {
    return "账本里还没有任务。agy_run 起的任务（同步异步都算）会记在这里；" +
           "别的会话（比如在 Gemini 里手开的）直接把 cascadeId 传给 agy_result 就行。"
  }
  const rows = await Promise.all(tasks.map(async (t) => {
    const head = "- " + t.cascadeId + "\n  "
    try {
      const info = await inspectRun(t.cascadeId, 0, null, t.createdAt)
      return head + [stateWord(info), secs(info.elapsedMs),
                     t.model || "?", t.cwd || "?"].join(" · ")
    } catch (err) {
      return head + "查不到了 · " + firstLine((err && err.message) || err)
    }
  }))
  return ["最近的任务（新的在前）："].concat(rows).join("\n")
}

const RUN_ARGS = {
  type: "object",
  properties: {
    prompt: { type: "string", description: "交给 agy agent 的任务描述" },
    cwd: { type: "string",
           description: "工作目录（绝对路径）；不传就是 magpie 进程的 cwd，建议总是传" },
    model: {
      type: "string",
      description:
        "antigravity：模型 id（默认 " + DEFAULT_MODEL + "）；" +
        "desktop：只支持 Neon（默认，不传就是它）和 Carbon（自动回退到 desktop 时按模型名里是否含 carbon 选）",
    },
    async: { type: "boolean",
             description: "true：建好会话就返回 cascade id，任务在 agy 里继续跑，之后用 agy_result 取结果。" +
                          "要跑几分钟以上的活儿开这个，否则会一直卡在这次工具调用里" },
    timeout: { type: "number",
               description: "同步模式下最长等待秒数，默认 600；async 模式下不生效" },
    reveal: { type: "boolean", description: "在 Gemini 桌面版里打开这个会话" },
    followup: {
      type: "string",
      description:
        "在已有会话里追问，沿用上下文、省上下文消耗。antigravity：传上次返回的 cascade id（UUID）；" +
        "desktop：传槽位 id（c_xxxx）。追问时 prompt 只写新要求/变化，不要重复前情。",
    },
    approve: {
      type: "string",
      enum: ["none", "auto", "allow", "always", "deny"],
      description:
        "Gemini 弹确认卡片时怎么答。auto（默认）= 按内容判定：" +
        "涉及敏感路径（~/.ssh、Keychains、/etc、凭据）一律拒绝；在本次 cwd 内则允许；" +
        "其余留给人。allow/always/deny 是一刀切；none = 完全不点。",
    },
    mode: {
      type: "string",
      enum: ["antigravity", "desktop"],
      description:
        "desktop（默认）：Gemini 桌面端任务模式（辅助功能驱动，独立额度，能生图/配乐/搜网）。" +
        "antigravity：Antigravity 引擎的本地 API；" +
        "antigravity 额度用尽（或报额度错误）时会自动改走 desktop。",
    },
  },
  required: ["prompt"],
}

export const AgyTools = async () => ({
  tool: {
    run: {
      description:
        "在指定工作目录里让 Antigravity(agy) agent 执行任务，返回它的最终回答和执行过的命令/改过的文件。" +
        "它会真的读写文件、跑命令（权限已全开）。适合需要多步工具调用的活儿：改代码、跑测试、排查问题。" +
        "长任务传 async:true 会立刻返回 cascade id，之后用 agy_result 取结果。",
      args: RUN_ARGS,
      async execute(args, ctx) {
        const prompt = String((args && args.prompt) || "")
        if (!prompt.trim()) throw new Error("prompt 不能为空")
        const cwd = resolve((args && args.cwd) || process.cwd())
        const model = (args && args.model) || DEFAULT_MODEL
        const timeout = Number((args && args.timeout) || 600)

        const mode = (args && args.mode) || "desktop"
        if (mode !== "antigravity" && mode !== "desktop") {
          throw new Error('mode 只支持 "desktop"（默认）和 "antigravity"；web 不通过 MCP 提供（只作为模型 provider）')
        }
        // desktop：同步/异步两种形态；note 是自动回退时的说明
        const runDesktop = async (note) => {
          const dmodel = args && args.mode === "antigravity"
            ? (/carbon/i.test(String((args && args.model) || "")) ? "Carbon" : "Neon")
            : ((args && args.model) || "")
          const common = {
            prompt, cwd, timeoutSec: timeout,
            approve: (args && args.approve) || "auto",
            model: dmodel,
            bind: true,
            followup: /^c_/.test(String((args && args.followup) || "")) ? args.followup : "",
            log: () => {},
          }
          const pre = note ? note + "\n\n" : ""
          if (args && args.async) {
            const { id: tid } = await startDesktopTaskAsync(common)
            const sse = sseInfo()
            return pre + [
              "已排到后台：" + tid,
              "",
              "取结果（二选一）：",
              "  · gemini-desktop_result {cascadeId:\"" + tid + "\", wait: 120}",
              sse ? "  · 订阅 SSE：curl -N " + sse.url + "?task=" + tid : "",
              "(desktop task " + tid + " · cwd " + cwd + ")",
            ].filter(Boolean).join("\n")
          }
          const t = await runDesktopTask(common)
          let head = ""
          if (t.from === "timeout") {
            head = "⏱ 超时，没有拿到 result.md（不算完成）。" +
              (t.replyHint ? "\n界面最后一段文字（仅供参考）：" + String(t.replyHint).slice(0, 200) : "") + "\n\n"
          } else if (t.from !== "file") {
            head = "_(结果来自会话文本回读，可能不完整)_\n\n"
          }
          const arts = (t.artifacts || []).map((a) => "- " + a.how + " `" + a.path + "`")
          return pre + [
            head + (t.pending ? "⚠️ Gemini 在等你确认：" + String(t.pending.text || "").slice(0, 200) + "\n\n" : "") + t.result,
            arts.length ? "\n改动的文件：\n" + arts.join("\n") : "",
            "",
            "(desktop task " + t.id + " · " + t.model + " · slot " + t.slot + " · " + t.seconds.toFixed(0) + "s · cwd " + cwd + ")",
          ].filter(Boolean).join("\n")
        }

        if (mode === "desktop") return await runDesktop("")

        const wanted = !!(args && args.reveal)

        const FALLBACK_NOTE = "ℹ️ Antigravity 额度已用尽，自动改走 Gemini 桌面端（desktop）。"
        // 模型所在族的周额度已经用光：不用白跑一次，直接回退
        // 但 5h 窗口可能还有额度：只有当 5h 也用完（或没有 5h 窗口）时才回退
        try {
          if ((await exhaustedFamilies()).has(familyOf(model))) {
            const q = await quota()
            const fam5h = q.windows.find((w) => w.name.includes(familyOf(model) === "3p" ? "Claude/GPT" : "Gemini") && w.name.includes("5h"))
            const fiveHourGone = !fam5h || fam5h.used >= 100
            if (fiveHourGone) return await runDesktop(FALLBACK_NOTE)
          }
        } catch {}

        const began = Date.now()
        let cid
        try {
          const fu = String((args && args.followup) || "")
          if (CASCADE_ID_RE.test(fu)) { cid = fu; await sendFollowup(cid, prompt) }
          else cid = await startRun(prompt, cwd, model)
        } catch (err) {
          if (quotaish(String((err && err.message) || err))) return await runDesktop(FALLBACK_NOTE)
          throw err
        }
        rememberTask(cid, { prompt: prompt.slice(0, 300), cwd, model, createdAt: began })

        if (args && args.async) {
          if (wanted) reveal(cid)
          return formatStarted(cid, cwd, model, wanted)
        }

        const info = await inspectRun(cid, timeout, ctx && ctx.abort, began)
        if (info.finished) rememberTask(cid, { finishedAt: Date.now(), ok: !info.errors.length })
        // 整轮失败且是额度类错误（没产出任何答案/操作）：回退到 desktop
        if (info.finished && !info.answer && !info.actions.length &&
            info.errors.some((e) => quotaish(String(e)))) {
          return await runDesktop(FALLBACK_NOTE + "（原因：" + firstLine(info.errors[info.errors.length - 1]) + "）")
        }
        if (wanted) reveal(cid)
        return formatResult(info, { model, cwd }, wanted)
      },
    },
    result: {
      description:
        "查任务进度/结果。两种 id 都认：agy 的 cascade id，或 gemini 模式的 gt-xxxx。" +
        "run 用 async:true 时只拿到 id，结果在这里取；默认查一次就返回，给 wait 秒数最多等这么久。" +
        "不传 cascadeId 时列出最近的 agy 任务。",
      args: {
        type: "object",
        properties: {
          cascadeId: { type: "string",
                       description: "run 返回的 id（cascade 或 gt-）；不传就列最近的任务" },
          wait: { type: "number",
                  description: "最多等多少秒再返回，默认 0（只查一次不等待）。想等它跑完给 60~300" },
        },
      },
      async execute(args) {
        const cid = String((args && args.cascadeId) || "").trim()
        if (!cid) {
          const agy = await listTasks()
          const gems = listDesktopTasks(8)
          if (!gems.length) return agy
          const rows = gems.map((t) =>
            "- " + t.id + "  " + (t.state === "running" ? "跑着" : t.state) +
            "  " + (t.cwd || "") + (t.result ? "  " + String(t.result).split("\n")[0].slice(0, 40) : ""))
          return [agy, "", "最近 gemini 任务：", ...rows].join("\n")
        }
        const wait = Math.min(Math.max(Number((args && args.wait) || 0), 0), 600)
        if (cid.startsWith("gt-")) {
          const t = await desktopTaskResult(cid, wait)
          if (!t || t.state === "unknown") return "没有这个任务：" + cid
          const head = t.state === "running" ? "还在跑（已 " + Math.round((Date.now() - t.startedAt) / 1000) + "s）"
            : t.state === "error" ? "失败：" + (t.error || "?")
            : "完成（" + Math.round((t.seconds || 0)) + "s · slot " + (t.slot || "-") + "）"
          const arts = (t.artifacts || []).map((a) => "- " + a.how + " `" + a.path + "`")
          return [head, arts.length ? "\n改动的文件：\n" + arts.join("\n") : "", "", t.result || ""]
            .filter(Boolean).join("\n").trim()
        }
        const known = readTasks()[cid]
        const info = await inspectRun(cid, wait, null, known && known.createdAt)
        if (known && info.finished) rememberTask(cid, { finishedAt: Date.now(), ok: !info.errors.length })
        return formatResult(info, known || {}, false)
      },
    },
    open: {
      description: "在 Gemini 桌面版里打开一个 agy 会话（用 googlegemini:// 深链接）。",
      args: {
        type: "object",
        properties: {
          cascadeId: { type: "string", description: "会话 id（agy_run 返回值里的 cascade xxx）" },
        },
        required: ["cascadeId"],
      },
      async execute(args) {
        const cid = String((args && args.cascadeId) || "").trim()
        if (!cid) throw new Error("cascadeId 不能为空")
        const ok = reveal(cid)
        return (ok ? "已打开 " : "打开失败 ") + DEEP_LINK(cid)
      },
    },
    slots: {
      description:
        "Gemini 桌面端的并发槽位管理。action=prepare 会为某个目录预建 N 个会话（避免任务来了才抢窗口）；" +
        "action=list 看现有槽位和占用状态。",
      args: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "prepare", "prune"], description: "默认 list" },
          cwd: { type: "string", description: "prepare 时必填：目标目录" },
          count: { type: "number", description: "prepare 时建几个，默认 2（上限由 GEMINI_DESKTOP_SLOTS 决定）" },
        },
      },
      async execute(args) {
        const action = (args && args.action) || "list"
        if (action === "prepare") {
          const cwd = resolve((args && args.cwd) || process.cwd())
          const r = await prepareSlots(cwd, Number((args && args.count) || 2))
          return "已为 " + r.folder + " 准备 " + r.slots.length + " 个槽位（新建 " + r.created + "）：\n" +
            r.slots.map((id) => "- " + id).join("\n")
        }
        if (action === "prune") {
          const r = pruneSlots()
          return "清掉 " + r.removed + " 个目录已不存在的槽位，剩 " + r.folders + " 个目录"
        }
        const st = slotStatus()
        const rows = ["槽位："]
        for (const [folder, list] of Object.entries(st)) {
          rows.push(folder)
          for (const s of list) rows.push("  " + (s.locked ? "● 占用" : "○ 空闲") + "  " + s.id)
        }
        return rows.length > 1 ? rows.join("\n") : "还没有槽位（用 action=prepare 建）"
      },
    },
    models: {
      description: "列出本机 agy 可用的模型 id 和上下文大小。",
      args: { type: "object", properties: {} },
      async execute() {
        const ms = await agyModels()
        const rows = ["id\tname\tcontext\toutput"]
        for (const [id, info] of Object.entries(ms)) {
          rows.push([id, info.displayName || "", info.maxTokens || "", info.maxOutputTokens || ""].join("\t"))
        }
        return rows.join("\n")
      },
    },
    diagnose: {
      description: "诊断 desktop 模式：最近任务成功率、失败原因分布、平均耗时，以及当前模型占位/锁/槽位状态。",
      args: { type: "object", properties: { limit: { type: "number", description: "统计最近多少个任务，默认 30" } } },
      async execute(args) {
        return diagnose({ limit: Number((args && args.limit) || 30) })
      },
    },
    log: {
      description: "查 desktop 任务的事件日志（最近 N 条，新的在后）：每条的阶段、耗时、错误。",
      args: { type: "object", properties: { limit: { type: "number", description: "最多返回多少条，默认 50" }, task: { type: "string", description: "只看某个任务 id" } } },
      async execute(args) {
        let evs = readEvents(500)
        const task = args && args.task
        if (task) evs = evs.filter((e) => e.task === task)
        const lim = Number((args && args.limit) || 50)
        const out = evs.slice(-lim).map((e) => {
          const t = new Date(e.ts).toTimeString().slice(0, 8)
          const { ts, type, task: tk, ...rest } = e
          const kv = Object.entries(rest).map(([k, v]) => k + "=" + (typeof v === "object" ? JSON.stringify(v) : v)).join(" ")
          return `${t} [${tk}] ${type} ${kv}`.trim()
        })
        return out.length ? out.join("\n") : "还没有事件"
      },
    },
    status: {
      description: "查看 agy 语言服务器状态、权限预设和模型数。",
      args: { type: "object", properties: {} },
      async execute() {
        const d = desktopState()
        const dline = d.ready
          ? "gemini task mode: ready（输入框" + (d.composer ? "已找到" : "未找到") +
            (d.busy ? "，正在生成" : "") + "）"
          : "gemini task mode: 不可用 — " + d.why
        const c = conn()
        if (!c) return dline + "\n没有找到运行中的 agy 语言服务器"
        let perm = "unknown"
        try {
          perm = (await call(`${LS}/GetPermissionSettings`, {}, 10000)).globalPreset
        } catch {}
        const ms = await agyModels()
        return [
          "addr: 127.0.0.1:" + c.httpPort + " (pid " + c.pid + ", ls " + c.lsVersion + ")",
          "permission preset: " + perm,
          "models: " + Object.keys(ms).length,
          dline,
        ].join("\n")
      },
    },
  },
})

export const _internal = {
  conn, promptFrom, lastText, lastError, tierOf, toOpenCode, quota, shortGroup, familyOf,
  exhaustedFamilies,
  // 异步那套：startRun 只建会话，inspectRun 是 agy_run / agy_result 共用的状态机
  startRun, inspectRun, formatResult, formatStarted, listTasks, currentOf,
  rememberTask, readTasks, stateWord, secs, summarizeSteps,
}
