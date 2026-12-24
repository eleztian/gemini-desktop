# gemini-desktop

Gemini 桌面端（Gemini.app）的 magpie 插件，两条能力线：

| 模式 | 干什么 | 底层 |
|---|---|---|
| **Antigravity**（provider `agy` + `run` 默认） | 把 Antigravity 引擎当模型/agent 用 | 本地 Connect API（`agy --hub`，端口见 daemon json） |
| **Gemini 任务模式**（`run` 传 `mode:"desktop"`） | 把任务外包给 Gemini 桌面端，独立额度 | macOS 辅助功能（AXUIElement）驱动 Gemini.app |

```
Agent ──MCP──▶ magpie ──▶ gemini-desktop 插件
                            ├─ lib/  (agy Connect API)
                            └─ core/ax_helper.swift → bin/ax-helper → Gemini.app 任务模式
```

## 工具

| 工具 | 说明 |
|---|---|
| `run` | `{prompt, cwd, model, mode, timeout, async, reveal}`；`mode:"antigravity"` 走 agy，`mode:"desktop"` 走桌面端任务模式 |
| `result` | 按 cascade id 取 agy 任务进度/结果，或列最近任务 |
| `open` | 在 Gemini 桌面版里打开某个 agy 会话（`googlegemini://conversation/<id>`） |
| `models` / `status` | 模型列表；`status` 里会显示任务模式是否就绪 |

## Gemini 任务模式怎么跑

```
1. 在 <cwd>/.gemini-task/<id>/ 写 brief.md（含"把结论写到 result.md"的指令）
2. ax-helper set-text → 塞进 Gemini 输入框；send → 发送（不 AXRaise、不抢前台）
3. 轮询 result.md；期间自动点掉 Continue / Allow 之类的确认
4. 读到 result.md 就返回；超时则尽力回读会话文本
```

**结果走文件**，不靠抓气泡——这是 Castor/GeminiDock 那套设计的核心，我们照着实现。

## 精细化控制（不是一刀切）

之前很多地方是"全允许/全拒绝/全等待"，现在按情况分：

### 1. 确认卡片按内容判

```
auto（默认）：敏感路径 → 拒绝；在本次 cwd 内 → 允许；其余 → 交给人
```

实测判定：

| 卡片内容 | 决定 |
|---|---|
| `Gemini 想要访问 /Users/tian/.ssh 目录` | **拒绝**（敏感路径） |
| `允许访问 /tmp/gd-proj 目录吗？`（=cwd） | **允许** |
| `要运行这条命令吗：date` | **交给人**，30 秒没人处理就中止并报出原文 |

敏感清单：`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/Library/Keychains`、`/etc`、
`Library/Application Support`、`.env`、`id_rsa`、含 credential/password/token 的、
以及家目录/根目录本身。

`approve` 还有 `none`（完全不点）、`allow`/`always`/`deny`（一刀切，给确定场景用）。

### 2. 槽位身份不再靠猜

之前新会话拿不到 id 时会 fallback 到"侧栏第一条"——那条可能是**你自己的私聊**，
一旦记进池子，后面的任务就会往你的对话里发东西。现在：

- 只认"发送之后新出现且被选中"的会话
- 拿不准就不记录（`slot: -`），绝不拿你已有的会话凑数
- 选中的会话被删了 → 自动从池子里剔除，下次重建

### 3. 等空闲不再堵住别人

之前是"持锁等 30 秒"，现在改成**锁外循环**：短暂持锁 → 选中并读 busy → 放锁 → 睡 1.5s，
其他任务不会被卡住。

### 4. 其它

| 之前 | 现在 |
|---|---|
| 草稿一律拒绝 | 仍然拒绝，但会报出草稿内容和字数，让你知道挡了什么 |
| 模型不一致直接报错 | 自动按「下一个模型」切过去（16 次上限，转一圈没找到才报错） |
| 产物只有正文 | 正文 + 改动文件列表（created/modified） |
| 失败只有一个异常 | 带 `from: file\|reply\|timeout`、`pending`、`focusStolen` |

## 从三个参考项目借鉴了什么

读了 Castor（CTP/1 协议 + Swift daemon）、GeminiDock（Python runner + 25 项自检）、
magpie-gemini-desktop（跨平台 + 多工具）的实现和文档之后，挑出这些真正影响稳定性的做法：

| 来源 | 他们的做法 | 我们的实现 |
|---|---|---|
| GeminiDock | **草稿保护**：输入框里有用户没发的内容就不发 | `composer` 子命令读 AXValue，非空直接报错，绝不覆盖 |
| GeminiDock | **防重发**（MAYBE_SENT） | 发送后校验输入框已清空；没清空只告警，不重发 |
| GeminiDock | **四重防串话**之一：派发前查忙碌 | 选中槽位后查 `busy`，正在生成就换一个槽位 |
| GeminiDock | **新任务隔离声明**："忽略此前所有历史" | brief 第一行固定写死这句 |
| GeminiDock | 目录访问的「始终允许」只用于安全目录，家目录/凭据目录永不自动放行 | 我们把自动应答降级为**默认关闭**（`approve:"none"`），要开才开 |
| Castor | **结果走文件 + 完成凭据**（task.json / done.json / nonce） | 每个任务独立目录 `.gemini-task/<id>/`，result.md 天然不串；只认本次运行内新写的文件 |
| Castor | **失败要可诊断**（结构化状态、fallback 标记） | 返回里带 `from: file|reply|timeout`、`focusStolen`、`artifacts` |
| Castor | 长任务不阻塞调用方 | `async:true` + detached runner + `result` 轮询 |
| magpie-gemini-desktop | 自检/体检（doctor / smoke） | `status` 工具报权限、输入框、槽位、当前模型 |
| magpie-gemini-desktop | 巨大工作区的缓存保护 | diff 只扫 4000 个文件、跳过 `.git`/`node_modules` 等 |

**没有照搬的**：Castor 的 Swift daemon + Unix socket（我们跑在 magpie 插件宿主里，不需要）；
GeminiDock 的 8 个退出码（插件里用结构化错误更直接）；他们的模型切换（依赖真实点击抢焦点）。

## 统一的读结果接口

调用方**永远不需要知道 `.gemini-task/` 的存在**：

```
同步： run {mode:"desktop"}  → 直接返回结论 + 改动的文件
异步： run {async:true}     → gt-xxxx；result {cascadeId:"gt-xxxx"} → 同样的结构
列任务：result              → agy 任务 + gemini 任务一起列
```

返回里有：

| 字段 | 含义 |
|---|---|
| 正文 | agent 的结论（不是文件内容，是读出来之后的文本） |
| `改动的文件` | 任务期间 cwd 下新建/修改的文件（含 created/modified） |
| `(gemini task … slot … cwd …)` | 任务 id、占的槽位、耗时、目录 |
| `from` | `file`（约定文件）/ `reply`（回读会话）/ `timeout` |

## 不打扰原则（重要）

Gemini 桌面端弹到前台，通常是下面三件事之一，现在都已经处理：

| 原因 | 现在的做法 |
|---|---|
| `app.activate()` 把窗口带到前台 | **已删除**。helper 除了 `authorize` 之外不再激活 App |
| 每次建槽位都点「文件夹」菜单 | 绑定改成 **opt-in**：`run {bindWorkspace:true}` 才碰菜单，默认不绑 |
| 关菜单时发全局 Esc / 回车 | 只保留在 opt-in 的菜单操作里；正常路径不敲任何全局按键 |

发送用的是 AXPress 点「提交」按钮，不是全局回车——所以不会打到别的 App。

实测一次完整任务：

```
before: DeepSeek Harness
after:  DeepSeek Harness
focusStolen: false
```

`run` 的返回值里带 `focusStolen`；如果真的把前台抢走了，会如实标出来。

## 统一接口（两种模式对齐）

`run` 的同一组参数在两种模式下含义对齐：

三个模式的能力矩阵：

| 能力 | `antigravity` | `desktop` | `web` |
|---|---|---|---|
| prompt | ✅ | ✅ | ✅ |
| 工作目录（读写文件） | ✅ 项目直接映射 | ✅ 绑定关联文件夹 + `result.md` | ❌ **没有文件系统** |
| model | ✅ 建会话时指定 | ✅ 菜单栏真切换 | ✅ `<provider>/<model>` |
| 工具调用 | agy 自己的全套 | Gemini agent 自己的 | 上游透传（网关） |
| 产物列表（artifacts） | 从 steps 推 | cwd 前后 diff | ❌ 恒为空 |
| async + result | ✅ | ✅ | ✅ |
| SSE 通知 | ✅ | ✅ | ✅ |
| followup | ✅ cascade | ✅ 复用会话 | ⚠️ 无服务端会话，靠把历史塞回 messages |
| 额度 | Antigravity | Gemini 桌面订阅 | Gemini App 订阅（走 magpie 供应商） |

### 作为模型供应商（给 agent 直接用）

**原生实现，不依赖别的插件、也不依赖网关**：

```bash
magpie plugin add <repo>/gemini-web
magpie plugin login gemini-web     # 浏览器走一次 Google 授权
```

**移植说明**：`vendor/gemini-app/` 是 `ShawTim/gemini-app2api` +
`50ways2sayhard/magpie-gemini-app` 的 `lib/` + `core/`（MIT，见同目录 LICENSE）搬过来的，
OAuth loopback、HTTP/2、protobuf 编解码、额度查询都在本地，**零第三方依赖**。

实测（把上游插件 `magpie-gemini-app` 卸掉之后）：

```
$ magpie plugin
  agy        (Antigravity, 34 models)  signed in
  gemini-web (Gemini App (web), 4)     signed in as tian…

$ POST /v1/chat/completions  {"model":"gemini-web/gemini-auto"}
OK: 收到

$ run {mode:"web"}        → 2.3s
$ run {mode:"web", async:true} → 2s
```

### Neon / Hydrogen 为什么是 ❌

账号 tier 读出来是 `ultra_neon`，但上游对这两个模型回：

```
Requested model (gemini-neon) was downgraded or unavailable for this account
[MODEL_DOWNGRADE_REJECTED]
```

`gemini-auto` / `gemini-flash-lite` 正常。所以现在的处理是：

- 第一次撞到这个错 → 记进 `~/.cache/gemini-desktop/gemini-web-unavailable.json`（24 小时有效）
- `provider.models` 把它们标成 `status: "disabled"`（面板里不再是可选项）
- `run {mode:"web", model:"gemini-neon"}` 直接报错，不再白跑一次请求
- 想重新探测：删掉那个 cache 文件即可

（这多半是账号没开通 Neon 预览，或地区限制，不是我们这边的问题。）

### 顺带拿到了 Gemini App 的官方额度

```
$ magpie quota
gemini-web · Ultra/Neon · tian…  subscription
  Weekly limit 5%  ↻37h53m Mon 12:17
  Current usage 13% ↻53m 23:17
```

（`agy` 那行是 Antigravity 的额度，`gemini-web` 这行才是 Gemini App 订阅的额度。）

之后 agent 里可以直接选：

```
gemini-web/gemini-auto          ✅ 实测可用
gemini-web/gemini-flash-lite    ✅ 实测可用
gemini-web/gemini-neon          ⚠️ 这个账号 403（MODEL_DOWNGRADE_REJECTED）
gemini-web/gemini-hydrogen      ⚠️ 同上
```

**为什么是两个包**：magpie 的插件契约是「一个插件 = 一个 provider」，实测：

| 写法 | 结果 |
|---|---|
| `auth: [{provider:a}, {provider:b}]` | 插件能加载，但 **两个 provider 都不注册**；`magpie plugin login b` → `no plugin signs in to "b"` |
| `provider: [{id:a}, {id:b}]` | 同样不注册 |
| `auth: {provider:a}` + `provider: {id:a}` | 正常（这就是现在的形态） |

所以 `gemini-desktop`（agy + tools）和 `gemini-web`（web provider）必须是两个包。
它们共用同一份代码：`vendor/`（原生 Gemini App 传输）+ `lib/`（工具实现），
工具的 `mode:"web"` 和 provider `gemini-web/*` 走的是**同一条代码路径**。

### web 模式怎么来的

没有重写 `gemini-app2api` 那套（OAuth + HTTP/2 + protobuf，20KB+），而是**桥接**：

```
run {mode:"web"} → lib/web.mjs → http://127.0.0.1:3425/v1/chat/completions
                                  ↑ 本机 magpie 网关，供应商 gemini-app
```

前置条件（一次性）：

```bash
magpie plugin add github:50ways2sayhard/magpie-gemini-app
magpie plugin login gemini-app        # 浏览器授权，用你自己的 Gemini 订阅额度
```

实测（已登录）：

```
同步 run {mode:"web", model:"gemini-auto"}  → 2.3s  "收到"
异步 run {mode:"web", async:true}           → gt-xxx → 2s "
```

> 当前账号可用的模型是 `gemini-auto` 和 `gemini-flash-lite`；
> `gemini-neon` / `gemini-hydrogen` 会返回 403 `MODEL_DOWNGRADE_REJECTED`（账号等级不够），
> 我们的错误信息里会直接提示这一点。

> **web 为什么不能绑文件**：它走的是 Gemini App 的聊天后端（`robinfrontend-pa`），
> 那边没有工作区概念，模型看不到你本机的目录。`cwd` 在 web 模式下会被忽略，
> 返回里也不会出现"改动的文件"。需要读写文件就用 `desktop`（任务模式）或 `antigravity`。

| 参数 | `mode:"antigravity"` | `mode:"desktop"` |
|---|---|---|
| `prompt` | ✅ 会话首条输入 | ✅ 写进 brief |
| `cwd`（workspace） | ✅ `CreateProject{folderUri}`，cwd 就是 agent 的家 | ✅ **总是**绑定 Gemini 的关联文件夹（家目录/根目录除外，见下） |
| `model` | ✅ `CreateConversation.model`，真切换 | ✅ 走菜单栏「下一个模型」真切换（见下） |
| `approve` | 全局 `AGENT_PERMISSION_PRESET_TURBO` | ✅ 自动点掉确认卡片 |
| `async` / `result` | ✅ | ✅ 同样支持（见下） |
| 并发 | 无限制 | 槽位池（默认 3） |
| 结果 | `GetCascadeTrajectorySteps` | `<cwd>/.gemini-task/<id>/result.md` |

### 工作目录怎么绑（始终绑，但排除家目录）

每次新建槽位都会绑定，**只有一种情况跳过**：cwd 就是家目录或根目录。
原因是绑上去之后 Gemini 会把它当成工作区去索引、上传文件——那是灾难。

```
bindFolder("/Users/tian/go/src/longbridge-inc/x") → { bound: true, folder: "longbridge-inc" }
bindFolder("/Users/tian")                        → { bound: false, skipped: true,
                                                     why: "拒绝绑定家目录/根目录（会触发全盘文件上传）" }
```

### 旧说明

```
folders → [Desktop, Documents, Downloads, longbridge-inc, 添加新文件夹…]
bind --folder longbridge-inc
```

规则：取 `cwd` 路径里**最靠后**命中已关联文件夹的那个。绑不上会明确告诉你
"cwd 不在任何已关联文件夹下"并列出可选目录——去 Gemini 设置里加一个父目录即可。

### desktop 的模型策略

| 传参 | 行为 |
|---|---|
| 不传 `model` | **Neon**（默认） |
| `model:"Neon"` / `"neon"` | Neon |
| `model:"Carbon"` / `"carbon"` | Carbon |
| 其它（含 `氦` / `Helium` / `Hydrogen`） | 直接报错：`desktop 模式只支持 Neon 和 Carbon` |

氦在这台机器上不再对外支持——太低端。实测：

```
默认:   desktop task … · Neon   · 18s   → d1.txt
Carbon: desktop task … · Carbon · 34s   → d2.txt
氦:     desktop 模式只支持 Neon 和 Carbon（收到「氦」）
```

槽位失效的处理也顺手改稳了：侧栏是**虚拟列表**，会话滚出去后 AX 里就找不到。
之前会直接把槽位删掉，现在改成「本次改用新会话，连续 2 次找不到才剔除」。

### 模型怎么切（已打通）

Gemini App 的菜单栏里有 **编辑 → 下一个模型 / 上一个模型**。菜单项可以直接
`AXPress`，**不需要打开菜单、不抢焦点**（实测前后最前台应用不变）。

```
$ ax-helper model              → {"current": "Carbon"}
$ ax-helper model --name Neon  → {"ok": true, "was": "Carbon", "seen": ["Carbon", "氦", "Neon"]}
$ ax-helper model              → {"current": "Neon"}
```

`run {model:"Neon"}` 会先比对当前模型，不一致就循环按「下一个模型」直到命中；
转一圈没找到就报错并把见过的模型列出来。

### 旧方案（已废弃）

Gemini 任务模式的模型是输入框上方那个下拉框（`tab_stop_model_selector`）。
它**只暴露 `AXPress`，而 AXPress 打不开这个 popover**；要真点开得发真实鼠标事件
（会抢焦点、动光标），所以这里选择：

- 读当前模型（`current-model`，形如「Carbon，选择模型」）
- 和请求的模型做别名比对（Carbon/碳、Neon/氖、Helium/氦、Flash Lite…）
- 不一致就**报错**，而不是偷偷用错模型

```
$ run {mode:"desktop", model:"Neon"}
错误: Gemini 任务模式当前模型是「Carbon」，和要求的「Neon」不一致。
      这个下拉框没法脚本切…或者用 mode:"antigravity"
```

## 追问（followup）

同一个会话里接着做，不用重新描述上下文：

```
run {mode:"desktop", followup:"c_8d4f9120c4110563", cwd, prompt:"我刚才让你记住的数字是多少？"}
```

实测：第一轮让模型「记住 42」，追问时它答出 `42` 并写进 `second.txt` —— 上下文确实保住了。

约束：追问会**独占**那个会话（文件锁），上一轮还没生成完时会先等它空下来（最多 30 秒）。

## 任务完成的 SSE 通知

异步任务的 `tools/call` 是一次性的，所以插件宿主里起了一个本地 SSE 服务：

```
GET http://127.0.0.1:8789/events?task=gt-xxxx   只订这一条
GET http://127.0.0.1:8789/events                所有任务
```

`run {async:true}` 的返回里已经带上订阅地址。实测输出：

```
: connected
data: {"id":"gt-mxugq5pk-46aca","state":"running"}
...
data: {"id":"gt-mxugq5pk-46aca","state":"done","seconds":22.2,
       "result":"已完成文件写入任务…","artifacts":[{"path":"sse.txt","how":"created"}]}
event: done
```

端口用 `GEMINI_DESKTOP_SSE_PORT`（默认 8789，占用时自动放弃、不影响任务）。

## 异步任务

长任务会占住 MCP 调用（客户端通常 3 分钟就超时），所以两种模式都支持 `async`：

```
run    {mode:"desktop", async:true, ...}  → 立刻返回 gt-xxxx
result {cascadeId:"gt-xxxx", wait:120}   → 最多等 120s，取回结果
```

实现：`run` 用 detached 进程拉起 `bin/desktop-task.mjs`，状态写在
`~/.cache/gemini-desktop/tasks/<id>.json`，`result` 轮询这个文件。
`result` 同时兼容 agy 的 cascade id（不带 `gt-` 前缀的走 agy 那条路）。

实测：

```
立即返回（0.0s）: 已排到后台 gt-mxufekb0-hmc8i
立刻查: 还在跑（已 0s）
等 120s: 完成（68s · slot c_9882e642f5041f45） · s.txt 写入成功
```

## 槽位清理

```
slots {action:"prune"}    # 删掉目录已经不存在的槽位
```

## 并发槽位（按目录分配额）

槽位不是全局一份了，按「配额范围」分：

```
scope = cwd 所属的关联文件夹（如 ~/go/src/longbridge-inc）；不在关联目录下就是 cwd 自己
```

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `GEMINI_DESKTOP_SLOTS_PER_SCOPE` | 2 | 每个 scope 最多几个会话 |
| `GEMINI_DESKTOP_SLOTS_TOTAL` | 12 | 全局上限；到了就按**最近使用**淘汰别的 scope 的空闲槽位 |

实测：`slots prepare count:5` → 只给 2 个（scope 上限）。

## 模型是全局的，所以加了「模型占位」

切模型会影响**所有**会话，两个任务要不同模型时必须排队：

```
[A] 要 Neon  → 占位 {model:Neon, count:1} → 跑
[B] 要 Carbon → 发现 Neon 被占 → 等
[A] 结束 → 释放 → [B] 切到 Carbon → 跑
```

同模型的多个任务可以并发（count 累加）。实测：

```
[B] 模型 Neon 正在被别的任务使用，等它结束
[A] 25s 完成（Neon）
[B] 27s 完成（Carbon）        结束模型: Carbon
```

这条正是你指出的坑：之前两个任务会互相覆盖对方的模型。

## 并发槽位（旧说明，已被上面取代）

Gemini 桌面端只有一个窗口，两个任务同时往里塞文字必然串。所以按目录维护「槽位」（会话 id）：

```
slots {action:"prepare", cwd, count}   预建 N 个会话（上限 GEMINI_DESKTOP_SLOTS，默认 3）
slots {action:"list"}                  看哪些槽位空闲/占用
```

调度规则：

- 任务来 → 租一个**空闲**槽位；没有就在 UI 锁里**当场新建**一个（brief 直接发出去，不浪费一次调用）
- 到上限 → 排队等别的任务释放
- 租约是文件锁（`~/.cache/gemini-desktop/locks/<slot>.lock`），跨进程有效，30 分钟自动失效

**关键约束**：`选会话 → 写输入框 → 发送` 这三步在 `ui.lock` 里串行，否则 A 的字会打进 B 的会话。
发送完之后各会话在后台并行生成，互不影响。

实测两个任务并发：

```
A: slot c_24970e02d7496783 · 13s
B: slot c_eb94a3e8ecc3641f · 25s
产物: a.md + b.md，两份 result.md 都在
```

## 确认弹窗自动应答

```
run {approve: "allow" | "always" | "deny"}
```

等待结果期间每 3 秒扫一次「Pending」：把界面上所有像确认按钮的（允许/拒绝/继续/取消…）
列出来，按 `approve` 点掉。`always` 优先点「始终允许」。

> 实测：这个环境的任务模式**全部自动放行**（跑 `date`、读 `/etc/hosts` 都没有弹窗），
> 所以自动应答还没在真实弹窗上验证过；没有弹窗时 `pending` 不会误报。

## 实测（2026-12-19）

```
find     composer=「接下来做什么？」(AXTextArea)  model=「氦，选择模型」  send=「提交」
set-text → 回读一致
send     → how=button      ← 点按钮发送，不用全局回车，不抢焦点
busy     → true … false（约 12s）
reply    → "收到"
result.md → 12s 后出现
插件 e2e  mode:"desktop" 建 3 个文件 + 统计 → 22.5s 返回结论
```

> 注意：任何候选人眼可见的「发送/发送中」按钮只在**输入后**才出现，空闲时找不到；
> 所以 `send` 是「有按钮就点，没有才退回回车」。

## 一次性配置

1. **辅助功能权限 —— 授权对象是「宿主 App」，不是这个 helper**

   macOS 的辅助功能按**发起进程的宿主 App** 判定，子进程继承宿主的授权。
   所以：

   | 谁在跑 | 要授权的是 |
   |---|---|
   | 插件（跑在 magpie 里） | **Magpie.app** |
   | 你在终端里手跑 helper | 你的终端 / 宿主 App |
   | 在 Claude Code 里直接跑 | Claude Code 或它所在的终端 |

   给 Magpie 授权一次，所有 agent 都受益（等于一个 TCC 边界）。

   验证方法：同一个 helper，不同上下文的 `version` 里 `trusted` 会不同。实测
   shell（父进程是 DeepSeek Harness.app）→ `true`；magpie 的插件宿主 → `false`。
2. **Gemini 任务模式**：Gemini → 设置 → 任务 → 打开任务模式，并**关联一个父目录**
   （别关联整个 `~`，会触发"备份上限"卡片）
3. 副盘工作目录建议关掉「备份失败提醒」

> 重新 `magpie plugin rm` / `add` 之后，**agy 的登录会被清掉**（`plugin-auth.json` 里那条没了），
> 需要再跑一次 `magpie plugin login agy`。

## 编译 helper

```bash
swiftc -O core/ax_helper.swift -o bin/ax-helper
codesign --force -s - --identifier com.tian.gemini-desktop.ax-helper bin/ax-helper
./bin/ax-helper authorize     # 弹系统授权框 + 打开设置页
./bin/ax-helper probe         # 没权限会返回 AXError(-25211)
```

**自动授权**：`authorize` 走 `AXIsProcessTrustedWithOptions(prompt: true)`，
会把本二进制登记进辅助功能列表并弹系统框；系统框没出现时再弹我们自己的
NSAlert（说明 + 一键跳设置页）。任何子命令加 `--prompt` 也会在未授权时弹框。

> 重新编译会改变 cdhash，TCC 可能当它是新二进制。所以上面固定了 `--identifier`
> 并做 ad-hoc 签名；真失效了就在辅助功能里把开关关掉再打开。

## 真实 AX 结构（实测）

| ident / desc | 作用 |
|---|---|
| `AXTextArea` desc=`分配任务` | 任务模式的输入框 |
| `chat-input-mode-ask` / `chat-input-mode-assign` | 对话 / 任务 模式切换 |
| `tab_stop_model_selector` desc=`氦，选择模型` | 模型选择 |
| `codeModeSwitcherButton` desc=`Antigravity` | 切到 Antigravity 模式 |
| `sidebar.taskFilterMenu` | 按任务状态过滤会话 |
| `sidebar.conversation.c_<id>` | 侧栏会话（含"初始化后台复用会话"槽位） |

任务模式没有独立的"发送"按钮（空闲时不存在），所以 `send` 优先找人眼可见的
send/发送 按钮，找不到就退回回车。

---


把**本机 agy 语言服务器**接成 magpie（和 OpenCode）的模型供应商。不需要 API key——
agy 的地址和 CSRF token 就在本机的 daemon 文件里。

```
Claude Code / Codex / Pi / DSH
        │  OpenAI /v1/chat/completions
        ▼
      magpie 网关
        ▼
  本插件（Bun）──Connect JSON──▶ agy hub LS (127.0.0.1:52069)
        │                          ├─ CreateConversation
        │                          ├─ GetCascadeTrajectorySteps（轮询）
        │                          └─ DeleteConversation
        ▼
   OpenAI 响应 / SSE
```

## 安装

```bash
magpie plugin add ./opencode-agy-auth     # 文件夹就地加载
magpie plugin login agy                   # 备注和 key 都可以直接回车（用不到）
magpie plugin                             # agy (Antigravity (agy), 40 models)  signed in
magpie provider test agy                  # ✓ chat
```

然后任何 agent 都能用 `agy/<model>`：

```bash
magpie claude agy/gemini-3.5-flash-lite
```

## 它做了什么

| 钩子 | 行为 |
|---|---|
| `config` | 声明供应商 `agy`，默认模型 `gemini-3.5-flash-lite` |
| `auth.methods` | 一个 API key 方式，但**不校验**：只检查本机 agy 是否在跑 |
| `auth.loader.fetch` | 收到 OpenAI Chat Completions 请求 → 建 agy 会话 → 轮询 steps → 回 SSE / JSON |
| `auth.usage` | `RetrieveUserQuotaSummary` 的分组额度 → magpie 的额度窗口 |
| `provider.models` | 读 `GetAvailableModels`，映射成 OpenCode 的 Model（含上下文/输出上限、推理档位 tag） |

## 用量

`auth.usage` 把 agy 的额度分组翻译成 magpie 的窗口：

```
$ magpie quota
agy · Google AI Ultra · tian zhang (API key)  subscription
    Gemini weekly 51% (剩 49%) ↻5d5h   Gemini 5h 2% (剩 98%) ↻4h8m   Claude/GPT weekly 100% (剩 0%) ↻2d0h
```

> **magpie 显示"已用"，Antigravity 面板显示"剩余"**：51% ↔ 49%、2% ↔ 98% 是同一组数。
> 所以每个窗口都带一句 `剩 xx%`，和 app 里的数字直接对得上。
>
> 套餐名取 `userStatus.userTier.name`（`Google AI Ultra`），不是 `planInfo.planName`
> ——后者是旧标签，一直写着 `Pro`。

数据来源是 `LanguageServerService/RetrieveUserQuotaSummary`：

```json
{"response":{"groups":[
  {"displayName":"Gemini Models","buckets":[
     {"window":"weekly","remainingFraction":0.4858,"resetTime":"2026-12-24T15:36:51Z"},
     {"window":"5h","remainingFraction":0.9753,"resetTime":"2026-12-19T14:28:23Z"}]},
  {"displayName":"Claude and GPT models","buckets":[
     {"window":"weekly","remainingFraction":0,"resetTime":"2026-12-21T10:33:11Z"},
     {"window":"5h","remainingFraction":1,"disabled":true}]}]}}
```

映射规则：

| agy | magpie |
|---|---|
| `remainingFraction` | `used = (1 - f) * 100` |
| `window: "5h" / "weekly" / daily / monthly` | `span = 18000 / 604800 / 86400 / 2592000` |
| `resetTime` | `resetsAt` |
| `group.displayName` | 窗口名前缀（`Gemini Models` → `Gemini`，`Claude and GPT models` → `Claude/GPT`） |
| `bucket.disabled` | 跳过（这个窗口当前不适用） |
| `GetUserStatus.planInfo.planName` / `userStatus.name` | `plan` / `user` |

不做的：`planStatus.availablePromptCredits`（500）和 `monthlyPromptCredits`（50000）量纲对不上
（同时段的模型 `remainingFraction` 是 0.98），放进去会显示成"用了 99%"，所以只展示分组窗口。

## 在 Gemini 桌面版里打开会话

`agy_run` 建的会话会出现在 Gemini 桌面版的侧边栏（连项目分组一起，因为用的是同一个
语言服务器）。想让它直接跳过去看：

```
googlegemini://conversation/<cascadeId>
```

实测 `open` 这个 URL 会把 Gemini 带到前台并打开该会话。所以：

- `agy_run` 的返回值里总带一行 `在 Gemini 里打开：googlegemini://conversation/<id>`
- 传 `reveal: true` 会跑完自动打开
- 独立的 `agy_open {cascadeId}` 工具

其它深链接（从 Gemini.app 二进制里确认的）：

| URL | 作用 |
|---|---|
| `googlegemini://newchat` | 新建一个空会话 |
| `googlegemini://conversation/<id>` | 打开已有会话 |
| `googlegemini://?target=library` 等 | 跳到某个页面 |

> `SmartFocusConversation` 这个 RPC 在本机是 **501 unimplemented**，所以只能靠深链接。
> Antigravity.app 用的是另一套 `antigravity://open?prompt=`，那台 app 没在跑（窗口是 Gemini.app）。

## 给所有 agent 的工具（MCP）

同一个插件还导出一个 `tool` 钩子，magpie 会把它变成自己的 MCP 服务器：

```
agy_run     在指定 cwd 里让 agy agent 干活（返回最终回答 + 执行过的命令 + 改过的文件）
            async: true 时只建会话、立刻返回 cascade id，任务在 agy 里继续跑
agy_result  查某个 cascade 的进度/结果；wait 秒数决定最多等多久；不传 id 就列最近的任务
agy_models  列出可用模型
agy_status  服务器地址、权限预设、模型数
```

magpie 自动做的三件事：

1. 插件行里出现 `tools  agy_models, agy_open, agy_result, agy_run, agy_status`
2. 资料库里出现一个 MCP 服务器 `agy`，指向 `http://127.0.0.1:3425/mcp/magpie/tools/agy`
3. `magpie library mcp agents agy <agents>` + `magpie library sync` 把它写进每个 agent 的配置

已执行：

```bash
magpie library mcp agents agy antigravity,claude,claude-desktop,codex,gemini,kimi,opencode,pi
magpie library sync
# ✓ written into claude, codex, gemini, agy, opencode, pi, kimi
```

```bash
$ claude mcp list | grep agy
agy: http://127.0.0.1:3425/mcp/magpie/tools/agy (HTTP) - ✔ Connected
```

> Claude Desktop 拿不了远程 URL（`no-remote`），要给它的话用
> `magpie library mcp here agy python3 <abs>/agy-mcp.py` 让它在本机走 stdio。

实测（经 magpie 的 MCP 端点，不是直连 agy）：

```
tools/list → agy_run, agy_result, agy_open, agy_models, agy_status
agy_run {"prompt":"把 a.py 里的 x=1 改成 x=2","cwd":"/tmp/agy-magent-demo2"}
  → 已将 a.py 中的 x=1 修改为 x=2
    执行过的操作：编辑 /tmp/agy-magent-demo2/a.py
    (cascade af7d8e3d-… · model gemini-3.5-flash-lite · cwd /tmp/agy-magent-demo2 · 用时 4.2s)
```

> 项目（= 工作目录）按 `folderUri` 复用，缓存在 `~/.cache/agy-mcp/projects.json`。
> 缓存丢了会 `ListProjects` + `ReadProject` 把同目录的 project 找回来——不然第二次跑
> 就会撞上 `already_exists: project with name …`。

## 长任务：`async` + `agy_result`

同步跑长任务是没意义的——调用会一直挂着，而客户端的 MCP 超时比任务短
（Claude Code 给这个服务器的 `timeout` 是 610s），跑过去就只剩一个断掉的调用。

```
agy_run    {prompt, cwd, async: true}
  → 已开始（异步）· cascade 81d7f90e-…

agy_result {cascadeId: "81d7f90e-…"}                 # 只看一眼，几十毫秒
  → **还没跑完** · 已 2.5s · 3 步
    正在：`$ npm test`（在跑）

agy_result {cascadeId: "81d7f90e-…", wait: 300}      # 最多等 5 分钟
  → DONE
    (cascade … · model … · cwd … · 用时 8.8s)
```

- **不占连接**：返回之后是 agy 自己在跑，MCP 这边不轮询、不挂线程、不留后台任务。
- **结果现查，不靠内存**：`GetConversation.state.runState` 判结束
  （`RUNNING`/`CANCELLING` 算在跑，`IDLE` 才是结束），正文和动作来自
  `GetCascadeTrajectorySteps`。插件重启过也照样能查。
- **进度**：正在跑的工具步骤本身**不带** `runCommand`（那个要等命令结束才写进来），
  所以「正在」那行读的是 `generic.args`（`CommandLine` / `toolSummary` / 文件路径），
  还没开始调工具时退回看 planner 最后的 `toolCalls`。
- **重试不当失败**：还在跑时出现的 `ERROR_EFFECT_RETRY_TRANSIENT` 只写成一行「可能还在重试」，
  只有状态结束了才给 `**错误**`；重复的 `(attempt N)` 会去重。
- **账本**：`~/.cache/agy-mcp/tasks.json` 记 cwd / model / 开始与结束时间（同步跑完的也记），
  插件重启后还认得出来，不带 id 的 `agy_result` 就是读它。只留 7 天、最多 100 条。
- **也能查别人**：任何 cascade id 都行（包括在 Gemini 里手开的会话），
  那种没有账本记录，`footer` 里就只有 cascade 和用时。
- **`timeout` 只对同步模式有意义**，async 模式不看它。

## 连接怎么找到的

按顺序找 `*_*.json`，取第一个活着（`kill -0 pid`）且有 `httpPort` + `csrfToken` 的：

1. `$MAGPIE_AGY_DIR`（测试用，覆盖一切）
2. `~/.gemini/antigravity/daemon/`（hub，模型目录完整）
3. `~/.gemini/antigravity-cli/daemon/`（CLI，可能没有 authMode）

所以 agy 重启、换端口都不用改配置。

## 模型 id

agy 的模型 id 带档位后缀，`-high/-medium/-low/-xhigh`，例如
`gemini-4-neon-high`、`claude-opus-5-5-medium`。填错时 agy 的报错会带回可用列表，
插件原样透传给客户端。

## 失败时

agy 的整轮失败（额度用尽、模型不可用、执行器起不来）现在会原样抛给客户端，
不再返回空内容：

```json
HTTP 429
{"error":{"code":"quota_exceeded","type":"rate_limit_error",
 "message":"Antigravity (agy): RESOURCE_EXHAUSTED (code 429): Third-party quota reached.
            Please switch to Gemini models or upgrade your subscription to increase your limits.
            Resets in 48h14m29s."}}
```

判定：报错里含 quota/limit/exhaust/rate/credits → 429 `quota_exceeded`，否则 502 `agent_error`。

## 限制

- **agy 是 agent，不是 chat model。** 它自己的工具循环仍会跑；插件只取最终文本。
  接到自带工具循环的客户端（Claude Code）会出现"两层 agent"。
- **不产生 `tool_calls`**：请求里的 `tools` 被忽略，响应永远是纯文本。
- **每次请求新建一个 cascade**，用完即删；多轮靠把历史压进 prompt。
- **`usage` 是估算**（按字符数），agy 不返回真实 token 数。
- **`agy_run` 同步模式默认等 600 秒**，而客户端的 MCP 超时可能更短，
  所以跑几分钟以上的活儿一律 `async: true` + `agy_result`，别指望同步调用扛住。
- **并发**：async 模式会同时开好几个 cascade，agy 侧的并发上限没压测过。
- **stdio 版 `agy-mcp.py` 没有 async**：那份只有 `agy_run/agy_models/agy_status`，
  长任务要 async 就走 magpie 的 HTTP 端点。

## 调试

```bash
# 在 Bun 里直接跑钩子，不经过 magpie
MAGPIE_AGY_DIR=~/.gemini/antigravity/daemon \
  ~/.cache/magpie/bun/*/magpie-bun test.mjs
```

插件的日志会以 `plugin: …` 出现在 magpie 的输出里。
