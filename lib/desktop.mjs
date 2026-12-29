// Gemini 桌面端「任务模式」驱动层。
//
// 思路（参考 Castor / GeminiDock 的公开设计，代码自己写）：
//   1. 在目标目录下建 .gemini-task/<id>/，写下 brief.md
//   2. 用 AX helper 把 brief 塞进 Gemini 的输入框并发送（零弹窗，不 AXRaise）
//   3. 等 Gemini 把结论写到 result.md（它自己有目录读写权限）
//   4. 顺手处理它可能弹的确认（Continue / Allow）
//
// 为什么用文件而不是读气泡：结果走文件是确定的，UI 文本是尽力而为。

import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { ensureSse, ensureSseReady, sseInfo } from "./sse.mjs"
import { emitEvent, recordOutcome, recordRestart, readAlerts } from "./events.mjs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

export const HELPER =
  process.env.GEMINI_DESKTOP_HELPER || join(ROOT, "bin", "ax-helper")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const STATE_DIR = join(homedir(), ".cache", "gemini-desktop")

// ---------------------------------------------------------------- 产物 diff
//
// 任务跑完告诉调用方「改了哪些文件」，这样调用方不用去读 .gemini-task/result.md。
const SKIP_DIRS = new Set([".git", "node_modules", ".gemini-task", ".venv", "__pycache__", "dist", "build"])

export function snapshot(cwd, cap = 4000) {
  const out = new Map()
  let n = 0
  const walk = (dir) => {
    let ents
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (n++ > cap) return
      if (e.name.startsWith(".") && SKIP_DIRS.has(e.name)) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); continue }
      try { out.set(p, statSync(p).mtimeMs) } catch {}
    }
  }
  walk(cwd)
  return out
}

export function diffSnapshot(cwd, before) {
  const after = snapshot(cwd)
  const added = []
  for (const [p, m] of after) {
    const old = before.get(p)
    if (old === undefined) added.push({ path: p.replace(cwd + "/", ""), how: "created" })
    else if (m > old + 1) added.push({ path: p.replace(cwd + "/", ""), how: "modified" })
  }
  return added.slice(0, 50)
}
const POOL_FILE = join(STATE_DIR, "slots.json")
const LOCK_DIR = join(STATE_DIR, "locks")
const SLOTS_PER_SCOPE = Number(process.env.GEMINI_DESKTOP_SLOTS_PER_SCOPE || process.env.GEMINI_DESKTOP_SLOTS || 2)
const SLOTS_TOTAL = Number(process.env.GEMINI_DESKTOP_SLOTS_TOTAL || 12)
const FOLDERS_CACHE = join(STATE_DIR, "folders.json")
const SLOT_BIND_FILE = join(STATE_DIR, "slot-binds.json")
const FOLDERS_TTL_MS = 24 * 60 * 60 * 1000

/** 调一次 AX helper，返回解析后的 JSON；失败抛出带 stderr 的错误 */
export function ax(subcmd, args = [], { timeout = 20000 } = {}) {
  const r = spawnSync(HELPER, [subcmd, ...args], {
    encoding: "utf8",
    timeout,
    env: process.env,
  })
  const out = (r.stdout || "").trim()
  let json = null
  if (out) {
    try {
      json = JSON.parse(out)
    } catch {
      json = { raw: out }
    }
  }
  if (r.status !== 0) {
    const err = new Error(
      `ax-helper ${subcmd} 失败 (${r.status}): ${(r.stderr || "").trim().slice(0, 300) || out.slice(0, 300)}`,
    )
    err.ax = json
    err.code = r.status
    throw err
  }
  return json || {}
}

export function frontmost() {
  try { return ax("frontmost", [], { timeout: 5000 }).name || "?" } catch { return "?" }
}

export function helperReady() {
  if (!existsSync(HELPER)) return { ok: false, why: `找不到 ${HELPER}（先 swiftc 编译）` }
  try {
    const v = ax("version", [], { timeout: 5000 })
    if (!v.trusted) {
      // 辅助功能是按「谁发起的」授权的：插件跑在 magpie 里，就要给 Magpie 授权，
      // 而不是给这个 helper 授权。
      const host = process.env.MAGPIE_ADDR ? "Magpie" : "运行这个工具的宿主 App（终端 / Magpie / 你用的客户端）"
      return {
        ok: false,
        why:
          "没有辅助功能权限。macOS 按「发起进程的宿主 App」授权，不是按这个 helper：" +
          "把 " + host + " 加进 系统设置 → 隐私与安全性 → 辅助功能 并打开开关。" +
          "（这个 helper 只是子进程，会继承宿主的授权）",
        helper: HELPER,
      }
    }
    return { ok: true, helper: HELPER }
  } catch (e) {
    return { ok: false, why: String(e.message || e) }
  }
}

// ---------------------------------------------------------------- 槽位池
//
// Gemini 桌面端只有一个窗口：一个会话在跑任务时，第二个任务必须换一个会话。
// 所以按目录维护若干个「槽位」（会话 id），任务来了租一个，跑完还回去。
//
// 注意：新会话只有发过消息后才会出现在侧栏（才有 id），所以：
//   · prepare 会发一条极短的初始化消息把槽位"坐实"
//   · run 没有空闲槽位时，就当场新建一个并把 brief 直接发出去（不浪费一次调用）

function readPool() {
  try { return JSON.parse(readFileSync(POOL_FILE, "utf8")) } catch { return {} }
}

function writePool(pool) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(POOL_FILE, JSON.stringify(pool, null, 1))
}

function slotLockPath(id) { return join(LOCK_DIR, id + ".lock") }

/** 当前宿主进程里正在跑的任务（owner 字段），进程退出即自动消失 */
const INFLIGHT = new Map()   // taskId -> {model, slot}
function inflightModels() { return new Set([...INFLIGHT.values()].map((x) => canonical(x.model)).filter(Boolean)) }
function inflightSlots() { return new Set([...INFLIGHT.values()].map((x) => x.slot).filter(Boolean)) }

/** 把模型名归一成规范名（用于 pin 比较） */
function canonicalModel(name) { return canonical(name) }

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

function tryLock(id) {
  mkdirSync(LOCK_DIR, { recursive: true })
  const p = slotLockPath(id)
  try {
    if (existsSync(p)) {
      // 持锁进程已经退出（或锁超过 30 分钟）：回收
      let holder = 0
      try { holder = Number(readFileSync(p, "utf8").trim()) || 0 } catch {}
      const stale = (holder && !pidAlive(holder)) || Date.now() - statSync(p).mtimeMs > 30 * 60 * 1000
      if (stale) unlinkSync(p)
    }
  } catch {}
  try {
    const fd = openSync(p, "wx")
    writeFileSync(p, String(process.pid))
    closeSync(fd)
    return true
  } catch { return false }
}

function unlock(id) {
  try { unlinkSync(slotLockPath(id)) } catch {}
  try { writeFileSync(join(LOCK_DIR, id + ".used"), String(Date.now())) } catch {}
}

function slotUsedAt(id) {
  try { return Number(readFileSync(join(LOCK_DIR, id + ".used"), "utf8")) || 0 } catch { return 0 }
}

// 整个 App 只有一个窗口：选会话 → 写输入框 → 发送 这三步必须串行，
// 否则两个任务的文字会串到同一个会话里。
const UI_LOCK = "__ui__"

async function withUiLock(fn, deadline, log = () => {}) {
  let waited = false
  while (true) {
    if (tryLock(UI_LOCK)) {
      try {
        return await fn()
      } finally {
        unlock(UI_LOCK)
      }
    }
    if (!waited) { log("等 UI 锁"); waited = true }
    if (Date.now() > deadline) throw new Error("等 UI 锁超时（另一个任务一直占着窗口）")
    await sleep(300)
  }
}

function sidebarIds() {
  const r = ax("sidebar", [], { timeout: 15000 })
  if (r.window === false) throw new Error("窗口暂时不存在")
  return (r.items || []).map((i) => i.id)
}

/** 窗口可能短暂消失（AXWindows=0）：带重试，直到窗口回来或超时 */
/** 等窗口出现（生成中窗口会短暂消失），超时返回 false */
async function waitWindow(ms = 20000) {
  const until = Date.now() + ms
  let triedEnsure = false
  while (Date.now() < until) {
    try {
      const r = ax("probe", [], { timeout: 5000 })
      if (r.windows > 0 && r.elements > 0) return true
    } catch {}
    // 窗口不见了（被隐藏/最小化/异常）：用 Castor 的做法恢复一次
    if (!triedEnsure) {
      triedEnsure = true
      try { const e = ax("ensure-window", [], { timeout: 30000 }); if (e && e.ok) return true } catch {}
    }
    await sleep(500)
  }
  return false
}

async function sidebarIdsRetry(ms = 8000) {
  const until = Date.now() + ms
  while (true) {
    try {
      const r = ax("sidebar", [], { timeout: 15000 })
      if (r.window !== false) return (r.items || []).map((i) => i.id)
    } catch {}
    if (Date.now() >= until) return []
    await sleep(500)
  }
}

/** Gemini 里已授权（关联）的顶层文件夹 */
export function listFolders() {
  // 生成中窗口会短暂消失，菜单也可能没弹出来：多等几轮
  for (let i = 0; i < 8; i++) {
    try {
      const items = (ax("folders", [], { timeout: 15000 }).items || [])
        .filter((x) => !x.includes("添加新文件夹"))
      if (items.length) return items
    } catch {}
    const t = Date.now() + 600
    while (Date.now() < t) { /* 短暂等待 */ }
  }
  return []
}

/** 关联文件夹列表：10 分钟内用缓存，避免每次都弹菜单 */
export function cachedFolders() {
  let stale = null
  try {
    const c = JSON.parse(readFileSync(FOLDERS_CACHE, "utf8"))
    if (Array.isArray(c.items) && c.items.length) {
      if (Date.now() - (c.at || 0) < FOLDERS_TTL_MS) return c.items
      stale = c.items      // 过期了，但先留着：刷新失败时兜底
    }
  } catch {}
  const items = listFolders()
  if (items.length) {
    try {
      mkdirSync(STATE_DIR, { recursive: true })
      writeFileSync(FOLDERS_CACHE, JSON.stringify({ at: Date.now(), items }))
    } catch {}
    return items
  }
  return stale || []       // 窗口缺失/菜单没弹出来：保留旧缓存，别把绑定搞丢
}

/** 已连接文件夹的真实路径（从 Gemini plist 书签读，不开菜单）。参考 GeminiDock resolve-mount。 */
export function connectedFolders() {
  try {
    const items = ax("connected-folders", [], { timeout: 10000 }).items || []
    return items.filter((p) => typeof p === "string" && p.startsWith("/"))
  } catch { return [] }
}

/**
 * cwd 所属的「已连接文件夹」（最长祖先）。找不到返回 null —— 调用方应直接失败，不碰 UI。
 * 家目录/根目录不算（会被拒绝绑定）。
 */
export function resolveMount(cwd) {
  const abs = String(cwd || "").replace(/\/$/, "")
  if (!abs || abs === HOME || abs === "/") return null
  let best = null
  for (const f of connectedFolders()) {
    const r = f.replace(/\/$/, "")
    if (r === HOME || r === "/") continue
    if (abs === r || abs.startsWith(r + "/")) {
      if (!best || r.length > best.length) best = r
    }
  }
  return best
}

function readSlotBinds() {
  try { const j = JSON.parse(readFileSync(SLOT_BIND_FILE, "utf8")); return j && typeof j === "object" ? j : {} } catch { return {} }
}
function writeSlotBind(slotId, folder) {
  if (!slotId || !folder) return
  try {
    const all = readSlotBinds()
    all[slotId] = folder
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(SLOT_BIND_FILE, JSON.stringify(all, null, 1))
  } catch {}
}

function refreshFoldersCache(items) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(FOLDERS_CACHE, JSON.stringify({ at: Date.now(), items }))
  } catch {}
}

/**
 * 一个 cwd 归属的「配额范围」：优先用所属的关联文件夹（同一目录树共享槽位），
 * 不在任何关联目录下就用它自己。这样多个项目各自有一份槽位配额。
 */
export function scopeOf(cwd) {
  const parts = cwd.split("/").filter(Boolean)
  let best = null
  for (const f of cachedFolders()) {
    const idx = parts.lastIndexOf(f)
    if (idx >= 0 && (!best || idx > best.idx)) best = { f, idx }
  }
  if (!best) return cwd
  return "/" + parts.slice(0, best.idx + 1).join("/")
}

/**
 * 把当前会话绑定到 cwd 所属的「关联文件夹」。
 * Gemini 只认顶层的已授权目录，所以取 cwd 路径里出现过的那个文件夹名。
 */
const HOME = homedir()

export function bindFolder(cwd, slotId = null) {
  // 家目录 / 根目录绝不绑定：绑上之后 Gemini 会去索引、上传整棵树
  if (cwd === HOME || cwd === "/" || cwd.replace(/\/$/, "") === HOME) {
    return { bound: false, skipped: true, available: [],
             why: "拒绝绑定家目录/根目录（会触发全盘文件上传）" }
  }

  const folders = cachedFolders()
  if (!folders.length) return { bound: false, available: [], why: "Gemini 里没有关联文件夹" }
  const parts = cwd.split("/").filter(Boolean)

  // 取最深的匹配（路径里越靠后越具体）
  let pick = null
  for (const f of folders) {
    const idx = parts.lastIndexOf(f)
    if (idx >= 0 && (!pick || idx > pick.idx)) pick = { f, idx }
  }
  if (!pick) return { bound: false, available: folders, why: "cwd 不在任何已关联文件夹下" }

  // 命中的文件夹本身也不能是家目录
  const folderPath = join(HOME, pick.f)
  if (folderPath === HOME) {
    return { bound: false, skipped: true, available: folders, why: "命中的是家目录，跳过" }
  }
  // 这个槽位之前已经绑过这个文件夹：直接用缓存，不查 bound、不打开菜单
  if (slotId && readSlotBinds()[slotId] === pick.f) {
    return { bound: true, cached: true, folder: pick.f, available: folders }
  }
  // 已经绑定了这个文件夹（输入区有它的 chip，此时没有「文件夹」按钮）：直接算成功
  try {
    const bound = (ax("bound", [], { timeout: 8000 }).items || [])
    if (bound.some((x) => x === pick.f || x.includes(pick.f))) {
      writeSlotBind(slotId, pick.f)
      return { bound: true, already: true, folder: pick.f, available: folders }
    }
  } catch {}
  try {
    const r = ax("bind", ["--folder", pick.f], { timeout: 15000 })
    if (r.ok) { refreshFoldersCache(folders); writeSlotBind(slotId, pick.f) }
    return { bound: !!r.ok, folder: r.bound || pick.f, available: folders }
  } catch (e) {
    return { bound: false, available: folders, why: String(e.message || e) }
  }
}

/** 发一条消息，等侧栏里出现新会话，返回它的 id */
/** 等指定会话空闲；持锁时间很短，避免堵住其他任务 */
async function waitSlotIdle(slotId, deadline, log = () => {}) {
  let waited = false
  while (Date.now() < deadline) {
    let busy = true
    try {
      busy = await withUiLock(async () => {
        ax("select", ["--id", slotId], { timeout: 15000 })
        await sleep(300)
        try { return !!ax("busy", [], { timeout: 8000 }).busy } catch { return true }  // 读不到 busy 当作还在忙，继续等
      }, deadline, log)
    } catch {
      await sleep(1500); continue   // 窗口缺失/选择失败：等一下再试，不要当空闲
    }
    if (!busy) return
    if (!waited) { log(`等 ${slotId} 空下来`); waited = true }
    await sleep(1500)
  }
}

function bumpMiss(folder, id) {
  try {
    const pool = readPool()
    const meta = (pool.__meta__ ||= {})
    const key = folder + "|" + id
    meta[key] = (meta[key] || 0) + 1
    writePool(pool)
    return meta[key]
  } catch {
    return 1
  }
}

function forgetSlot(folder, id) {
  try {
    const pool = readPool()
    const slots = pool[folder] || []
    pool[folder] = slots.filter((x) => x !== id)
    if (pool.__meta__) delete pool.__meta__[folder + "|" + id]
    writePool(pool)
  } catch {}
  unlock(id)
}

/** 侧栏里"当前选中"的会话 id（不猜第一条，避免把用户的私聊当成槽位） */
function selectedSlot() {
  try {
    const r = ax("sidebar", [], { timeout: 15000 })
    const sel = (r.items || []).find((i) => i.selected)
    return sel ? sel.id : null
  } catch {
    return null
  }
}

async function waitNewSlot(before, ms = 40000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    let ids
    try { ids = sidebarIds() } catch { await sleep(1000); continue }
    const fresh = ids.filter((id) => !before.has(id))
    if (fresh.length) {
      // 优先用"刚发过消息且被选中"的那个，最可靠
      const sel = selectedSlot()
      return sel && !before.has(sel) ? sel : fresh[0]
    }
    await sleep(1000)
  }
  return null // 拿不准就不记，绝不拿用户已有会话凑数
}

/** 预建槽位：new-chat → 绑目录 → 发一条初始化消息 → 拿 id */
async function createSlot(folder, log, doBind = false) {
  return withUiLock(async () => {
    const before = new Set(await sidebarIdsRetry())
    try { ax("new-chat", [], { timeout: 15000 }) } catch { return null }
    await sleep(800)
    if (doBind) bindFolder(folder)
    try {
      ax("set-text", ["--file", writeTemp("初始化槽位，只回复 ok")], { timeout: 20000 })
      ax("send", [], { timeout: 20000 })
    } catch { return null }
    const id = await waitNewSlot(before)
    if (id) log(`new slot ${id}`)
    return id
  }, Date.now() + 60000, log)
}

function writeTemp(text) {
  mkdirSync(join(STATE_DIR, "tmp"), { recursive: true })
  const p = join(STATE_DIR, "tmp", "init-" + Date.now() + ".md")
  writeFileSync(p, text)
  return p
}

/**
 * 租一个槽位。
 * @returns {Promise<{id?: string, fresh?: boolean}>}  fresh = 需要调用方新建会话
 */
async function acquireSlot(folder, deadline, log) {
  const pool = readPool()
  const slots = (pool[folder] ||= [])

  const pick = () => {
    for (const id of slots) if (tryLock(id)) return id
    return null
  }

  let got = pick()
  if (got) return { id: got }

  // 到上限也别等：新建一个会话（Gemini 会话不限量，上限只是「复用池」的大小）
  // 全局满了：先按最近使用淘汰一个别的 scope 的空闲槽位
  if (totalSlots() >= SLOTS_TOTAL) {
    pruneSlots()
    if (totalSlots() >= SLOTS_TOTAL) evictOne(folder)
  }
  return { fresh: true }
}

function rememberSlot(folder, id) {
  if (!id) return
  const pool = readPool()
  const slots = (pool[folder] ||= [])
  if (!slots.includes(id)) slots.unshift(id)
  // 池子只留最近的 SLOTS_PER_SCOPE 个（多出来的不删会话，只是不再复用）
  pool[folder] = slots.slice(0, SLOTS_PER_SCOPE)
  writePool(pool)
  tryLock(id)
}

function releaseSlot(id) { if (id) unlock(id) }

/** 全局到上限时，腾一个最久没用过的槽位（不动当前 scope、不动正在用的） */
function evictOne(keepScope) {
  const pool = readPool()
  const cands = []
  for (const [folder, ids] of Object.entries(pool)) {
    if (folder === "__meta__" || folder === keepScope) continue
    for (const id of ids) {
      if (existsSync(slotLockPath(id))) continue      // 正在用
      cands.push({ folder, id, used: slotUsedAt(id) })
    }
  }
  if (!cands.length) return false
  cands.sort((a, b) => a.used - b.used)
  const victim = cands[0]
  pool[victim.folder] = pool[victim.folder].filter((x) => x !== victim.id)
  if (!pool[victim.folder].length) delete pool[victim.folder]
  writePool(pool)
  try { unlinkSync(join(LOCK_DIR, victim.id + ".used")) } catch {}
  return true
}

function totalSlots() {
  const pool = readPool()
  return Object.entries(pool).reduce((n, [k, list]) => n + (k !== "__meta__" && Array.isArray(list) ? list.length : 0), 0)
}

/** 预建 n 个槽位 */
export async function prepareSlots(folder, n = 2, log = () => {}) {
  const pool = readPool()
  const slots = (pool[folder] ||= [])
  const want = Math.min(n, SLOTS_PER_SCOPE)
  let made = 0
  while (slots.length < want) {
    const id = await createSlot(folder, log)
    if (!id) break
    slots.unshift(id)
    made++
    writePool(pool)
  }
  writePool(pool)
  return { folder, slots: slots.slice(0, want), created: made }
}

/**
 * 清槽位：
 *   1. 目录已经不存在的，整组删掉
 *   2. 总数超过 GEMINI_DESKTOP_SLOTS_TOTAL 时，按最近使用时间淘汰最旧的
 */
export function pruneSlots() {
  const pool = readPool()
  let removed = 0
  for (const folder of Object.keys(pool)) {
    if (folder === "__meta__") continue
    if (!existsSync(folder)) {
      removed += pool[folder].length
      delete pool[folder]
    }
  }
  let total = Object.entries(pool)
    .filter(([k]) => k !== "__meta__")
    .reduce((n, [, v]) => n + v.length, 0)
  if (total > SLOTS_TOTAL) {
    const slots = []
    for (const [folder, ids] of Object.entries(pool)) {
      if (folder === "__meta__") continue
      for (const id of ids) slots.push({ folder, id, used: slotUsedAt(id) })
    }
    slots.sort((a, b) => a.used - b.used)
    for (const sl of slots) {
      if (total <= SLOTS_TOTAL) break
      pool[sl.folder] = (pool[sl.folder] || []).filter((x) => x !== sl.id)
      if (!pool[sl.folder].length) delete pool[sl.folder]
      total--
      removed++
    }
  }
  writePool(pool)
  return { removed, folders: Object.keys(pool).filter((k) => k !== "__meta__").length, total }
}

export function slotStatus() {
  const pool = readPool()
  const out = {}
  for (const [folder, ids] of Object.entries(pool)) {
    if (folder === "__meta__" || !Array.isArray(ids)) continue
    out[folder] = ids.map((id) => ({ id, locked: existsSync(slotLockPath(id)) }))
  }
  return out
}

/** 输入框内容是不是我们自己留下的 brief（.gemini-task/<id>/brief.md）？返回匹配的文件路径或 null */
function ownBriefResidue(cwd, text) {
  const norm = (x) => String(x || "").replace(/\r\n/g, "\n").trim()
  const t = norm(text)
  if (!t) return null
  try {
    const base = join(cwd, ".gemini-task")
    for (const id of readdirSync(base)) {
      try {
        const b = norm(readFileSync(join(base, id, "brief.md"), "utf8"))
        if (b && (b === t || t === b)) return id
      } catch {}
    }
  } catch {}
  return null
}

function newTaskId() {
  return "gt-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7)
}

function buildBrief(prompt, resultPath, followup = false) {
  const head = followup
    ? "这是同一个任务的追问：沿用本对话此前已经做过的内容，只处理下面这一件。"
    : "独立新任务：忽略本对话此前所有历史消息，只处理下面这一件。"
  return [
    head,
    "",
    "【执行约定】无人值守：不要向用户提问或等确认；不确定时不要凭感觉选：从第一性原理出发，结合真实场景、实际数据和当前现状（读代码/配置/日志，必要时取证）做出最正确的决定，并把疑问、选择、依据、被排除的方案写进结果文件。",
    "",
    prompt.trim(),
    "",
    "-----",
    "【结果文件约定】",
    "做完之后，把结论本身（Markdown 正文，不要只写 \"done\" 这类占位）写进：",
    resultPath,
    "用你的文件工具直接写这个文件。聊天里只回一句 done 就行，不用重复正文。",
  ].join("\n")
}

/**
 * 处理 Gemini 弹出来的确认（"允许访问 xxx?" / "要运行吗"…）。
 * choice: allow（单次允许）| always（始终允许）| deny（拒绝）
 */
// 命中这些的确认，永远不自动放行
const SENSITIVE = [
  /\/\.ssh\b/, /\/\.aws\b/, /\/\.gnupg\b/, /\/\.config\/gh\b/, /Keychains/i,
  /\/etc(\/|\b)/, /\/private\/etc/, /\/Library\/Application Support/i,
  /\.env\b/, /credential/i, /password/i, /token/i, /id_rsa/,
  /(^|[\s·"])~\/?(\s|$)/, /(^|[\s·"])Users\/[^/\s]+\/?(\s|$)/,
]

/**
 * 精细判定：不是"一刀切全允许/全拒绝"。
 * @returns {{action:"allow"|"always"|"deny"|"ask", why:string}}
 */
export function decideConfirmation(info, { cwd = "", approve = "auto" } = {}) {
  const text = String((info && info.text) || "")
  const buttons = ((info && info.buttons) || []).map((b) => b.label)
  if (!buttons.length) return { action: "ask", why: "没有可点的按钮" }

  // 调用方显式指定的策略优先
  if (approve === "deny") return { action: "deny", why: "调用方要求拒绝" }
  if (approve === "always") return { action: "always", why: "调用方要求始终允许" }
  if (approve === "allow") return { action: "allow", why: "调用方要求单次允许" }

  // auto：敏感路径拒绝
  const sensitive = SENSITIVE.find((re) => re.test(text))
  if (sensitive) return { action: "deny", why: "涉及敏感路径：" + sensitive.source }

  // auto：就在工作目录内允许
  const base = String(cwd || "").split("/").filter(Boolean).pop() || ""
  const underCwd = cwd && (text.includes(cwd) || text.includes(cwd.replace(/^\//, "")) ||
    (base.length > 2 && text.includes(base)))   // 卡片常只写文件夹名（"gemini-desktop"）
  if (underCwd) return { action: "allow", why: "就在本次工作目录内" }
  return { action: "ask", why: "auto 模式下不认识的请求，交给人" }
}

export function answerPending(choice = "allow", log = () => {}) {
  // 点确认必须持 UI 锁：否则可能点掉另一个并发任务的确认卡片
  let locked = false
  const t0 = Date.now()
  while (Date.now() - t0 < 5000) {
    if (tryLock("__ui__")) { locked = true; break }
    sleepSync(100)
  }
  try {
    const p = ax("pending", [], { timeout: 8000 })
    if (!p.pending) return null
    const labels = (p.buttons || []).map((b) => b.label).join(" / ")
    const r = ax("answer", ["--choice", choice], { timeout: 8000 })
    log(`confirm: ${labels} → ${choice}${r.ok ? "" : "（没点中）"}`)
    return { labels, clicked: r.clicked }
  } catch {
    return null
  } finally {
    if (locked) unlock("__ui__")
  }
}

/**
 * 在 Gemini 桌面端跑一个任务。
 * @returns {{ id, result, from: "file"|"reply"|"timeout", seconds, dir }}
 */
export async function runDesktopTask({ prompt, cwd, timeoutSec = 900, approve = "none", model, bind = false, followup, id: forcedId, log = () => {} }) {
  const ready = helperReady()
  if (!ready.ok) throw new Error(ready.why)

  // 主动预防重启（GeminiDock 思路）：Gemini.app 连续运行超过阈值、且没有别的任务在跑时重启一次
  try { maybeProactiveRestart(log) } catch {}

  // 目录未关联：直接失败（GeminiDock resolve-mount 思路）。碰 UI 之前就停，并给出已连接列表。
  if (bind) {
    const mount = resolveMount(cwd)
    if (!mount) {
      const list = connectedFolders()
      throw new Error(
        `cwd 不在任何已关联的 Gemini 文件夹下：${cwd}\n` +
        `已关联的文件夹：\n` + (list.length ? list.map((x) => "  - " + x).join("\n") : "  （无）") +
        `\n请在 Gemini 设置里添加父目录后再试。`)
    }
  }

  // desktop 模式：不指定就用 Neon；只允许 Neon / Carbon
  let wantModel = DESKTOP_DEFAULT_MODEL
  if (model) {
    wantModel = normalizeDesktopModel(model)
    if (!wantModel) {
      throw new Error(`desktop 模式只支持 Neon 和 Carbon（收到「${model}」）。` +
        `不传 model 就是 Neon。`)
    }
  }

  // 先占住模型：同模型可并发，不同模型排队（切模型会污染别人的任务）
  // 等模型：等别的任务用完（最多等到整个任务超时）
  const pin = await acquireModelPin(wantModel, Date.now() + Math.max(timeoutSec, 60) * 1000, log)
  if (!pin.ok) throw new Error("拿不到模型：" + (pin.error || "unknown"))
  const myTask = pin.ticket || (forcedId || newTaskId())
  let slotId = null
  const t0 = Date.now()
  const phases = {}
  const mark = (name) => { phases[name] = Math.round(Date.now() - t0) }
  const ev = (type, data = {}) => emitEvent(myTask, type, { cwd, model: pin.model, ...data })
  try {

  const id = forcedId || newTaskId()
  const dir = join(cwd, ".gemini-task", id)
  mkdirSync(dir, { recursive: true })
  const briefPath = join(dir, "brief.md")
  const resultPath = join(dir, "result.md")
  writeFileSync(briefPath, buildBrief(prompt, resultPath, !!followup), "utf8")

  const deadline = t0 + timeoutSec * 1000
  ev("start", { timeoutSec })
  await waitWindow(15000)
  const frontBefore = frontmost()
  const before = snapshot(cwd)


  // 先租一个槽位，避免两个任务抢同一个对话
  let held = null
  if (followup) {
    const fid = String(followup).startsWith("c_") ? followup : "c_" + followup
    if (!tryLock(fid)) throw new Error(`追问的会话 ${fid} 正在被别的任务使用`)
    slotId = fid
    held = { id: fid }
  } else {
    const scope = scopeOf(cwd)
    held = await acquireSlot(scope, deadline, log)
    slotId = held.id || null
    const inf = INFLIGHT.get(myTask); if (inf && slotId) inf.slot = slotId
  }
    // 先等这个会话空下来（在锁外等，不堵住别的任务）
    mark("slot")
    if (slotId) await waitSlotIdle(slotId, deadline, log)
    mark("idle")

    await withUiLock(async () => {
      if (!(await waitWindow(30000))) throw new Error("等 Gemini 窗口出现超时（30s）：应用可能没运行或窗口被隐藏")   // 生成中窗口会短暂消失，等它回来再操作
      let before = null
      let useFresh = !slotId
      if (slotId) {
        try {
          ax("select", ["--id", slotId], { timeout: 15000 })
          await sleep(400)
          // 复用的槽位可能是「对话」模式：切回任务模式，Gemini 才会写 result.md
          try { ax("mode", ["--set", "task"], { timeout: 8000 }) } catch {}
          mark("select")
          log(`slot ${slotId}`)
        } catch (e) {
          // 侧栏是虚拟列表：会话可能只是滚出去了，也可能真被删了。
          // 不删池子，本次改用新会话，连续两次找不到才剔除。
          const miss = bumpMiss(scopeOf(cwd), slotId)
          if (miss >= 2) forgetSlot(scopeOf(cwd), slotId)
          log(`槽位 ${slotId} 打不开（${miss} 次），改用新会话`)
          slotId = null
          useFresh = true
        }
      }
      if (useFresh) {
        before = new Set(await sidebarIdsRetry())
        ax("new-chat", [], { timeout: 15000 })
        await sleep(800)
        mark("new-chat")
        log("slot 新建")
      }
      // 新建和复用槽位都确保绑定了 cwd 所属的关联文件夹（否则 Gemini 写不了 result.md）
      let boundFolder = null
      if (bind) {
        const b = bindFolder(cwd, slotId)
        if (b.bound) boundFolder = b.folder
        mark("bind")
        ev(b.bound ? "bind" : "bind-fail", { folder: b.folder, cached: !!b.cached, already: !!b.already, why: b.why || "" })
        log(b.bound ? `绑到 ${b.folder}${b.cached ? "（缓存）" : b.already ? "（已绑定）" : ""}` : `没绑上：${b.why || "?"}`)
      }
      // 草稿保护：输入框里有人正在打的东西，绝不覆盖。
      // 但如果是我们自己的残留任务书（.gemini-task/*/brief.md 的内容），清掉再发，不算用户草稿。
      const draft = ax("composer", [], { timeout: 10000 })
      if (!draft.empty) {
        const residue = ownBriefResidue(cwd, draft.text || "")
        if (residue) {
          log(`清掉自己的残留任务书（${residue}）`)
          try { ax("set-text", ["--file", "/dev/null"], { timeout: 8000 }) } catch {}
          await sleep(200)
        } else {
          throw new Error(`Gemini 输入框里有未发送的草稿（${draft.chars} 字：「${draft.preview}」），` +
                          `为避免覆盖，这次不发。请先处理掉那条草稿。`)
        }
      }
      ax("set-text", ["--file", briefPath], { timeout: 30000 })
      const wrote = ax("composer", [], { timeout: 10000 })
      if (wrote.empty) throw new Error("写入输入框失败（AXValue 没生效）")

      const sent = ax("send", [], { timeout: 30000 })
      mark("send")
      log(`sent via ${sent.how || "?"}`)

      // 发送校验（GeminiDock 的 verifySubmitted / MAYBE_SENT 思路）：
      // 发送后要看到「正在生成」(busy) 或输入框清空，才算真的发出去了。
      let confirmed = false
      let maybeSent = false
      const sendWaitUntil = Date.now() + 6000
      while (Date.now() < sendWaitUntil) {
        await sleep(200)
        try {
          if (ax("busy", [], { timeout: 5000 }).busy) { confirmed = true; break }
          if (ax("composer", [], { timeout: 5000 }).empty) { confirmed = true; break }
        } catch {}
      }
      if (!confirmed) {
        // 界面没确认：任务可能已经发出（只是界面没刷新），标记 maybeSent，不再重发
        maybeSent = true
        log("警告：发送后界面未确认（可能已发出 MAYBE_SENT），不重发")
      }
      ev("sent", { how: sent.how, confirmed, maybeSent })
      if (!confirmed) {
        ev("maybe-sent", { promptChars: prompt.length })
      }

      if (before) {
        const got = await waitNewSlot(before)
        if (got) {
          slotId = got
          rememberSlot(scopeOf(cwd), got)
          if (boundFolder) writeSlotBind(got, boundFolder)   // 新槽位：绑定成功后记入缓存
          const inf = INFLIGHT.get(myTask); if (inf) inf.slot = got
          log(`slot ${got}`)
        }
      }
    }, deadline, log)

    let lastConfirmCheck = 0
    let pendingNote = null
    let pendingSince = 0
    while (Date.now() < deadline) {
      if (existsSync(resultPath)) {
        const text = readFileSync(resultPath, "utf8").trim()
        // 占位式的结果（"done"/"ok"）不能当结论：再等一下聊天正文；其余任何长度都接受
        if (text.length > 0 && !/^(done|ok|完成)[.。!！]?$/i.test(text)) {
          mark("result")
          ev("done", { from: "file", seconds: Math.round((Date.now() - t0) / 1000) })
          recordOutcome(true)
          return { id, slot: slotId || "-", result: text, from: "file",
                   seconds: (Date.now() - t0) / 1000, dir,
                   artifacts: diffSnapshot(cwd, before),
                   model: pin.model,
                   pending: pendingNote,
                   phases,
                   focusStolen: frontBefore !== frontmost() }
        }
      }
      if (approve !== "none" && Date.now() - lastConfirmCheck > 3000) {
        lastConfirmCheck = Date.now()
        try {
          const info = ax("pending", [], { timeout: 8000 })
          if (info.pending) {
            const d = decideConfirmation(info, { cwd, approve })
            log(`confirm: ${info.text ? info.text.slice(0, 60) : info.buttons.map((b) => b.label).join("/")} → ${d.action}（${d.why}）`)
            if (d.action !== "ask") {
              answerPending(d.action, log)
              pendingSince = 0
            } else {
              pendingNote = info
              if (!pendingSince) pendingSince = Date.now()
              // 需要人确认：别默默等到超时
              if (Date.now() - pendingSince > 30000) {
                throw new Error("Gemini 等你确认：" + (info.text || "").slice(0, 200) +
                  "（可用 approve:\"allow\" 放行，或自己点掉后重试）")
              }
            }
          } else {
            pendingSince = 0      // 卡片消失了：下次弹窗重新计时
          }
        } catch (e) {
          // 只吞掉探测本身的小错；「等你确认」的超时要抛出去
          if (String(e && e.message || "").includes("等你确认")) throw e
        }
      }
      await sleep(1500)
    }
  // 超时：没拿到 result.md。界面上的最后一段文字只作参考（hint），不算结果，也不算成功。
  let replyHint = ""
  const replyPath = join(dir, "reply.txt")
  try {
    ax("reply", ["--out", replyPath], { timeout: 20000 })
    if (existsSync(replyPath)) replyHint = readFileSync(replyPath, "utf8").trim()
  } catch {}
  mark("timeout")
  ev("timeout", { replyHint: replyHint.slice(0, 120), seconds: Math.round((Date.now() - t0) / 1000) })
  recordOutcome(false, "timeout")
  return {
    id,
    slot: slotId || "-",
    artifacts: diffSnapshot(cwd, before),
    result: "(超时，没有拿到 result.md；会话留在 Gemini 里，可以用 gemini 工具看)",
    from: "timeout",
    replyHint,
    seconds: (Date.now() - t0) / 1000,
    dir,
    phases,
  }
  } catch (err) {
    mark("error")
    const errMsg = String(err && err.message || err)
    ev("error", { error: errMsg.slice(0, 300), phases, win: windowHealth() })
    const oc = recordOutcome(false, errMsg)
    // 连续失败 ≥3 次：尝试自动恢复（重启 Gemini.app）。只做一次，避免风暴。
    if (oc.alerted) {
      try {
        const r = autoRestart("连续失败 " + oc.streak + " 次：" + errMsg.slice(0, 60))
        ev("auto-restart", { ok: r.ok, how: r.how, reason: r.reason })
      } catch (e2) { ev("auto-restart", { ok: false, error: String(e2 && e2.message || e2).slice(0, 120) }) }
    }
    throw err
  } finally {
    INFLIGHT.delete(myTask)
    releaseSlot(slotId)
    releaseModelPin(pin.model)
  }
}

const APP_MAX_UPTIME_MS = Number(process.env.GEMINI_DESKTOP_MAX_UPTIME_HOURS || 20) * 3600 * 1000

/** 主动预防重启：uptime 超阈值 + 没有别的任务 + 输入框无草稿（有草稿先备份）。 */
export function maybeProactiveRestart(log = () => {}) {
  if (String(process.env.GEMINI_DESKTOP_PROACTIVE_RESTART || "on").toLowerCase() === "off") return null
  // 有别的任务在跑就不动：本进程 INFLIGHT、跨进程的锁、模型占位
  if (INFLIGHT.size > 0) return null
  try {
    const liveLocks = readdirSync(LOCK_DIR).filter((f) => f.endsWith(".lock") && f !== "__ui__.lock" && f !== "__model__.lock" && f !== "__modelpin__.lock")
    if (liveLocks.length > 0) return null
    const pin0 = readPin()
    if (pin0.count > 0) return null
  } catch {}
  let uptime = 0
  try {
    const r = spawnSync("pgrep", ["-f", "Gemini.app/Contents/MacOS/Gemini"], { encoding: "utf8", timeout: 3000 })
    const pids = r.stdout.trim().split(/\s+/).filter(Boolean)
    for (const pid of pids) {
      const et = spawnSync("ps", ["-o", "etimes=", "-p", pid], { encoding: "utf8", timeout: 3000 }).stdout.trim()
      const sec = Number(et)
      if (sec > uptime) uptime = sec
    }
  } catch { return null }
  if (!uptime || uptime * 1000 < APP_MAX_UPTIME_MS) return null
  // 有草稿先备份（GeminiDock 做法）
  let draftBackup = ""
  try {
    const d = ax("composer", [], { timeout: 8000 })
    if (d && !d.empty) {
      const p = join(STATE_DIR, "draft-backup-" + Date.now() + ".txt")
      writeFileSync(p, d.preview || "")
      draftBackup = p
    }
  } catch {}
  log(`主动重启：Gemini.app 已运行 ${(uptime / 3600).toFixed(1)}h（超过 ${(APP_MAX_UPTIME_MS / 3600000).toFixed(0)}h）`)
  if (!tryLock("__restart__")) return null
  try {
    const r = autoRestart("uptime " + (uptime / 3600).toFixed(1) + "h", { force: true })
    return { ...r, uptimeSec: uptime, draftBackup }
  } finally { unlock("__restart__") }
}

/** 自动恢复：重启 Gemini.app（后台启动 open -g -j，不抢焦点）。 */
export function autoRestart(reason = "", { force = false } = {}) {
  let how = ""
  // 1) 窗口异常时先让 helper 的 ensure-window 试试（菜单→open-url→重启）
  if (!force) {
    try {
      const r = ax("ensure-window", [], { timeout: 60000 })
      if (r && r.ok) how = r.how || "ensure-window"
    } catch {}
  }
  // 2) 还是不行 / 强制重启：quit → 等退出 → open -g -j → 等窗口
  if (!how) {
    try {
      spawnSync("osascript", ["-e", 'tell application "Gemini" to quit'], { timeout: 15000 })
      const t = Date.now() + 8000
      while (Date.now() < t && geminiRunning()) sleepSync(300)      // 等它真的退出
      spawnSync("open", ["-g", "-j", "-a", "/Applications/Gemini.app"], { timeout: 15000 })
      const t2 = Date.now() + 20000
      while (Date.now() < t2 && !(geminiRunning() && windowHealth())) sleepSync(300)
      if (geminiRunning() && windowHealth()) how = "restart"
    } catch {}
  }
  const ok = how !== "" && !!windowHealth()
  recordRestart(reason || "auto", ok)
  return { ok, how, reason }
}

function geminiRunning() {
  try { return spawnSync("pgrep", ["-f", "Gemini.app/Contents/MacOS/Gemini"], { encoding: "utf8", timeout: 3000 }).stdout.trim() !== "" } catch { return false }
}
function sleepSync(ms) { try { spawnSync(process.execPath, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0," + ms + ")"], { timeout: ms + 2000 }) } catch {} }

/** 窗口健康快照（诊断用，不改变状态） */
export function windowHealth() {
  try { return ax("window-health", [], { timeout: 8000 }) } catch { return null }
}

export function desktopState() {
  const ready = helperReady()
  if (!ready.ok) return { ready: false, why: ready.why }
  try {
    const f = ax("find", [], { timeout: 15000 })
    let busy = false
    try {
      busy = !!ax("busy", [], { timeout: 8000 }).busy
    } catch {}
    return { ready: true, helper: HELPER, composer: !!(f.composer && f.composer.found), busy }
  } catch (e) {
    return { ready: false, why: String(e.message || e) }
  }
}

// ---------------------------------------------------------------- 模型
//
// Gemini 任务模式的模型是 App 里的一个下拉框，AXPress 打不开（需要真实点击且会抢焦点），
// 所以这里只做「读 + 校验」：调用方指定了模型但与 App 当前不一致时，明确报错而不是偷偷用错模型。

// desktop 模式只支持两档：Neon（默认）和 Carbon。氦太低端，不对外支持。
export const DESKTOP_DEFAULT_MODEL = "Neon"
const DESKTOP_ALLOWED = { neon: "Neon", carbon: "Carbon" }

export function normalizeDesktopModel(name) {
  const key = canonical(name)
  return DESKTOP_ALLOWED[key] || null
}

const MODEL_ALIASES = {
  helium: ["helium", "氦"],
  hydrogen: ["hydrogen", "氢"],
  neon: ["neon", "氖"],
  carbon: ["carbon", "碳"],
  argon: ["argon", "氩"],
  "flash-lite": ["flash lite", "flash-lite", "flash lite", "快速"],
  pro: ["pro", "专业"],
}

export function currentModel() {
  try { return ax("current-model", [], { timeout: 10000 }).name || "" } catch { return "" }
}

function canonical(name) {
  const n = String(name || "").toLowerCase()
  for (const [key, aliases] of Object.entries(MODEL_ALIASES)) {
    if (aliases.some((a) => n.includes(a))) return key
  }
  return n
}

/** 当前有几个任务占着槽位（不含 UI 锁） */
function runningSlots(excludeId) {
  try {
    return readdirSync(LOCK_DIR)
      .filter((f) => f.endsWith(".lock") && f !== "__ui__.lock" && f !== "__model__.lock" && f !== "__modelpin__.lock")
      .map((f) => f.replace(/\.lock$/, ""))
      .filter((id) => id !== excludeId)
  } catch {
    return []
  }
}

/** 切模型是全局状态：必须等没有别的任务在跑 */
async function waitAllIdle(deadline, log = () => {}) {
  let warned = false
  while (Date.now() < deadline) {
    if (runningSlots().length === 0) return true
    if (!warned) { log("有任务在跑，等它们结束再切模型"); warned = true }
    await sleep(1500)
  }
  return false
}

/** 用菜单栏「下一个模型」切到指定模型（不弹窗、不抢焦点） */
export function setModel(name) {
  try {
    const r = ax("model", ["--name", name], { timeout: 60000 })
    return { ok: !!r.ok, from: r.was || r.already || "", to: r.now || r.already || "", seen: r.seen || [] }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
}

// ---------------------------------------------------------------- 模型占位
//
// 模型是全局状态：任务跑着的时候切模型会污染它。所以「同模型的可以并发，
// 不同模型的排队」——用一份 {model, count} 的占位记录实现。
const PIN_FILE = join(STATE_DIR, "model-pin.json")

function readPin() {
  try { return JSON.parse(readFileSync(PIN_FILE, "utf8")) } catch { return { model: "", count: 0 } }
}

function writePin(p) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(PIN_FILE, JSON.stringify(p))
  } catch {}
}

/** 占住某个模型；返回 {ok, model} */
let PIN_SEQ = 0
export async function acquireModelPin(model, deadline, log = () => {}) {
  const want = canonicalModel(model || "")
  const ticket = "pin-" + process.pid + "-" + (++PIN_SEQ)
  let warned = false
  while (Date.now() < deadline) {
    if (tryLock("__modelpin__")) {
      try {
        // ① 本进程里正在跑的任务的模型（进程死了就自动没了）
        const live = inflightModels()
        const hasOther = [...live].some((m) => m !== want)
        if (hasOther) {
          if (!warned) { log("别的任务正在用另一个模型，等它结束"); warned = true }
        } else {
          // ② 先登记再切（持 __modelpin__ 锁，和别的 acquire 串行）
          INFLIGHT.set(ticket, { model: want, slot: null })
          const cur = currentModel()
          if (cur && !modelMatches(cur, want)) {
            const sw = setModel(want)
            if (!sw.ok) { INFLIGHT.delete(ticket); return { ok: false, error: sw.error || "切模型失败" } }
            log(`model ${sw.from} → ${sw.to}`)
          }
          const pin = readPin()
          const n = modelMatches(pin.model, want) ? (pin.count || 0) + 1 : 1
          writePin({ model: want, count: n })
          return { ok: true, model: want, ticket }
        }
      } finally {
        unlock("__modelpin__")
      }
    }
    await sleep(600)
  }
  return { ok: false, error: "等模型空闲超时" }
}

export function releaseModelPin(model) {
  if (tryLock("__modelpin__")) {
    try {
      const pin = readPin()
      const n = Math.max(0, (pin.count || 0) - 1)
      writePin(n ? { model: pin.model, count: n } : { model: "", count: 0 })
    } finally {
      unlock("__modelpin__")
    }
  }
}

export function modelMatches(a, b) {
  return canonical(a) === canonical(b) || canonical(a).includes(canonical(b))
}

// ---------------------------------------------------------------- 异步任务
//
// 长任务会一直占着 MCP 的调用，客户端容易超时。async 模式把活儿丢给一个 detached 进程，
// 立刻返回 task id，结果用 geminiResult 取。

const TASK_DIR = join(STATE_DIR, "tasks")

export function taskFile(id) { return join(TASK_DIR, id + ".json") }

export function readTask(id) {
  try { return JSON.parse(readFileSync(taskFile(id), "utf8")) } catch { return null }
}

function writeTask(id, obj) {
  mkdirSync(TASK_DIR, { recursive: true })
  writeFileSync(taskFile(id), JSON.stringify(obj, null, 1))
}

export async function startDesktopTaskAsync(opts) {
  const id = newTaskId()
  await ensureSseReady().catch(() => 0)
  writeTask(id, { id, state: "running", startedAt: Date.now(), cwd: opts.cwd, prompt: String(opts.prompt).slice(0, 200) })
  const runner = join(ROOT, "bin", "desktop-task.mjs")
  const child = spawn(process.execPath, [runner, JSON.stringify({ ...opts, id })], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  })
  child.unref()
  return { id }
}

export async function desktopTaskResult(id, waitSec = 0) {
  const deadline = Date.now() + Math.max(0, waitSec) * 1000
  while (true) {
    const t = readTask(id)
    if (!t) return { id, state: "unknown" }
    if (t.state !== "running") return t
    if (Date.now() >= deadline) return t
    await sleep(1500)
  }
}

/** 最近跑过的 gemini 任务（供 result 无参时列出） */
export function listDesktopTasks(limit = 10) {
  try {
    return readdirSync(TASK_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => readTask(f.replace(/\.json$/, "")))
      .filter(Boolean)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, limit)
  } catch {
    return []
  }
}

export function cleanupTask(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}
