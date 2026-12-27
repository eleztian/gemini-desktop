# `gemini-desktop` 最近 5 个提交（`HEAD~5..HEAD`）Code Review 报告

审查范围：`git diff HEAD~5..HEAD`（提交 `a94d1c1`、`5e3dc89`、`3011833`、`5c40adc`、`77f2b38`），重点审查 `core/ax_helper.swift`、`lib/events.mjs`、`lib/desktop.mjs`、`index.mjs` 及其与 `bin/desktop-task.mjs` 多进程异步架构的交互。

---

## 一、五个重点关注项的直接结论

1. **并发 / 锁 / 异常路径**：存在阻断级缺陷。
   - `runDesktopTask` 的 `catch` 块引用了 `try` 块内部声明的 `const mark / ev / phases`，**每次抛错都会触发 `ReferenceError: mark is not defined`**，导致错误事件、窗口快照、连续失败计数、自动重启全部无法执行，且吞掉真实错误。
   - 异步任务由 `startDesktopTaskAsync` 为每个任务 `spawn` 独立 detached 进程（`bin/desktop-task.mjs`），但 `maybeProactiveRestart` 只检查进程内 `INFLIGHT.size > 0`、`autoRestart` / 锁外 `waitWindow` / 确认卡片点击均不持 `UI_LOCK`，多进程并发下会互相杀 App 或串点别的会话的确认弹窗。
   - `events.jsonl` 轮转、`alerts.json` 与 `watchdog.json` 的读改写均无锁、非原子，多进程并发下会丢日志、丢计数或读到半截 JSON 导致状态归零。
2. **`ensure-window` 的边界**：存在多处必然失败或自相矛盾的逻辑。
   - 2.5 重启分支在 `quit + open` 后仍用**旧 PID 的 `ax0` / `app0`** 轮询 `mainWindow(ax0)`，必然空转 10 秒返回 `ok: false`。
   - 顶层无条件调用 `geminiApp()` 会在 App 未运行时直接 `exit(2)`，导致 `ensure-window` 无法拉起已退出的 App。
   - 恢复后第 3 步立刻把 `wasHidden` 的 App 重新 `hide`，导致窗口瞬间又退回 `AXWindows` 仅返回 `AXApplication` 自引用的不可用状态。
   - 未处理最小化窗口（`AXMinimized`），2.5 分支未校验 `onscreen` 就杀 App，且 `quit` 后只固定睡 1.5s。
3. **`autoRestart` 会不会误重启**：**会，而且双向出错**。
   - **该重启时没重启**：`maybeProactiveRestart` 调 `autoRestart`，`autoRestart` 先调 `ensure-window`，窗口正常时直接返回 `how: "already"` 并跳过重启，却记“重启成功”；由于 uptime 未清零，此后每次任务都会重复触发。
   - **不该重启时乱重启**：草稿保护、人工确认超时、会话占用等业务/用户错误都会累入连续失败，达到 3 次后无冷却、不重置 `streak`，第 3、4、5… 次每次都会触发重启形成风暴；且 `GEMINI_DESKTOP_MAX_UPTIME_HOURS` 配成非数字（`NaN`）时每次任务必触发主动重启。
4. **事件日志写入是否影响主流程**：
   - **不会抛异常打断主流程**：`emitEvent` 外层有完整的 `try { ... } catch {}`（包含 `JSON.stringify`）。
   - **但会同步阻塞主流程**：全部为同步 I/O，尤其是超过 4MB 触发轮转时会同步全量读 4MB + `split("\n")` + 直接覆写原文件；若单条事件较大导致保留 2000 行后仍接近 4MB，会频繁阻塞 MCP 主进程事件循环。
5. **确认卡片判定逻辑（`decideConfirmation` 与确认轮询）**：存在权限绕过与误操作风险。
   - `underCwd` 排在 `approve === "deny"` 之前，且三元表达式恒为 `"allow"`，**会无视调用方显式传的 `approve: "deny"` 强行放行**，同时把 `approve: "always"` 降级为 `"allow"`。
   - `base.length > 2 && text.includes(base)` 配合 `ax("pending")` 抓取全窗口最后 6 条 `AXStaticText`（含聊天正文/brief/侧栏），极易把无关确认卡片误判为“在工作目录内”而自动点允许。
   - `SENSITIVE` 中 `/^\/$/`、`/^~\/?$/`、`/Users\/[^/]+\/?$/` 带 `^`/`$` 锚点，在 `" · "` 拼接的长文本中几乎永远失效。
   - 轮询在卡片消失后未清零 `pendingSince`，二次弹窗会立刻误判超时；且无锁操作 UI 可能点掉并发任务的确认卡片。

---

## 二、按严重程度的问题清单

### P0（阻断 / 必然失效）

#### P0-1：`runDesktopTask` 的 `catch` 块必然抛出 `ReferenceError`，错误埋点与自愈全部失效
- **位置**：`lib/desktop.mjs:687-700`, `lib/desktop.mjs:872-884`
- **问题**：`const phases = {}`、`const mark = ...`、`const ev = ...` 均声明在 `try {`（687 行）块内。在 ES Module 严格模式下，`const` 仅在 `try` 块内可见，进入 `} catch (err) {`（872 行）后第 873 行 `mark("error")` 必然抛出 `ReferenceError: mark is not defined`。
  - 后果：`ev("error", ...)`、`windowHealth()`、`recordOutcome(false)`、`autoRestart()` 全部成为死代码；并且真实错误信息（包括 `77f2b38` 刚放出来不被吞掉的 `"Gemini 等你确认"` 异常）全被 `ReferenceError` 覆盖。
- **修改建议**：将 `t0`、`phases`、`mark`、`ev` 的声明整体移至 `try` 块之前（与 `myTask`、`slotId` 同级）。

#### P0-2：`ensure-window` 重启分支仍轮询旧进程 `ax0`，必然误判失败并触发二次重启
- **位置**：`core/ax_helper.swift:402-403`, `core/ax_helper.swift:431-445`
- **问题**：第 402-403 行绑定了旧进程的 `app0` / `ax0`。第 431-435 行 `osascript quit` + `open -g -j` 重启后，新 Gemini.app 拥有全新 PID，但第 437-438 行仍用已死亡的 `ax0` 轮询 `mainWindow(ax0)`。结果必然空转 50 次（10 秒）返回 `{"ok": false, "how": ""}`，步骤 3（443-444 行）也无法还原状态，随后 `autoRestart()`（`lib/desktop.mjs:934-944`）又会再执行一次重启。
- **修改建议**：将 `app0`、`ax0` 改为 `var`；在 `open -g -j` 后的轮询中重新查找运行中的 Gemini `NSRunningApplication`（不调用会 `exit(2)` 的 `geminiApp()`），拿到新 PID 后重建 `ax0 = AXUIElementCreateApplication(newApp.processIdentifier)` 再检查 `mainWindow(ax0)`。

#### P0-3：`autoRestart()` 等待 App 退出的 `while` 条件写反
- **位置**：`lib/desktop.mjs:936-938`
- **问题**：`while (Date.now() < t && !geminiRunning()) sleepSync(300)` 将条件写反。当进程尚未退干净（`geminiRunning() === true`）时一次都不等，立刻执行 `open -g -j` 打在正在退出的旧进程上；当进程已退出时反而白等满 8 秒。
- **修改建议**：改为 `while (Date.now() < t && geminiRunning()) sleepSync(300)`。

#### P0-4：多进程异步架构下 `maybeProactiveRestart` / `autoRestart` 无跨进程活跃检查且无锁，会误杀并发任务
- **位置**：`lib/desktop.mjs:669`, `lib/desktop.mjs:878-883`, `lib/desktop.mjs:895-948`（结合 `bin/desktop-task.mjs`）
- **问题**：
  1. `startDesktopTaskAsync` 为每个异步任务 `spawn` 独立子进程，各子进程的 `INFLIGHT` Map 互相隔离。`maybeProactiveRestart`（898 行）只检查 `INFLIGHT.size > 0`，并未检查 `model-pin.json`（注释提了但代码没写）或 `runningSlots()`（`locks/*.lock`），新异步任务会在其他任务生成中途直接重启 App。
  2. `maybeProactiveRestart` 和 `autoRestart` 均未持 `UI_LOCK` 或专用 `__restart__` 锁，多个任务同时触发时会出现并发 `quit`/`open` 打架或中断正在持锁发消息的任务。
- **修改建议**：新增跨进程活跃判定 `hasActiveTasks()`（合并检查 `INFLIGHT.size > 0`、剔除死 PID 锁后的 `runningSlots().length > 0` 以及 `readPin().count > 0`）；重启前非阻塞获取 `__restart__` 与 `UI_LOCK`，持锁后复查空闲状态再执行。

#### P0-5：`maybeProactiveRestart` 调 `autoRestart` 永不真重启，且 `ok` 判定为假阳性
- **位置**：`lib/desktop.mjs:921`, `lib/desktop.mjs:926-947`
- **问题**：
  1. `maybeProactiveRestart` 调用 `autoRestart("uptime ...")`，而 `autoRestart` 第 931 行优先调 `ensure-window`。健康窗口直接返回 `{"ok": true, "how": "already"}`，跳过后面的重启逻辑却记一笔“重启成功”。由于 App 未重启，uptime 持续超阈值，此后**每次任务都重复触发**，刷爆 `watchdog.json` 与草稿备份。
  2. 第 945 行 `const ok = how !== "" && !!windowHealth()`：只要进程在，`windowHealth()` 就返回对象（哪怕 `mainWindowFound: false`），`!!obj` 恒为 `true`。
- **修改建议**：给 `autoRestart(reason, { forceRestart = false })` 加开关，`maybeProactiveRestart` 传 `forceRestart: true` 直接走 `quit + open`；第 945 行改为 `const wh = windowHealth(); const ok = how !== "" && !!(wh && wh.mainWindowFound)`，并在 `open` 后轮询等待 `mainWindowFound === true`。

#### P0-6：`ax_helper.swift` 顶层无条件 `geminiApp()` 导致 App 未运行时 `ensure-window` / `window-health` / `version` 全部崩溃
- **位置**：`core/ax_helper.swift:245`, `core/ax_helper.swift:343-344`, `core/ax_helper.swift:367`, `core/ax_helper.swift:402`
- **问题**：第 343 行在 `switch cmd` 前无条件执行 `geminiApp()`，App 未运行时直接 `exit(2)`。导致 `ensure-window` 无法拉起已退出的 App、`window-health` 无法返回 `running: false`、甚至 `version`（`helperReady()`）在 App 未启动时也会直接让 `runDesktopTask` 在第 666 行中止。
- **修改建议**：拆为 `findGeminiApp() -> NSRunningApplication?` 与 `requireGeminiApp()`，移除顶层无条件调用：`version`/`frontmost`/`authorize` 不依赖 App；`window-health` 未运行时返回 `{"running": false, "mainWindowFound": false}`；`ensure-window` 未运行时直接 `open -g -j -a /Applications/Gemini.app` 并等待窗口就绪。

---

### P1（高危 / 安全与核心逻辑缺陷）

#### P1-1：`decideConfirmation` 覆盖 `approve: "deny"` 且降级 `approve: "always"`
- **位置**：`lib/desktop.mjs:636-643`
- **问题**：`if (underCwd)` 位于 `if (approve === "deny")` 之前，且返回 `action: approve === "allow" ? "allow" : "allow"`（恒为 `"allow"`）。调用方显式指定 `approve: "deny"` 时，只要命中 `underCwd` 仍会被**强行自动放行**；指定 `approve: "always"` 时则被降级为单次 `"allow"`。
- **修改建议**：将 `if (approve === "deny") return { action: "deny", why: "调用方要求拒绝" }` 提前到 `underCwd` 之前；`underCwd` 分支改为 `action: approve === "always" ? "always" : "allow"`。

#### P1-2：`decideConfirmation` 的 `basename` 子串匹配 + 全窗口文本抓取存在安全误放行，且 `SENSITIVE` 锚点失效
- **位置**：`lib/desktop.mjs:617-622`, `lib/desktop.mjs:633-639`, `core/ax_helper.swift:568-589`
- **问题**：
  1. `ax("pending")`（`core/ax_helper.swift:582-586`）抓取的是**全窗口**最后 6 条 `AXStaticText` 用 `" · "` 拼起来，而非仅限确认卡片容器。当前任务 brief/聊天正文/侧栏经常包含目录名，导致 `base.length > 2 && text.includes(base)`（如 `src`、`app`、`test`、`gemini-desktop`）在无关的权限弹窗（如访问其他目录或执行命令）上误判为 `underCwd` 并自动放行。
  2. `SENSITIVE` 中 `/^\/$/`、`/^~\/?$/`、`/Users\/[^/]+\/?$/` 使用了行首/行尾锚点 `^`/`$`，在 `" · "` 拼接的整句中几乎不可能命中，根目录/家目录拦截形同虚设；且缺少 `.npmrc`、`.netrc`、`.kube`、`id_ed25519`、`/System` 等常见敏感目标。
- **修改建议**：
  1. `SENSITIVE` 去掉 `^`/`$`，改为边界正则（如 `/(?:^|[\s"'`·])~\/?(?=$|[\s"'`·])/`、`/\/Users\/[^/\s"'`·]+\/?(?=$|[\s"'`·])/`）；
  2. `basename` 匹配必须加词/路径边界（而非裸 `includes`），并且 `ax_helper.swift` 的 `pending` 应尽量从包含确认按钮的父容器（`kAXParentAttribute` 向上回溯 2-3 层）提取 `AXStaticText`，避免混入聊天正文与侧栏。

#### P1-3：确认卡片轮询存在无锁跨会话串点、`pendingSince` 未重置与普通按钮误命中
- **位置**：`lib/desktop.mjs:647-658`, `lib/desktop.mjs:817-841`, `core/ax_helper.swift:570`
- **问题**：
  1. 确认轮询和 `answerPending()` 不持有 `UI_LOCK` 也不校验当前选中会话是否是本任务 `slotId`，并发场景下会用任务 A 的 `cwd`/`approve` 去点任务 B（或用户前台会话）的确认卡片；且 `answerPending()` 内部又多余调了一次 `ax("pending")`。
  2. 第 821 行 `if (info.pending)` 缺少 `else { pendingSince = 0 }`：首个需人工确认弹窗被用户点掉后，30 秒后若再弹第二个弹窗，`Date.now() - pendingSince > 30000` 会**立刻抛超时**。
  3. `core/ax_helper.swift:570` 的 `WANT` 包含 `"继续"`/`"取消"`/`"continue"`/`"cancel"`，全窗口匹配容易命中非权限弹窗的普通按钮。
- **修改建议**：补上 `else { pendingSince = 0 }`；点击动作放进短时 `withUiLock` 并确认当前选中槽位匹配；`pending` 优先要求同时出现成对确认按钮（如 允许/拒绝 或 始终允许/拒绝）或限定在对话框/卡片容器内。

#### P1-4：`ensure-window` 恢复后立刻把 `wasHidden` 应用重新隐藏，导致窗口瞬间再次失效
- **位置**：`core/ax_helper.swift:251`, `core/ax_helper.swift:256`, `core/ax_helper.swift:442-445`
- **问题**：第 251 行注释已指出隐藏后 `AXWindows` 只返回 `AXApplication` 自引用，但 `ensure-window` 恢复出窗口后，第 443-444 行又立刻 `kAXHiddenAttribute = true` 把 App 藏回去。`waitWindow()` 刚返回 `true`，紧接着的 `select`/`set-text` 再查 `mainWindow(ax)` 立刻再次报 `没有窗口`。
- **修改建议**：`ensure-window` 恢复后保持 App 非隐藏（仅在后台，用 `prev.activate()` 把前台焦点还给原应用即可），不要在任务执行前重新 `hide`。

#### P1-5：`autoRestart` 对业务/用户错误误触发重启，且无冷却/重置导致重启风暴
- **位置**：`lib/desktop.mjs:876-883`, `lib/events.mjs:140-147`
- **问题**：
  1. 草稿保护、等待人工确认超时、会话被占用、目录未关联等错误都会累加 `streak`。例如用户输入框有草稿时连续 3 次任务报错，会触发 `autoRestart` 把用户草稿重启丢掉（`autoRestart` 未做草稿备份）。
  2. 注释写“只做一次，避免风暴”，但触发后既不重置 `streak` 也不检查 `watchdog.json` 的 `lastAt` 冷却期，第 3、4、5… 次失败每次都会重启。
- **修改建议**：仅对系统/AX 故障（窗口缺失、找不到输入框、AX/发送失败）计入自愈 `streak`；`autoRestart` 增加冷却检查（如 5 分钟内不重复重启）并在触发后重置 `streak`。

#### P1-6：事件日志 `task` 字段与任务 `id` 不一致，且超时路径漏埋点/漏计失败
- **位置**：`lib/desktop.mjs:685`, `lib/desktop.mjs:689`, `lib/desktop.mjs:700`, `lib/desktop.mjs:861-871`, `index.mjs:1369-1371`, `bin/desktop-task.mjs:27`
- **问题**：
  1. `ev` 使用 `myTask`（`pin.ticket`，如 `pin-12345-1`）而非对外任务 `id`（`gt-xxx`），导致 `gemini-desktop_log({ task: "gt-xxx" })` 永远查不到记录。
  2. 超时返回（861-871 行）既未调用 `ev("timeout")`，也未调用 `recordOutcome(false)`；`bin/desktop-task.mjs:27` 还会将其写成 `state: "done"`，导致 `diagnose()` 把超时算进成功率。
- **修改建议**：`emitEvent` 统一使用 `id`；超时路径补齐 `mark("timeout")`、`ev("timeout", ...)` 与 `recordOutcome(false, "timeout")`。

#### P1-7：`waitWindow()` 锁外零延迟调 `ensure-window`，且 `ensure-window` 边界缺失
- **位置**：`lib/desktop.mjs:213-229`, `lib/desktop.mjs:702`, `core/ax_helper.swift:404-440`
- **问题**：
  1. `lib/desktop.mjs:702` 在无锁状态下调 `waitWindow(15000)` 并忽略返回值；`waitWindow` 首次 `probe` 失败即调 `ensure-window`（超时 30s > 15s），未给“生成中窗口短暂消失”留重试缓冲，且可能触发 `googlegemini://newchat` 或重启破坏并发任务。
  2. `ensure-window` 未处理最小化窗口（`kAXMinimizedAttribute`），2.5 分支未校验 `onscreen` 就杀 App，且 `osascript quit` 后仅固定 `usleep(1500000)` 而非轮询 `isTerminated`。
- **修改建议**：移除锁外 `waitWindow`（或改为只读探测）；`waitWindow` 连续 3 次 `probe` 失败后再调用不带杀进程权限的 `ensure-window`；`ensure-window` 增加 `unhide`、取消 `AXMinimized`、显式 `--allow-restart` 开关以及 `isTerminated` 退出等待。

#### P1-8：`lib/events.mjs` 轮转与状态文件写入存在多进程竞态、非原子覆盖与大文件阻塞
- **位置**：`lib/events.mjs:16-28`, `lib/events.mjs:136-159`
- **问题**：
  1. `emitEvent` 超过 4MB 时无锁全量读入 + `writeFileSync` 覆盖原文件，多进程并发时会丢事件或写坏 JSON 行；若单条较大导致保留 2000 行仍超 4MB，会每次都触发 4MB 同步全量读写阻塞主流程。
  2. `recordOutcome` / `recordRestart` 对 `alerts.json` / `watchdog.json` 做无锁读-改-写且非原子覆盖，并发时丢计数，读取方在截断瞬间读到空文件会触发 `catch` 将历史计数清零。
- **修改建议**：日志轮转改用原子 `renameSync(EVENTS_FILE, EVENTS_FILE + ".1")`（不做内存切片重写）；`writeJson` 改为“写同目录临时文件 + `renameSync`”原子替换，并对 `recordOutcome` / `recordRestart` 加文件锁保护 RMW。

---

### P2（中危 / 健壮性与工程卫生）

#### P2-1：`maybeProactiveRestart` 的 `NaN` 陷阱、草稿截断与 `sleepSync` 开销
- **位置**：`lib/desktop.mjs:892`, `lib/desktop.mjs:909`, `lib/desktop.mjs:913-919`, `lib/desktop.mjs:953`, `core/ax_helper.swift`（`case "composer"`）
- **问题**：
  1. `GEMINI_DESKTOP_MAX_UPTIME_HOURS` 为非法非数字时 `APP_MAX_UPTIME_MS` 为 `NaN`，第 909 行 `uptime * 1000 < NaN` 为 `false`，导致每次任务都触发主动重启；为 `"0"` 时 `|| 20` 静默回退到 20。
  2. `ax("composer")` 的 `preview` 仅取前 80 字，长草稿备份会被截断丢弃，且写入前未 `mkdirSync(STATE_DIR, { recursive: true })`。
  3. `sleepSync`（953 行）每次睡眠 fork 一个新的 Node.js 进程，且 `maybeProactiveRestart`/`autoRestart` 全程同步阻塞事件循环。
- **修改建议**：严格校验正有限数；给 `composer` 增加 `--full` 输出完整草稿并先建目录；将 `maybeProactiveRestart` / `autoRestart` 改为 `async` 并用 `await sleep(300)`。

#### P2-2：`window-health` 的 `onscreen` 匹配过宽 & `mainWindow` 移除回退的兼容性风险
- **位置**：`core/ax_helper.swift:252-268`, `core/ax_helper.swift:380-385`
- **问题**：`onscreen` 按 `kCGWindowOwnerName.contains("Gemini")` 过滤且未检查 `kCGWindowLayer == 0`，易误计数其他含 Gemini 字样的进程或非普通层窗口；`mainWindow` 移除 `kAXMainWindowAttribute` / `kAXFocusedWindowAttribute` 回退，可能在部分版本 `AXWindows` 为空时误判无窗口。
- **修改建议**：`onscreen` 改按 `kCGWindowOwnerPID == app0.processIdentifier` 且 `kCGWindowLayer == 0` 过滤；`mainWindow` 保留 `AXMainWindow` / `AXFocusedWindow` 二级回退但同样校验 `subrole == "AXStandardWindow"`。

#### P2-3：`diagnose()` / `log` 工具性能与边界细节
- **位置**：`lib/events.mjs:31-71`, `lib/events.mjs:118-126`, `index.mjs:1369-1379`
- **问题**：`recentTasks()` 全量读取 `tasks/` 下所有历史文件再排序；`log` 工具先截断 500 条再按 `task` 过滤，且 `limit: 0` 时 `slice(-0)` 返回全部 500 条、时间戳缺日期；`ERROR_BUCKETS` 把“等 Gemini 窗口出现超时”归到“任务超时”而非窗口异常；第 119 行仅看 `streak >= 3` 就声称“已触发自动恢复”。
- **修改建议**：`recentTasks` 先按 `mtimeMs` 排序再读前 `limit` 个；`log` 规范化 `lim = Math.max(1, Number(args?.limit) || 50)`；修正 `ERROR_BUCKETS` 匹配顺序与告警文案。

#### P2-4：代码与仓库卫生
- **位置**：`lib/desktop.mjs:866-867`, `lib/desktop.mjs:927`, `.gitignore`, 提交 `77f2b38`
- **问题**：
  1. `lib/desktop.mjs:866-867` 重复写了两次 `from: "timeout"`；
  2. `lib/desktop.mjs:927` 未使用的 `const before = windowHealth()` 浪费一次 8s 超时的 AX 调用；
  3. 提交 `77f2b38` 将 6 个 `.gemini-task/` 运行产物文件提交进了 Git（`.gitignore` 缺少 `.gemini-task/`）；
  4. 修改 `core/ax_helper.swift` 后需记得重新编译 `bin/ax-helper`。
- **修改建议**：清理重复键与未使用变量；在 `.gitignore` 加入 `.gemini-task/` 并 `git rm -r --cached .gemini-task/`。

---

## 三、建议修复顺序

1. **优先止血（P0）**：把 `t0/phases/mark/ev` 移出 `try`（P0-1）→ 修 `autoRestart` 的 `!geminiRunning()`、`forceRestart` 与 `wh.mainWindowFound`（P0-3、P0-5）→ 修 `ax_helper.swift` 顶层 `geminiApp()` 与重启后重建 `app0/ax0`（P0-2、P0-6）→ 给重启路径加跨进程活跃校验与锁（P0-4）。
2. **修复安全与核心路径（P1）**：修 `decideConfirmation` 优先级、`SENSITIVE` 锚点与 `pending` 卡片容器收敛（P1-1、P1-2、P1-3）→ 修 `ensure-window` 重新隐藏与最小化/退出等待边界（P1-4、P1-7）→ 修 `autoRestart` 错误白名单与冷却（P1-5）→ 统一事件 `task=id` 与超时埋点（P1-6）→ 改为原子轮转与原子 JSON 写入（P1-8）。
3. **收尾优化（P2）**：异步化重启流程、完整草稿备份、`NaN` 防护、PID 级 `onscreen` 过滤、`diagnose/log` 优化、清理 `.gemini-task/` 追踪并重新编译 `bin/ax-helper`。
