# `gemini-desktop` 最近 3 个提交（`HEAD~3..HEAD`）Code Review 报告

审查范围：`git diff HEAD~3..HEAD`（提交 `5e3dc89`、`3011833`、`5c40adc`），重点覆盖 `core/ax_helper.swift`、`lib/events.mjs`、`lib/desktop.mjs`、`index.mjs` 及其与 `bin/desktop-task.mjs` 多进程异步架构的交互。

---

## 一、四个重点关注项的直接结论

1. **并发 / 锁 / 异常路径**：存在阻断级缺陷。
   - `runDesktopTask` 的 `catch` 块引用了 `try` 块内的 `const mark / ev / phases`，**每次异常都会触发 `ReferenceError: mark is not defined`**，导致本次新增的错误快照、告警、自动重启全部失效且吞掉真实错误。
   - 异步任务通过 `startDesktopTaskAsync` 为每个任务 `spawn` 独立 detached 进程（`bin/desktop-task.mjs`），但 `maybeProactiveRestart` 仅检查进程内 `INFLIGHT.size > 0`，`autoRestart` 与锁外 `waitWindow` 均不持有 `UI_LOCK`，多进程并发下会互相杀 App。
   - `events.jsonl` 轮转与 `alerts.json` / `watchdog.json` 的读改写均无锁、非原子，多进程并发下会丢计数或读到半截 JSON 导致状态归零。
2. **`ensure-window` 的边界**：存在多个必然失败或逻辑自相矛盾的边界。
   - 重启分支（2.5）在重启 App 后仍用**旧 PID 的 `ax0` / `app0`** 轮询 `mainWindow(ax0)`，必然空转 10 秒并返回 `ok: false`。
   - 顶层无条件调用 `geminiApp()` 会在 App 未运行时直接 `exit(2)`，导致 `ensure-window` 无法拉起已退出的 App。
   - 恢复窗口后第 3 步立刻把 `wasHidden` 的应用重新 `hide`，导致窗口瞬间又退回 `AXWindows` 只有自引用的不可用状态。
   - 未处理最小化窗口（`AXMinimized`），且步骤 2.5 未按注释校验 `onscreen` 就杀进程。
3. **`autoRestart` 会不会误重启**：**会，而且双向出错**。
   - **该重启时没重启**：`maybeProactiveRestart` 调 `autoRestart`，但 `autoRestart` 先调 `ensure-window`，健康窗口直接返回 `how: "already"`，跳过重启却记“重启成功”，导致后续每次任务都重复触发。
   - **不该重启时乱重启**：`runDesktopTask` 把草稿保护、等待人工确认、会话被占用等用户/业务错误都算入连续失败；达到 3 次后无冷却、不重置 `streak`，第 3、4、5… 次每次都会重启，形成重启风暴；且 `GEMINI_DESKTOP_MAX_UPTIME_HOURS` 配错成非数字（`NaN`）时每次任务都会触发主动重启。
4. **事件日志写入是否会影响主流程**：
   - **不会抛异常中断主流程**：`emitEvent` 外层有完整的 `try { ... } catch {}`（含 `JSON.stringify`）。
   - **但会同步阻塞主流程**：全部为同步文件 I/O，尤其是 `size > 4MB` 时的轮转会同步全量读入 4MB + `split("\n")` + 重写原文件；若单条事件较大（如携带 `win` 快照和长 `error`），保留 2000 行后可能仍接近 4MB，导致频繁触发同步大文件读写并阻塞 MCP 主进程事件循环。

---

## 二、按严重程度的问题清单

### P0（阻断 / 必然失效）

#### P0-1：`runDesktopTask` 的 `catch` 块必然抛出 `ReferenceError`，错误埋点与自愈全部失效
- **位置**：`lib/desktop.mjs:687-700`, `lib/desktop.mjs:872-884`
- **问题**：`const phases = {}`、`const mark = ...`、`const ev = ...` 均在 `try {`（687 行）块内部声明；在 ES Module 严格模式下，`const` 为块级作用域，在 `} catch (err) {`（872 行）中完全不可见。一旦 `runDesktopTask` 进入 `catch`，第 873 行 `mark("error")` 立即抛出 `ReferenceError: mark is not defined`，导致：
  1. `ev("error", ...)`、`windowHealth()`、`recordOutcome(false)`、`autoRestart()` **永远不会执行**；
  2. 原始异常 `err` 被吞掉，调用方和任务文件里只能看到 `ReferenceError: mark is not defined`。
- **修改建议**：将 `t0`、`phases`、`mark`、`ev` 的声明移到 `try` 之前（与 `myTask`、`slotId` 同级），并注意在 `mkdirSync` / `writeFileSync` 之前初始化它们。

#### P0-2：`ensure-window` 重启分支仍轮询旧进程 `ax0`，必然失败且白等 10 秒
- **位置**：`core/ax_helper.swift:402-403`, `core/ax_helper.swift:431-445`
- **问题**：第 402-403 行缓存了旧进程的 `app0` 和 `ax0`。第 431-435 行 `osascript quit` + `open -g -j` 重启后，Gemini.app 已经是新 PID，但第 437-438 行仍在用已死亡的 `ax0` 轮询 `mainWindow(ax0)`。结果必然空转 50 次（10 秒）返回 `ok: false`，既不会还原状态（443-444 行同样用旧 `app0`/`ax0`），又会导致 `autoRestart()`（`lib/desktop.mjs:934-944`）误以为失败再执行第二次重启。
- **修改建议**：将 `app0`、`ax0` 改为 `var`。在 `open -g -j` 之后，每次轮询重新查找当前运行中的 Gemini `NSRunningApplication`（不要用会直接 `exit(2)` 的 `geminiApp()`），取得新 PID 后重建 `ax0 = AXUIElementCreateApplication(newApp.processIdentifier)` 再检测 `mainWindow(ax0)`，步骤 3 还原状态也使用新的 `app0` / `ax0`。

#### P0-3：`autoRestart()` 等待 App 退出的 `while` 条件写反
- **位置**：`lib/desktop.mjs:936-938`
- **问题**：
  ```js
  const q = spawnSync("osascript", ["-e", 'tell application "Gemini" to quit'], { timeout: 15000 })
  const t = Date.now() + 8000
  while (Date.now() < t && !geminiRunning()) sleepSync(300)
  ```
  本意是“等进程退干净再 `open`”，但条件写成了 `!geminiRunning()`。当进程**还在运行**时循环直接跳过、立刻 `open` 打在正在退出的旧进程上；当进程**已经退出**时反而白等满 8 秒。
- **修改建议**：改为 `while (Date.now() < t && geminiRunning()) sleepSync(300)`。

#### P0-4：多进程异步架构下 `maybeProactiveRestart` / `autoRestart` 无跨进程活跃检查且无锁，会误杀并发任务
- **位置**：`lib/desktop.mjs:669`, `lib/desktop.mjs:878-883`, `lib/desktop.mjs:895-948`（结合 `bin/desktop-task.mjs`）
- **问题**：
  1. `startDesktopTaskAsync` 为每个异步任务 `spawn` 独立子进程，每个子进程内的 `INFLIGHT` Map 都是空的。`maybeProactiveRestart`（898 行）只检查 `if (INFLIGHT.size > 0) return null`，并未兑现注释中“模型占位 `count>0`”的检查，也未检查 `runningSlots()`（`locks/*.lock`）。只要 App uptime 超阈值，新启动的异步任务会直接杀掉其他进程正在执行的任务。
  2. `maybeProactiveRestart` 与 `autoRestart` 均未获取 `UI_LOCK` 或专用 `__restart__` 锁，多个任务同时启动或连续失败时会并发执行重启，互相 `quit`/`open` 冲突，或直接中断正在持锁发消息的任务。
- **修改建议**：
  1. 封装跨进程空闲判定 `hasActiveTasks()`：同时检查 `INFLIGHT.size > 0`、清理过期锁后的 `runningSlots().length > 0`（确认持锁 PID 存活）以及 `readPin().count > 0`；
  2. 重启逻辑必须先非阻塞尝试获取 `__restart__` 锁与 `UI_LOCK`（拿不到说明有任务在操作窗口或已有进程在重启，直接跳过），持锁后二次校验空闲状态再重启。

#### P0-5：`maybeProactiveRestart` 调 `autoRestart` 永远不会真的重启，且 `ok` 判定为假阳性
- **位置**：`lib/desktop.mjs:921`, `lib/desktop.mjs:926-947`
- **问题**：
  1. `maybeProactiveRestart` 调用 `autoRestart("uptime ...")`，而 `autoRestart` 第 931 行优先调用 `ax("ensure-window")`。正常运行的 App 窗口完好，`ensure-window` 直接返回 `{"ok": true, "how": "already"}`，于是 `autoRestart` 跳过 `quit + open` 直接返回成功，并向 `watchdog.json` 记一次“重启成功”。由于 App 从未重启，uptime 持续超阈值，此后**每一次任务都会重复触发**，导致 `watchdog.json` 计数飙升且反复备份草稿。
  2. 第 945 行 `const ok = how !== "" && !!windowHealth()`：只要进程存活，`windowHealth()` 就会返回对象（哪怕 `mainWindowFound: false`），`!!obj` 恒为 `true`，无法反映窗口是否真的恢复。
- **修改建议**：
  1. 给 `autoRestart(reason, { forceRestart = false })` 增加参数，`maybeProactiveRestart` 传 `forceRestart: true` 直接走 `quit + open`；
  2. 第 945 行改为 `const wh = windowHealth(); const ok = how !== "" && !!(wh && wh.mainWindowFound)`，并在 `open` 之后轮询等待 `mainWindowFound === true`（而非仅 `geminiRunning()`）。

#### P0-6：`ax_helper.swift` 顶层无条件 `geminiApp()` 导致 App 未运行时 `ensure-window` / `window-health` / `version` 全部崩溃
- **位置**：`core/ax_helper.swift:245`, `core/ax_helper.swift:343-344`, `core/ax_helper.swift:367`, `core/ax_helper.swift:402`
- **问题**：第 343 行在 `switch cmd` 之前就调用 `let app = geminiApp()`，若 Gemini.app 未运行直接 `exit(2)`。导致：
  1. `ensure-window` 在 App 崩溃/未启动时根本进不到分支，无法拉起应用；
  2. `window-health` 无法返回结构化的 `running: false` 快照；
  3. 连 `version`（被 `helperReady()` 调用）、`frontmost`、`authorize` 都会因为 Gemini 没开而报错，导致 `runDesktopTask` 在第 666 行直接失败，根本走不到 `waitWindow`/`ensure-window`。
- **修改建议**：拆分为 `findGeminiApp() -> NSRunningApplication?` 和 `requireGeminiApp() -> NSRunningApplication`。顶层不调用 `geminiApp()`：`version`/`frontmost`/`authorize` 直接运行；`window-health` 在未运行时返回 `{"running": false, "mainWindowFound": false}`；`ensure-window` 在未运行时直接 `open -g -j -a /Applications/Gemini.app` 并等待窗口出现。同时删除 367/402 行重复获取。

---

### P1（高危 / 功能严重缺陷）

#### P1-1：`ensure-window` 恢复后立刻把 `wasHidden` 的应用重新隐藏，导致窗口瞬间再次失效
- **位置**：`core/ax_helper.swift:251`, `core/ax_helper.swift:256`, `core/ax_helper.swift:442-445`
- **问题**：第 251 行注释已确认“Gemini.app 隐藏后 `AXWindows` 只返回 `AXApplication` 自引用”，且 `pickWindow` 强制要求 `AXStandardWindow`。但 `ensure-window` 恢复出窗口后，第 443-444 行若检测到 `wasHidden`，立刻又通过 `kAXHiddenAttribute = true` 把它藏回去。结果 `waitWindow()` 返回 `true`，紧接着的 `select` / `new-chat` / `set-text` 再调 `mainWindow(ax)` 时又拿到 `nil` 报错。
- **修改建议**：`ensure-window` 恢复后**不要**重新 `hide`（保持非隐藏但在后台，仅通过 `prev.activate()` 把前台焦点还给原应用即可），或增加 `--restore-hidden` 开关仅在任务结束后调用。

#### P1-2：`autoRestart` 会被非 App 故障误触发，且无冷却/重置导致重启风暴
- **位置**：`lib/desktop.mjs:876-883`, `lib/events.mjs:140-147`
- **问题**：
  1. 任何进入 `catch` 的业务/用户错误（输入框有用户草稿、等待人工确认超时、追问会话被占用、目录未关联）都会累加 `streak`。例如用户输入框留着草稿，连续来 3 个任务后 `autoRestart` 会直接重启 App，反而把草稿弄丢（`autoRestart` 本身没做草稿备份）。
  2. 注释声称“只做一次，避免风暴”，但 `recordOutcome(false)` 返回 `st.streak >= 3`，触发 `autoRestart` 后既不重置 `streak` 也不检查 `watchdog.json` 的 `lastAt` 冷却期，导致第 3、4、5、6… 次失败**每次都触发重启**。
- **修改建议**：
  1. 白名单限定可触发自愈的错误类型（如窗口缺失、找不到输入框、AX 调用失败、发送失败），业务错误（草稿保护、人工确认、参数/目录错误、会话占用）不计入自愈 `streak`；
  2. 增加重启冷却（例如 `Date.now() - readWatchdog().lastAt < 5 * 60 * 1000` 时跳过），并在触发重启后重置 `streak` 或仅在 `streak === 3`（或每满 3 次且过冷却）时触发。

#### P1-3：事件日志记录的 `task` 字段与对外任务 ID 不一致，且超时路径漏埋点
- **位置**：`lib/desktop.mjs:685`, `lib/desktop.mjs:689`, `lib/desktop.mjs:700`, `lib/desktop.mjs:861-871`, `index.mjs:1369-1371`, `bin/desktop-task.mjs:27`
- **问题**：
  1. `ev` 传入的 `taskId` 是 `myTask`（即 `pin.ticket`，形如 `pin-12345-1`），而非任务对外 `id`（`gt-xxx`）。当调用 `gemini-desktop_log({ task: "gt-xxx" })` 时，`evs.filter((e) => e.task === task)` 永远匹配不到。
  2. 超时返回（861-871 行）既没有 `ev("timeout", ...)`，也没有 `recordOutcome(false, "timeout")`，导致连续超时不会触发告警/自愈；同时 `bin/desktop-task.mjs:27` 将其保存为 `state: "done"`，使 `diagnose()` 把超时误统计为成功。
- **修改建议**：统一用 `const id = forcedId || newTaskId()` 作为 `emitEvent` 的 `taskId`（`pin.ticket` 仅用于 `INFLIGHT` 内部键）；超时路径补齐 `mark("timeout")`、`ev("timeout", ...)` 与 `recordOutcome(false, "timeout")`。

#### P1-4：`waitWindow()` 在无锁状态下首次探测失败即触发 `ensure-window`，且可能破坏并发任务
- **位置**：`lib/desktop.mjs:213-229`, `lib/desktop.mjs:702`
- **问题**：
  1. 第 702 行在**未持 `UI_LOCK`** 的情况下调用 `await waitWindow(15000)` 且未检查返回值。
  2. `waitWindow` 注释提到“生成中窗口会短暂消失”，但第 222 行在第一次 `probe` 失败后零等待就立刻调 `ax("ensure-window", [], { timeout: 30000 })`。若此时另一任务正在生成或持锁操作，`ensure-window` 的 `open -g googlegemini://newchat` 或重启会直接破坏对方会话；且 `ensure-window` 的 30s 超时超过了外层 15s 预算。
- **修改建议**：移除第 702 行锁外 `waitWindow`（或在锁外仅做只读 `probe`）；`waitWindow` 内至少连续 3 次 `probe` 失败（约 1.5s）后再调 `ensure-window`，且在 `waitWindow` 中禁用杀进程重启（只允许菜单/激活恢复）。

#### P1-5：`ensure-window` 存在多个窗口恢复边界漏洞
- **位置**：`core/ax_helper.swift:404-440`
- **问题**：
  1. **最小化窗口未处理**：注释声称处理 `hidden/minimized`，但代码未读取或清除 `kAXMinimizedAttribute`。若窗口最小化且仍出现在 `AXWindows` 中，第 404 行直接返回 `already`，后续交互仍可能失败。
  2. **2.5 分支未校验 `onscreen` 且盲等 1.5s**：注释说“窗口还在（onscreen）但 AX 树异常”，代码未检查 `onscreen`，只要前两步超时就会直接 `quit`；且 `osascript quit` 后仅固定 `usleep(1500000)`，未确认旧进程已退出。
  3. **步骤 2 使用 `googlegemini://newchat` 会强行新建/切走会话**，如果当前正在等待复用槽位或用户有草稿会造成干扰。
- **修改建议**：在步骤 1 前增加 `unhide`（`app0.unhide()`）与取消最小化（`kAXMinimizedAttribute = false`）；步骤 2.5 增加 `--allow-restart` 显式开关、等待 `oldApp.isTerminated`（上限 8s）；步骤 2 优先用 `open -g -a /Applications/Gemini.app` 唤醒而非强开 `newchat`。

#### P1-6：`lib/events.mjs` 多进程写入竞争、非原子轮转与同步大文件阻塞
- **位置**：`lib/events.mjs:16-28`, `lib/events.mjs:136-159`
- **问题**：
  1. `emitEvent` 轮转（20-23 行）无锁且先全量读 4MB 再 `writeFileSync` 覆盖，多进程并发下会丢失并发追加的事件或产生半行损坏 JSON；若单条事件较大导致 2000 行仍超 4MB，会陷入每次写入都同步全量读写的退化循环。
  2. `recordOutcome` / `recordRestart` 对 `alerts.json` / `watchdog.json` 做无锁 Read-Modify-Write 且非原子覆盖，并发时丢计数，读取方在截断窗口读到空文件会触发 `catch` 把计数清零。
- **修改建议**：
  1. 日志轮转改用原子 `renameSync(EVENTS_FILE, EVENTS_FILE + ".1")`（保留 1 份历史文件即可），无需读入内存和切片重写；模块加载时确保 `STATE_DIR` 一次即可，减少每次 `mkdirSync` 系统调用。
  2. `writeJson` 改为写入同目录临时文件（`${p}.${process.pid}.${Date.now()}.tmp`）再 `renameSync` 原子替换；`recordOutcome` / `recordRestart` 增加轻量文件锁保护 RMW。

---

### P2（中危 / 健壮性与可观测性）

#### P2-1：`maybeProactiveRestart` 的环境变量 `NaN` 陷阱、草稿截断与 `sleepSync` 开销
- **位置**：`lib/desktop.mjs:892`, `lib/desktop.mjs:909`, `lib/desktop.mjs:913-919`, `lib/desktop.mjs:953`, `core/ax_helper.swift`（`case "composer"`）
- **问题**：
  1. 若 `GEMINI_DESKTOP_MAX_UPTIME_HOURS` 被设为非数字（如 `"20h"`），`APP_MAX_UPTIME_MS` 为 `NaN`，第 909 行 `uptime * 1000 < NaN` 恒为 `false`，导致每次任务都触发主动重启；若设为 `"0"`，`Number("0") || 20` 会静默变成 20。
  2. `ax("composer")` 的 `preview` 仅返回前 80 个字符（`String(v.prefix(80))`），`draft-backup-*.txt` 会把长草稿截断丢失；且写入前未 `mkdirSync(STATE_DIR, { recursive: true })`。
  3. `sleepSync`（953 行）每次调用都 `spawnSync` 起一个新 Node 进程，且 `maybeProactiveRestart` / `autoRestart` 均为同步函数，在同进程 MCP 模式下会阻塞事件循环数十秒。
- **修改建议**：用 `Number.isFinite(raw) && raw > 0 ? raw : 20` 解析配置；为 `composer` 增加 `--full` 输出完整草稿并确保 `STATE_DIR` 存在；将 `maybeProactiveRestart` 与 `autoRestart` 改为 `async` 函数，用 `await sleep(300)` 替代 `sleepSync`。

#### P2-2：`window-health` 的 `onscreen` 匹配过宽 & `mainWindow` 移除回退的兼容性风险
- **位置**：`core/ax_helper.swift:252-268`, `core/ax_helper.swift:380-385`
- **问题**：
  1. `window-health` 用 `(w[kCGWindowOwnerName] ?? "").contains("Gemini")` 统计 `onscreen`，可能误把其他含 `"Gemini"` 字样的进程或非普通层窗口（菜单栏/浮层）算入。
  2. `mainWindow` 移除了 `kAXMainWindowAttribute` / `kAXFocusedWindowAttribute` 回退，如果某版本 Gemini.app 出现 `AXWindows` 为空但 `AXMainWindow` 有效，会直接判无窗口。
- **修改建议**：`onscreen` 改为按 `(w[kCGWindowOwnerPID as String] as? Int32) == app0.processIdentifier` 且 `(w[kCGWindowLayer as String] as? Int ?? -1) == 0` 过滤；`mainWindow` 可保留 `kAXMainWindowAttribute` / `kAXFocusedWindowAttribute` 回退，但同样校验 `subrole == "AXStandardWindow"`。

#### P2-3：`diagnose()` / `log` 工具的性能与边界问题
- **位置**：`lib/events.mjs:31-71`, `lib/events.mjs:118-126`, `index.mjs:1369-1379`
- **问题**：
  1. `recentTasks()` 每次把 `tasks/` 下所有历史 `.json` 全量读入并解析后再排序截断，长期运行后 I/O 线性恶化。
  2. `index.mjs:1369-1372` 先截断最后 500 条事件再按 `task` 过滤，长任务或较早任务的事件会被漏掉；且传入 `limit: 0` 时 `slice(-0)` 会返回全部 500 条；时间戳只输出 `HH:MM:SS` 缺少日期。
  3. `ERROR_BUCKETS` 中 `等 Gemini 窗口出现超时` 会命中 `/超时/` 而非窗口异常；第 119 行仅凭 `streak >= 3` 就显示“已触发自动恢复”，未核对 `watchdog.json` 实际执行结果。
- **修改建议**：`recentTasks` 先按文件 `mtimeMs` 排序再只读前 `limit` 个；`log` 工具规范化 `lim = Math.max(1, Math.min(500, Number(args?.limit) || 50))` 且按 `task` 过滤时读取更大窗口；调整 `ERROR_BUCKETS` 匹配顺序（窗口超时归入窗口异常）。

#### P2-4：代码卫生与构建同步提醒
- **位置**：`lib/desktop.mjs:866-867`, `lib/desktop.mjs:927`
- **问题**：
  1. `lib/desktop.mjs:866-867` 出现重复属性 `from: "timeout"`；
  2. `lib/desktop.mjs:927` 的 `const before = windowHealth()` 结果未使用，白白增加一次 8s 超时的 AX 子进程调用；
  3. 修改 `core/ax_helper.swift` 后需同步重新编译并提交 `bin/ax-helper`（`swiftc -O core/ax_helper.swift -o bin/ax-helper`）。

---

## 三、推荐修复顺序

1. **立即修复（P0）**：
   - 将 `lib/desktop.mjs` 的 `t0 / phases / mark / ev` 移出 `try` 块（P0-1）；
   - 修复 `lib/desktop.mjs:938` 写反的 `!geminiRunning()`、`autoRestart` 的 `forceRestart` 区分与 `wh.mainWindowFound` 校验（P0-3、P0-5）；
   - 修复 `core/ax_helper.swift` 顶层 `geminiApp()` 强退出及 `ensure-window` 重启后重建 `app0/ax0`（P0-2、P0-6）；
   - 给 `maybeProactiveRestart` / `autoRestart` 加上跨进程活跃任务检查与锁保护（P0-4）。
2. **随后修复（P1）**：
   - 去掉 `ensure-window` 恢复后重新 `hide` 的逻辑并补全最小化/退出等待边界（P1-1、P1-5）；
   - 修正 `autoRestart` 错误白名单与冷却期，避免误重启与风暴（P1-2）；
   - 统一事件 `task` 字段为 `id` 并补齐超时埋点（P1-3）；
   - 调整 `waitWindow` 锁外行为与轮转/JSON 原子写（P1-4、P1-6）。
3. **收尾优化（P2）**：
   - 改为 `async` 重启流程、补齐完整草稿备份与 `NaN` 校验（P2-1）；
   - 优化 `window-health` PID 过滤、`diagnose/log` 边界与清理冗余代码（P2-2、P2-3、P2-4），最后重编 `bin/ax-helper`。
