// 任务完成的 SSE 通知。
//
// MCP 的 tools/call 是一次性的，长任务只能靠轮询。这里在插件宿主里起一个本地
// HTTP 服务，把异步任务的状态变化以 SSE 推出去，客户端订阅一次就能等结果。
//
//   GET http://127.0.0.1:8789/events?task=gt-xxxx   某条任务
//   GET http://127.0.0.1:8789/events                所有任务
//
// 端口：GEMINI_DESKTOP_SSE_PORT（默认 8789；0 = 随机）。

import { readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { taskFile } from "./desktop.mjs"

const DEFAULT_PORT = Number(process.env.GEMINI_DESKTOP_SSE_PORT || 8789)

let server = null
let boundPort = 0

function readTaskRaw(id) {
  try {
    return readFileSync(taskFile(id), "utf8")
  } catch {
    return null
  }
}

function snapshotOf(id) {
  const raw = readTaskRaw(id)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

let listening = null

/** 等端口就绪（最多等 ms） */
let createServer = null
async function loadHttp() {
  if (!createServer) {
    const mod = await import("node:http")
    createServer = mod.createServer
  }
  return createServer
}

export function ensureSseReady(ms = 1200) {
  ensureSse()
  if (boundPort) return Promise.resolve(boundPort)
  if (!server) return Promise.resolve(0)
  if (!listening) {
    listening = new Promise((resolve) => {
      const done = () => resolve(boundPort)
      server.once("listening", done)
      setTimeout(done, ms)
    })
  }
  return listening
}

/** 起服务（幂等）。返回实际端口，失败返回 0。 */
export function ensureSse() {
  if (server) return boundPort
  try {
    if (!createServer) { ensureSse(); return 0 }
    server = createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1")
      if (url.pathname === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true, port: boundPort }))
        return
      }
      if (url.pathname !== "/events") {
        res.writeHead(404).end("not found")
        return
      }

      const only = url.searchParams.get("task")
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      res.write(": connected\n\n")

      const ids = only ? [only] : null
      const state = new Map()
      let closed = false
      req.on("close", () => { closed = true })

      const tick = () => {
        if (closed) return
        const list = ids || listIds()
        let alive = false
        for (const id of list) {
          const snap = snapshotOf(id)
          if (!snap) continue
          const sig = JSON.stringify({ s: snap.state, m: snap.finishedAt || 0, p: snap.phase || "" })
          if (state.get(id) === sig) { if (snap.state === "running") alive = true; continue }
          state.set(id, sig)
          res.write(`data: ${JSON.stringify({ id, state: snap.state, phase: snap.phase || "",
                                              result: snap.result || "", error: snap.error || "",
                                              seconds: snap.seconds, artifacts: snap.artifacts })}\n\n`)
          if (snap.state === "running") alive = true
          else if (only) res.write("event: done\ndata: end\n\n")
        }
        if (only && !alive && state.size) {
          clearInterval(timer)
          res.end()
          return
        }
        res.write(": ping\n\n")
      }
      const timer = setInterval(tick, 600)
      tick()
    })
    server.on("error", () => { server = null; boundPort = 0 })
    server.listen(DEFAULT_PORT, "127.0.0.1", () => {
      boundPort = server.address().port
      console.error("[gemini-desktop] sse on http://127.0.0.1:" + boundPort + "/events")
    })
  } catch {
    server = null
    boundPort = 0
  }
  return boundPort
}

const TASK_DIR = join(homedir(), ".cache", "gemini-desktop", "tasks")

function listIds() {
  try {
    return readdirSync(TASK_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5))
  } catch {
    return []
  }
}

export function sseInfo() {
  return boundPort ? { url: "http://127.0.0.1:" + boundPort + "/events", port: boundPort } : null
}
