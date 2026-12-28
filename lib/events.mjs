// 可观测性：事件日志 + 诊断。
//
// 每个任务的关键阶段都记一条事件到 events.jsonl（带时间戳、耗时、结果），
// 失败时记录错误码/原因；diagnose() 汇总最近的任务、成功率、失败分布、
// 以及当前桌面端/锁/槽位的健康状态。

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const STATE_DIR = join(homedir(), ".cache", "gemini-desktop")
const EVENTS_FILE = join(STATE_DIR, "events.jsonl")
const MAX_BYTES = 4 * 1024 * 1024   // 超过就轮转

/** 追加一条事件。永不抛错（可观测性不能影响主流程）。 */
export function emitEvent(taskId, type, data = {}) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    try {
      if (existsSync(EVENTS_FILE) && statSync(EVENTS_FILE).size > MAX_BYTES) {
        // 轮转：rename 成 .1（O(1)，不读 4MB）；保留上一个 .1 供排查
        try { unlinkSync(EVENTS_FILE + ".1") } catch {}
        renameSync(EVENTS_FILE, EVENTS_FILE + ".1")
      }
    } catch {}
    const line = JSON.stringify({ ts: Date.now(), task: taskId || "-", type, ...data })
    appendFileSync(EVENTS_FILE, line + "\n")
  } catch {}
}

/** 读最近 n 条事件（新的在后）。 */
export function readEvents(limit = 200) {
  try {
    let text = ""
    try { text = readFileSync(EVENTS_FILE + ".1", "utf8") } catch {}
    try { text += readFileSync(EVENTS_FILE, "utf8") } catch {}
    const lines = text.trim().split("\n").filter(Boolean).slice(-limit)
    const out = []
    for (const l of lines) {
      try { out.push(JSON.parse(l)) } catch {}
    }
    return out
  } catch {
    return []
  }
}

/** 读最近 n 个任务结果文件。 */
function recentTasks(limit = 30) {
  const dir = join(STATE_DIR, "tasks")
  try {
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"))
    const tasks = []
    for (const f of files) {
      try { tasks.push(JSON.parse(readFileSync(join(dir, f), "utf8"))) } catch {}
    }
    tasks.sort((a, b) => (b.finishedAt || b.startedAt || 0) - (a.finishedAt || a.startedAt || 0))
    return tasks.slice(0, limit)
  } catch {
    return []
  }
}

const ERROR_BUCKETS = [
  [/找不到输入框|composer/, "找不到输入框（窗口/composer 异常）"],
  [/没有窗口|sidebar/, "没有窗口（AX 窗口缺失）"],
  [/等模型空闲超时|拿不到模型/, "模型占位等待超时"],
  [/不切模型|切模型|切到/, "模型切换失败"],
  [/没有空闲槽位/, "没有空闲槽位"],
  [/槽位.*打不开/, "槽位打不开"],
  [/没绑上|关联文件夹|cwd 不在/, "目录绑定失败"],
  [/草稿/, "输入框有草稿"],
  [/超时/, "任务超时"],
]

function bucketOf(err) {
  const s = String(err || "")
  for (const [re, label] of ERROR_BUCKETS) if (re.test(s)) return label
  return s.slice(0, 60) || "未知"
}

/** 汇总最近任务 + 当前健康状态，生成可读的诊断报告。 */
export function diagnose({ limit = 30 } = {}) {
  const tasks = recentTasks(limit)
  const total = tasks.length
  const done = tasks.filter((t) => t.state === "done")
  const errs = tasks.filter((t) => t.state === "error")
  const running = tasks.filter((t) => t.state === "running")
  const okRate = total ? Math.round((done.length / total) * 100) : 0
  const secs = done.map((t) => t.seconds || 0).filter((x) => x > 0)
  const avg = secs.length ? (secs.reduce((a, b) => a + b, 0) / secs.length).toFixed(0) : "-"
  const fromDist = {}
  for (const t of done) { const k = t.from || "?"; fromDist[k] = (fromDist[k] || 0) + 1 }
  const errDist = {}
  for (const t of errs) { const k = bucketOf(t.error); errDist[k] = (errDist[k] || 0) + 1 }

  const lines = []
  lines.push(`最近 ${total} 个任务：成功 ${done.length}，失败 ${errs.length}，进行中 ${running.length}（成功率 ${okRate}%）`)
  if (avg !== "-") lines.push(`成功任务平均耗时 ${avg}s`)
  if (Object.keys(fromDist).length) lines.push("结果来源：" + Object.entries(fromDist).map(([k, v]) => `${k}×${v}`).join(" "))
  if (Object.keys(errDist).length) {
    lines.push("失败原因分布：")
    for (const [k, v] of Object.entries(errDist).sort((a, b) => b[1] - a[1])) lines.push(`  ${v}× ${k}`)
  }

  // 健康状态
  lines.push("", "当前状态：")
  try {
    const pin = JSON.parse(readFileSync(join(STATE_DIR, "model-pin.json"), "utf8"))
    lines.push(`  模型占位：${pin.model || "-"} count=${pin.count || 0}` + (pin.count > 5 ? " ⚠️ 可能泄漏" : ""))
  } catch {}
  try {
    const locks = readdirSync(join(STATE_DIR, "locks")).filter((f) => f.endsWith(".lock"))
    lines.push(`  锁：${locks.length} 个` + (locks.length ? "（" + locks.join(", ") + "）" : ""))
  } catch {}
  try {
    const slots = JSON.parse(readFileSync(join(STATE_DIR, "slots.json"), "utf8"))
    const n = Object.entries(slots).filter(([k]) => k !== "__meta__").reduce((a, [, v]) => a + (Array.isArray(v) ? v.length : 0), 0)
    lines.push(`  槽位池：${n} 个会话`)
  } catch {}
  try {
    const a = readAlerts()
    if (a.streak > 0) lines.push(`  连续失败：${a.streak} 次` + (a.streak >= 3 ? " ⚠️ 已触发自动恢复" : "") + (a.lastError ? `（最近：${String(a.lastError).slice(0, 60)}）` : ""))
  } catch {}
  try {
    const w = readWatchdog()
    if (w.count > 0) lines.push(`  自动重启：${w.count} 次（最近 ${w.lastReason || "?"}，${w.lastOk ? "成功" : "失败"}）`)
  } catch {}
  const recentErr = tasks.find((t) => t.state === "error")
  if (recentErr) lines.push(`  最近一次失败：${bucketOf(recentErr.error)}（${new Date(recentErr.finishedAt || 0).toLocaleString()}）`)

  return lines.join("\n")
}

// ---------------------------------------------------------------- 告警与自愈

const ALERTS_FILE = join(STATE_DIR, "alerts.json")
const WATCHDOG_FILE = join(STATE_DIR, "watchdog.json")

function readJson(p, d) { try { return JSON.parse(readFileSync(p, "utf8")) } catch { return d } }
function writeJson(p, v) {
  // 原子写：先写临时文件再 rename，避免多进程读到半截 JSON
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const tmp = p + "." + process.pid + ".tmp"
    writeFileSync(tmp, JSON.stringify(v, null, 1))
    renameSync(tmp, p)
  } catch {}
}

/** 记录一次失败/成功，更新连续失败计数；返回是否触发告警。 */
function withLock(p, fn) {
  // 轻量文件锁：最多等 2s，拿不到就照常执行（告警计数不精确也能接受）
  const lock = p + ".lock"
  const t0 = Date.now()
  let fd = null
  while (Date.now() - t0 < 2000) {
    try { mkdirSync(STATE_DIR, { recursive: true }); fd = (await_import_fs()).openSync(lock, "wx"); break } catch {}
    try { if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 5000) unlinkSync(lock) } catch {}
    const t = Date.now() + 30; while (Date.now() < t) { /* spin */ }
  }
  try { return fn() } finally {
    if (fd !== null) { try { (await_import_fs()).closeSync(fd) } catch {}; try { unlinkSync(lock) } catch {} }
  }
}
function await_import_fs() { return { openSync, closeSync } }

export function recordOutcome(ok, error = "") {
  return withLock(ALERTS_FILE, () => {
    const st = readJson(ALERTS_FILE, { streak: 0, lastError: "", lastAt: 0 })
    if (ok) { st.streak = 0; st.lastError = "" }
    else { st.streak = (st.streak || 0) + 1; st.lastError = String(error).slice(0, 200); }
    st.lastAt = Date.now()
    writeJson(ALERTS_FILE, st)
    return { streak: st.streak, alerted: !ok && st.streak >= 3 }
  })
}

export function readAlerts() { return readJson(ALERTS_FILE, { streak: 0 }) }

/** 记录一次自动重启事件（诊断用）。 */
export function recordRestart(reason, ok) {
  const st = readJson(WATCHDOG_FILE, { count: 0, lastAt: 0 })
  st.count = (st.count || 0) + 1
  st.lastAt = Date.now()
  st.lastReason = reason
  st.lastOk = !!ok
  writeJson(WATCHDOG_FILE, st)
}

export function readWatchdog() { return readJson(WATCHDOG_FILE, { count: 0 }) }
