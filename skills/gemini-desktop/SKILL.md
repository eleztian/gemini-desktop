---
name: gemini-desktop
description: 当用户说「使用 gemini …」「让 gemini review / 审查 / 调研 / 写代码 / 写测试 / 重构 / 排查 / 生图」「用 Gemini 做 xx」，或要把一件独立的活（实现功能、写测试、代码审查、仓内调研、排查问题）派给 Gemini 子代理时使用。默认走本机 Gemini 桌面版（Task 模式），需要时可切到 Antigravity；支持异步取结果和在同一会话追问。
---

# 用 Gemini 当子代理（gemini-desktop MCP）

把一件独立的活交给 Gemini 去做，拿回结果或在同一会话里追问。工具带 `gemini-desktop_` 前缀，主工具是 `run`，配套 `result`、`slots`、`status`、`models`、`open`。

## 硬规则：只用 MCP 工具，不许回退到命令行

- **只通过 `gemini-desktop_run` / `result` 等 MCP 工具调用 Gemini。** 不要在 shell 里执行 `gemini`、`agy`、`antigravity` 等命令行，也不要因为「Gemini CLI 已停用」就改跑 `agy` CLI。命令行没有登录、会弹授权页，也绕过了我们的额度处理和结果读取。
- 工具不可用（MCP 没连上、工具列表里没有 `gemini-desktop_*`）时，**直接告诉用户原因并停下**，不要自己换命令行或别的 skill（比如 `gemini-app`）去顶替。
- 工具内部只会在 `antigravity` 额度用尽时自动改走 `desktop`。除此之外不要自行「换一种方式再试」；要换模式就显式传 `mode`。

## 适用与限制

- **适用**：任务能在一个项目目录内独立完成（读写文件、跑本地命令）；review、调研、写测试、重构、排查、需要桌面端能力的生图/搜网。
- **不适用**：
  - 需要联网安装依赖、`git push`，或用到本机钥匙串/登录态的命令（`gh`、`ssh` 等）。这类事自己做。
  - 目标目录是家目录、根目录或系统目录：不要把它们当 `cwd`。
  - 依赖当前对话上下文的活：Gemini 看不到你和用户的对话，必须把背景写进 prompt。
- `desktop` 额外要求：`cwd` 必须在 Gemini 已关联的文件夹下（Gemini 设置里的「关联的文件夹」）。不在时让用户去添加父目录。
- 绑定会自动完成：新建/复用槽位都会确保绑到 cwd 所属的关联文件夹（槽位→文件夹结果会缓存，复用时不弹菜单、不抢焦点）。若报「没绑上」，看返回的 available 列表让用户添加父目录。

## 模式

| mode | 说明 |
|---|---|
| `desktop`（**默认**） | 驱动 Gemini 桌面端任务模式，独立额度，能生图/配乐/搜网；模型只支持 Neon（默认）和 Carbon |
| `antigravity` | Antigravity agent：本地 API，读写文件、跑命令，`cwd` 就是工作目录 |

- **默认走 desktop，不用指定 mode。** 只有明确需要 Antigravity 时才传 `mode:"antigravity"`（例如桌面端不可用、或要选 Antigravity 的模型）。
- 显式传 `antigravity` 时，如果 Antigravity 额度用尽，工具会**自动改走 desktop**，返回开头会有「Antigravity 额度已用尽，自动改走 Gemini 桌面端」。回退时 `model` 含 carbon 用 Carbon，否则 Neon。
- 没有 web 模式，传 `mode:"web"` 会报错。

## 怎么写 prompt（任务书）

Gemini 是全新的会话，prompt 要自己把话说全，包含：

1. **目标与背景**：要改什么、解决什么问题、相关文件/模块在哪。
2. **范围与约束**：允许改哪些文件或目录，禁止做什么（review 类要写明「只读，不要修改任何文件」）。
3. **验收标准**：要它跑哪些测试或检查，并把实测结果写进回答。
4. **交付格式**：要它列出改动的文件、结论和未解决的问题。

不用写结果文件约定，工具会自动处理，直接读 `run` / `result` 的返回正文即可。

## 怎么派活、取结果、追问

1. **派一件新活**（默认 desktop）：
   `run {cwd:<项目绝对路径>, prompt:<任务书>, model?, timeout?}`
   例如「使用 gemini review」：
   `run {cwd:<仓库>, prompt:"review 当前未提交改动（git diff）。只读，不要修改文件。按严重程度列出问题，给出文件:行号和修改建议。"}`
   要 Antigravity 时：`run {mode:"antigravity", cwd, prompt}`。

2. **长任务用异步**：预计超过几分钟就加 `async:true`。立刻返回任务 id（desktop 是 `gt-…`，antigravity 是 cascade id）。再用 `result {cascadeId:<id>, wait:120}` 取结果，没完成就继续调，直到完成。
   - **返回「还在跑」时不要重派同一件事。** 重复派会开出多个会话、浪费额度并互相改文件。
   - 同步模式默认最多等 600 秒，客户端可能先超时，拿不准就用异步。

3. **连续的同类任务优先追问（followup），不要新开会话。** 新会话要重新读代码、重复前情，浪费上下文和额度。
   - 判断：同一个仓库/同一件事的后续要求（再 review 一次、改完再看、接着修测试、补充说明）→ 追问；换了仓库或完全无关的新任务 → 新会话。
   - desktop：`run {cwd, followup:<槽位 id c_…>, prompt}`（默认就是 desktop，不用写 mode）。槽位 id 在上次返回的 `slot c_…` 里；忘了就 `slots {action:"list"}` 看已有槽位。
   - antigravity：`run {mode:"antigravity", cwd, followup:<上次返回的 cascade id（UUID）>, prompt}`。cascade id 在上次返回的 `(cascade …)` 里；忘了就 `result`（不传 id）列最近任务。
   - **追问的 prompt 只写变化的部分，不要重复前情。** 但它看不到你这边改了什么，所以必须明确点名：
     - 哪些文件在上次之后改过（`git diff --stat` / `git status` 里的文件列表），要求它**重新读取这些文件再判断**，不要凭上次记忆下结论；
     - 本次关注点（例如「只复查上次指出的第 1、3 条是否已修复，并检查新增改动」）。
   - 示例（第二次 review）：
     `run {cwd, followup:<c_槽位 id>, prompt:"我已按你的意见修改。请重新读取这些文件的最新内容：a.go、b/handler.go、c_test.go（其余没变）。只读不改。复查上次第 1、3 条是否修好，并指出这次改动引入的新问题。"}`
   - 追问失败（会话已被删、报找不到）时退回新会话，把必要前情写进 prompt。

4. **验收**：Gemini 的结论只是参考。返回里的「改动的文件」「执行过的操作」要自己核对，涉及的文件和行号打开确认后再向用户汇报，不要原样转述。

## 参数速查

- `cwd`：绝对路径。
- `model`：desktop 只用 `Neon`（默认）/ `Carbon`；antigravity 用模型 id（默认 `gemini-3.5-flash-lite`，也可 `gemini-4-neon-high`、`gemini-4-carbon-high`，不确定先调 `models`）。
- `approve`（desktop）：默认 `auto`，敏感路径拒绝、cwd 内允许、其余交给人。不要随意改成 `always`。

## 常见问题处理

- **antigravity 的权限询问（MCP 工具、命令等）会被自动放行**（本会话范围），不会再卡住。因此 prompt 里不要让它调用与任务无关的外部工具，尤其是会写入外部系统的（记忆、工单、消息发送等）。
- **agent 向用户提问时不会停下等**：工具已自动在 prompt 前加入「不许向用户提问，疑问写进回答」的约定。若它仍然提问，工具会把问题和候选项交回给它，要求它**按第一性原理、结合实际场景、数据和现状自行查证后决定**（不替它选推荐项），并在返回里列出清单；读完核对它的依据，不合适就用 followup 纠正。MCP 工具的补充输入请求（elicitation）会被拒绝。
- 若仍返回「停在等确认」，说明是权限和提问以外的交互，告诉用户去窗口处理。

| 现象 | 处理 |
|---|---|
| desktop 报没有辅助功能权限 | 让用户在「系统设置 → 隐私与安全性 → 辅助功能」里给 Magpie 授权 |
| 目录没关联 / cwd 不在关联文件夹下 | 让用户在 Gemini 设置里添加父目录；可先用 `status` 看桌面端是否就绪 |
| 无空闲槽位 | `slots {action:"list"}` 看占用，稍后重试；失效的用 `slots {action:"prune"}` 清理 |
| 输入框有未发送的草稿 | 用户在 Gemini 里有没发出的文字，让用户先处理，不要重试覆盖 |
| Gemini 在等确认（返回里有「等你确认」） | 把卡片内容告诉用户，让用户决定；不要自动放行敏感路径 |
| 超时或只拿到回读文本 | 先看返回里已有的内容和「改动的文件」，再用 `followup`（desktop）或新 prompt 续做 |
| 额度用尽 | antigravity 会自动回退 desktop；desktop 失败时换 Neon/Carbon 或稍后再试 |

## 不要做的事

- 不要把密钥、token、凭据内容写进 prompt。
- 不要运行 `agy` / `gemini` 命令行代替 MCP 工具。
- 不要为同一个任务并发开多个 desktop 任务，桌面端只有一个窗口，会排队。
- 不要在 `async` 返回后重复派同一个任务。
- 不要对同一件事反复新开会话；先看能不能 followup。
