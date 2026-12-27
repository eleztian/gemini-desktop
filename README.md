# gemini-desktop

把 Gemini 桌面端（`Gemini.app`）接进 magpie 的插件，提供两块能力：

| 能力 | 说明 |
|---|---|
| **MCP 工具** | `run` / `result` / `open` / `slots` / `models` / `status`，让任意 agent 把任务派给 Gemini |
| **生图供应商** | provider `gemini-desktop`，只保留图像模型（`/v1/images/generations`） |

```
Agent ──MCP──▶ magpie 网关 ──▶ gemini-desktop 插件
                                 ├─ desktop  模式：AX 驱动 Gemini.app 任务模式（默认）
                                 ├─ antigravity 模式：本机 agy Connect API
                                 ├─ provider：图像模型（web-* / agy-*）
                                 └─ vendor/gemini-app：原生 OAuth + HTTP/2 传输
```

## 安装

```bash
magpie plugin add <本仓库路径>        # 或 github:eleztian/gemini-desktop
magpie plugin login gemini-desktop     # Google OAuth（浏览器授权）
magpie library mcp agents gemini-desktop agy,antigravity,claude,codex,gemini,kimi,opencode,pi
magpie library sync
```

> 每次 `magpie plugin rm` + `add` 之后，magpie 会把 library 里 `gemini-desktop` 的 MCP `agents` 列表重置成空，需要重新执行上面两条 `library` 命令。

## MCP 工具

### `gemini-desktop_run`

| 参数 | 说明 |
|---|---|
| `prompt` | 任务描述（必填） |
| `cwd` | 工作目录绝对路径 |
| `mode` | `desktop`（**默认**）/ `antigravity`。没有 `web` 模式 |
| `model` | desktop：`Neon`（默认）/ `Carbon`；antigravity：模型 id（默认 `gemini-3.5-flash-lite`，不确定先调 `models`） |
| `async` | `true` 立刻返回任务 id，之后用 `result` 取结果 |
| `timeout` | 同步模式最长等待秒数，默认 600 |
| `followup` | 续会话：desktop 传槽位 id（`c_…`）；antigravity 传 cascade id（UUID） |
| `approve` | desktop 的确认卡片策略：`auto`（默认）/ `allow` / `always` / `deny` / `none` |
| `reveal` | 任务完成后在 Gemini 桌面版打开该会话 |

**默认走 `desktop`**（Gemini.app 任务模式，独立额度，能生图/配乐/搜网）。
显式传 `mode:"antigravity"` 时走 Antigravity 本地 API；如果它的额度用尽，会自动回退到 desktop，返回开头带一行说明。

### 其它工具

| 工具 | 说明 |
|---|---|
| `gemini-desktop_result` | 取结果：`{cascadeId, wait}`。`gt-…` 是 desktop/web 任务 id，UUID 是 antigravity cascade id。不传 id 列出最近任务 |
| `gemini-desktop_slots` | 槽位管理：`{action: "list" \| "prepare" \| "prune", cwd, count}` |
| `gemini-desktop_models` | 列出 agy 可用模型 |
| `gemini-desktop_status` | agy 服务状态、权限预设、模型数、desktop 任务模式是否就绪 |
| `gemini-desktop_open` | 在 Gemini 桌面版打开 agy 会话 |
| `gemini-desktop_diagnose` | 诊断：最近任务成功率、失败原因分布、平均耗时，当前模型占位/锁/槽位状态 |
| `gemini-desktop_log` | 查事件日志（`{limit, task}`）：每条事件的阶段、耗时、错误 |

## desktop 模式（默认）

用 macOS 辅助功能（AXUIElement）驱动 `Gemini.app` 的任务模式：

```
1. 在 <cwd>/.gemini-task/<id>/ 写 brief.md（含"把结论写到 result.md"的约定）
2. 选/新建会话槽位 → 切任务模式 → 绑定 cwd 所属的关联文件夹
3. AX 写入输入框并发送（不 AXRaise、不抢焦点）
4. 轮询 result.md；期间自动处理权限询问、ask_question
5. 读到 result.md 返回（from: file）；超时尽力回读会话文本（from: reply）
```

**返回**：正文 + 「改动的文件」（cwd 前后 diff）+ `(desktop task gt-… · Neon · slot c_… · 18s · cwd …)`。

### 槽位（会话池）

- 按「配额范围」分：cwd 所属的关联文件夹，或 cwd 自己。
- 每 scope 默认保留 2 个槽位（`GEMINI_DESKTOP_SLOTS_PER_SCOPE`），全局默认 12（`GEMINI_DESKTOP_SLOTS_TOTAL`）。
- 槽位不够时**直接新建会话**（不等待、不报错）；全局满时按最近使用淘汰。
- 租约是文件锁（`~/.cache/gemini-desktop/locks/<slot>.lock`），带 PID 探活，死进程的锁会被回收。
- 侧栏是虚拟列表：找不到的槽位不立即删，连续 2 次找不到才剔除。

### 目录绑定

Gemini 任务模式只认**关联文件夹**（Gemini 设置 → 关联的文件夹）里的文件。

- `cwd` 必须位于某个已关联文件夹下，否则写不了 `result.md`。
- **家目录 / 根目录不绑定**（会触发全盘索引上传）。
- 绑定结果缓存在 `slot-binds.json`（槽位 → 文件夹），复用槽位时不弹菜单、不抢焦点。
- 关联文件夹列表缓存在 `folders.json`（TTL 24h）；刷新失败时保留旧缓存。
- 新建槽位首次绑定若需要，会打开一次「文件夹」菜单（前台不变，但菜单会短暂浮在屏幕上）。

### 模型占位

Gemini 的模型是全局状态：同一时刻只能有一个模型在跑。

- 进程内 `INFLIGHT` 记录谁在用哪个模型（进程退出即消失，不会泄漏）。
- 检查 + 登记 + 切模型在 `__modelpin__` 锁内原子完成。
- 同模型可并发；不同模型排队等前一个结束。
- 切模型前先读桌面端当前真实模型，不一致才切。

### 自动应答

- **权限询问**（MCP 工具、命令等）：自动放行（本会话范围）。设 `GEMINI_DESKTOP_AUTO_APPROVE=off` 可关。
- **ask_question**：把问题和候选项交回 agent，要求它按第一性原理、结合实际场景、数据与现状自行查证后决定，并在返回里列出清单（不替它选推荐项）。
- **MCP elicitation**：直接拒绝。
- **prompt 约定**：每次任务自动在 prompt 前加「无人值守，不许向用户提问，疑问写进回答」+ 决策方法。
- 仍停在等待（权限/提问以外的交互）20 秒后返回并提示去窗口处理。

### 异步与 SSE

```
run {async:true, ...}                  → 立刻返回 gt-xxxx
result {cascadeId:"gt-xxxx", wait:120} → 最多等 120s
GET http://127.0.0.1:8789/events?task=gt-xxxx   → SSE 推送状态
```

状态文件在 `~/.cache/gemini-desktop/tasks/<id>.json`。

### 追问（followup）

同一会话续做，省上下文：

```
run {cwd, followup:"c_槽位id", prompt:"只写新要求"}
```

**追问的 prompt 只写变化的部分**，但要明确点名上次之后改过的文件，要求重新读取再判断。

### 不打扰

- 发送用 AXPress 点「提交」，不用全局回车。
- 除 `bind` 首次打开文件夹菜单外，不激活 App、不弹窗。
- 返回带 `focusStolen` 字段，标出任务期间前台是否被抢。

## 生图供应商（provider `gemini-desktop`）

只暴露 4 个图像模型：

| 模型 | 说明 |
|---|---|
| `gemini-desktop/web-nano-banana` | Nano Banana（Gemini App） |
| `gemini-desktop/web-nano-banana-3` | Nano Banana 3（Gemini App） |
| `gemini-desktop/agy-gemini-3.1-flash-image` | 同上，agy 别名 |
| `gemini-desktop/agy-gemini-nano-banana-3` | 同上，agy 别名 |

```bash
curl -X POST http://127.0.0.1:3425/v1/images/generations \
  -H 'authorization: Bearer magpie' -H 'content-type: application/json' \
  -d '{"model":"gemini-desktop/web-nano-banana","prompt":"一杯咖啡"}'
```

- 底层是 Gemini App 的原生 Nano Banana（`vendor/gemini-app`，OAuth + HTTP/2 + protobuf，无第三方依赖）。
- `web-*` 走 Gemini App 传输；`agy-*` 转给同一个 Nano Banana。
- 聊天模型已下线（太慢、不支持 tools），代码保留：把 `index.mjs` 里的 `IMAGE_ONLY` 改成 `false` 可恢复。
- 其它 `web-*` / `agy-*` 模型不在列表里，但 `run` 的 `mode` 与模型参数仍可用。

## 可观测性

- **事件日志** `~/.cache/gemini-desktop/events.jsonl`：每个任务的关键阶段一条事件（start / bind / sent / done / error），带时间戳、耗时、模型、cwd、错误。
- **任务文件** `~/.cache/gemini-desktop/tasks/<id>.json`：结果 + `phases`（各阶段耗时 ms）。
- **`diagnose` 工具**：最近 N 个任务的成功率、失败原因分布（按错误归类）、平均耗时、当前模型占位/锁/槽位/最近失败。
- **`log` 工具**：最近 N 条事件，或按任务 id 过滤。

排查问题时先调 `diagnose`，看失败原因分布，再 `log` 看具体任务的阶段耗时。

### 失败快照 / 告警 / 自动恢复

- **失败时记录窗口健康快照**：`error` 事件里带 `win`（pid、hidden、active、axWindows、standardWindows、winRoles、onscreen、mainWindowFound/title）—— 直接看出是不是窗口/隐藏/AX 异常。
- **连续失败告警**：`alerts.json` 记录连续失败计数，≥3 次触发 `alerted`；成功清零。`diagnose` 会显示。
- **自动重启**（`watchdog.json` 记录次数）：
  - 连续失败 ≥3 次 → 自动调 `ensure-window` 恢复（菜单→open-url→重启），恢复后继续。
  - **主动预防重启**（GeminiDock 思路）：Gemini.app 连续运行超过 `GEMINI_DESKTOP_MAX_UPTIME_HOURS`（默认 20h）且没有别的任务在跑时重启一次；有草稿先备份到 `draft-backup-*.txt`。
  - 可用 `GEMINI_DESKTOP_PROACTIVE_RESTART=off` 关掉主动重启。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `GEMINI_DESKTOP_HELPER` | `bin/ax-helper` | helper 路径 |
| `GEMINI_DESKTOP_SLOTS_PER_SCOPE` | 2 | 每个 scope 保留的槽位数 |
| `GEMINI_DESKTOP_SLOTS_TOTAL` | 12 | 全局槽位上限 |
| `GEMINI_DESKTOP_SSE_PORT` | 8789 | SSE 端口 |
| `GEMINI_DESKTOP_AUTO_APPROVE` | `on` | 是否自动放行权限询问 |
| `GEMINI_DESKTOP_MAX_UPTIME_HOURS` | 20 | 主动预防重启的 uptime 阈值（小时） |
| `GEMINI_DESKTOP_PROACTIVE_RESTART` | `on` | 是否启用 uptime 主动重启 |
| `MAGPIE_AGY_DIR` | — | 覆盖 agy daemon 目录（测试用） |

状态目录：`~/.cache/gemini-desktop/`（`slots.json`、`slot-binds.json`、`folders.json`、`model-pin.json`、`locks/`、`tasks/`）。

## 一次性配置

1. **辅助功能权限**：macOS 按「发起进程的宿主 App」授权——插件跑在 magpie 里，给 **Magpie.app** 授权（系统设置 → 隐私与安全性 → 辅助功能）。子进程继承宿主的授权。
2. **Gemini 任务模式**：Gemini 设置里开启任务模式，并关联一个父目录（别关联整个 `~`）。
3. **Gemini App 登录**：`magpie plugin login gemini-desktop`。

## 编译 helper

```bash
swiftc -O core/ax_helper.swift -o bin/ax-helper
codesign --force -s - --identifier com.tian.gemini-desktop.ax-helper bin/ax-helper
./bin/ax-helper probe     # 没权限返回 AXError(-25211)
```

helper 子命令：`probe` `find` `set-text` `send` `busy` `composer` `click` `answer` `pending` `sidebar` `select` `new-chat` `folders` `bind` `bound` `mode` `model` `current-model` `menu` `menubar` `reply` `frontmost` `version` `authorize` 等。

## 目录结构

```
gemini-desktop/
├── index.mjs                插件入口：provider(图像) + MCP 工具
├── lib/
│   ├── desktop.mjs          desktop 模式驱动（槽位/绑定/模型占位/自动应答）
│   ├── web.mjs              web 模式（原生传输，供 run/生图复用）
│   └── sse.mjs              任务完成 SSE 通知
├── core/ax_helper.swift     原生 AX 驱动源码
├── bin/
│   ├── ax-helper            编译产物
│   └── desktop-task.mjs     异步任务 runner
├── vendor/gemini-app/       原生 Gemini App 传输（OAuth/HTTP2/protobuf，MIT）
├── skills/gemini-desktop/   给 agent 的 SKILL.md
├── package.json
└── README.md
```

## 已知限制

- **窗口恢复**（参考 Castor）：窗口被隐藏/最小化/异常时，`ensure-window` 会依次尝试菜单栏「打开应用」AXPress → `open -g googlegemini://newchat` → 重启 App（`open -g -j`），并还原原状态（hidden/前台），不抢焦点。
- **agy hub 可能没在运行**：`antigravity` 模式依赖它；desktop 模式不依赖。
- **`folders` 菜单在对话模式下没有「文件夹」按钮**：靠缓存兜底。
- **`reply` 回读不可靠**：新 UI 的回答文本不在 AXStaticText 里；可靠路径是 `result.md`（cwd 在关联文件夹下且绑定成功）。
- **异步任务是独立进程**：进程内 `INFLIGHT` 看不到它，和主进程任务并发时模型可能冲突。
- **`ax()` 用 `spawnSync`**：大任务并发时可能阻塞插件事件循环。
