# Jarvis SuperAgent 实施计划

目标是让 Jarvis 协调事项直至产生可核验结果，并按来源及授权交付。依据[架构方案](../spec/2026-12-29-superagent.md)。技术栈沿用 TypeScript、Node、SQLite/PG 投影、Pi 适配器、SwiftUI 和现有 Makefile。当前仅规划，无生产切换。

执行者按 superpowers:executing-plans 或 superpowers:subagent-driven-development 逐批推进。每个编号独立提交与回退，每个子项先写失败用例、验证失败原因、最小实现、复测、更新指南和脱敏验收记录。路径相对仓库根，Swift 文件位于 src/ui/island/Sources/IslandApp。下列新增测试需先按仓库测试清单注册。任何线上评估、发消息或启用生产能力均须按现行授权独立执行。

## 顺序与里程碑

A 基线 → B 存储 → C 结果回收 → D 内部交付，是最小可用版本。B 后可并行进行 E 来源和 F 推理能力的只读工作。G 协调依赖 C/E/F，H 外发依赖 D/G，I 扩展依赖 H。J 退役旧路径最后执行。首轮只选单账号、单事项、单执行器、无外发；按实际基线调整工期，不用功能开关代替验收。

### A · 冻结基线与不变量

- [ ] 固定 2c3571d，记录 runtime/daemon.ts 两种委托、AgentCenterModel.swift、Slack 发现、回复、任务关闭和恢复的时序。审计所有 task.complete、completeTask、sources.sync、归档、MCP 和 CLI 写入者。标出可绕开统一准入的入口。
- [ ] 在 test/runtime/launch-daemon.test.ts、slack-daemon.test.ts 和 test/work/task-sources.test.ts 固化现状与反例。使用临时 HOME、假时钟、替身 Slack 和子进程，禁止连接真实工作区。基线同时记录误拦截、提前关单和重启丢失结果。
- [ ] 在 src/evaluation/suites/ 固定同批样本、标签、版本和分母。首次运行下面的离线命令，保存报告与输入摘要。提交基线，失败项标注原有差距。

### B · 事项与可靠存储

- [ ] 新建 src/contracts/matter.ts、src/work/matters.ts，修改 src/work/{store,migrations}.ts。先在 test/work/matters.test.ts 写重复事件、重复命令异参、撤权撞车、修订乱序、事务中断和跨域引用拒绝用例。
- [ ] 按设计第 5 节建增量表、联合唯一键、版本和索引。事件写入与处理游标、结果与父唤醒、投递意图与额度预留各自原子提交。用 transact 组合，网络和推理永不占用事务。状态更新必须带 expectedVersion 和有效 epoch，影响零行返回冲突。
- [ ] 校验 src/work/storage/{projection.ts,postgres.mjs,pg-worker.mjs} 的表描述、快照版本、旧库恢复、变更同步和单写锁。test/work/{state-projection.test.ts,postgres-backend.test.mjs} 覆盖旧快照升级、断网提交未知和恢复对账。备份后在副本演练，旧二进制不得直接打开不兼容新库。
- [ ] 默认关闭新执行路径。先只投影合成数据，确认重启后无重复 wake、源任务版本不漂移。回退使用懂新库的兼容版本关开关，业务写入后不得直接用旧快照覆盖。

### C · 先让每次委托有结果

- [ ] 新建 src/runtime/matters/{assignments,results}.ts，接入 runtime 下 daemon.ts、launch/{sessions,adapters,task-brief}.ts、session-bridge.ts 和 agent-hub/capabilities.json。保留 task.dispatch 返回字段，附加 assignmentId。命令接收先落库，启动前持久认领。
- [ ] test/runtime/launch-daemon.test.ts 加先返回 accepted 后启动失败、重复结束、取消后的迟到回复、只退出无正文、CLI 中途崩溃、无图片能力。对有可靠最终事件的适配器取终态和证据，否则标待核实，禁止拿最后一段 stdout 冒充结论。
- [ ] 限制受管执行器的工具、网络与目录。禁继承通用任务写入能力；只开放作用域内报告与建议，执行器无法证明隔离时只开放用户独立运行。覆盖 MCP、命令行与 hooks，不信任客户端 manual 标志。
- [ ] 启动后重读摘要与产物引用，执行器可验证恢复才允许接续。失败、缺证、未知各有独立文案和人工入口。首批覆盖一个能力合格适配器，其余测试走兼容路径。

### D · 工作台与 Island 的内部交付

- [ ] 在 src/runtime/{protocol,daemon,client}.ts 增加能力协商、查询与取消接口。在 TaskDispatch.swift、IslandModel.swift、GTDViews.swift、AgentCenterModel.swift 统一 ID 和结果投影。前台执行只回传受控摘要与关联 ID，不上传整段工作记录。
- [ ] 修改 src/ui/island/Tests/IslandAppTests/TaskDispatchTests.swift 并补前台委托测试。模拟客户端断线、单击双发、任务重新打开、未保存编辑、停止及继续追问。校验两入口同一命令仅启动一次，断线后仅查状态，不回落再执行。
- [ ] 首次发布只展示任务结果、需协助原因、证据链接、复制与继续入口。更新 docs/guides/agent-launcher.md。验收时重启两端，完整内容过期要明确提示，不能显示虚构的旧会话。此阶段禁止新增 Slack 外发。

### E · 来源接入和订阅

- [ ] 新建 src/runtime/matters/inputs.ts，修改 src/runtime/slack/{listener,follow-up,proposals,replies}.ts。保留 listen、历史补扫和手动导入边界。测试同消息多次出现、晚到删除、同线程两件事、两线程一件事、本人已回复、忽略后再扫描。
- [ ] 仅把能核实账号与来源的旧保存回执映射为 task_link，来源不明列待核对。现存 grant 继续由原路径处理直到撤销或到期，旧草稿、旧回执、未知发送均不得触发新回复。
- [ ] 对话只按确认过的订阅投递。歧义由协调者消解，关联建议不授予读写权。重放历史只恢复必要引用，不创建新任务。影子阶段比较关联、漏投和重复候选。

### F · 让 Agent 按需取证

- [ ] 在 src/runtime/decisions/{pi-runtime,pi-research,semantic-service}.ts 与 src/runtime/matters/capabilities.ts 分离可发现元数据、受权读取、写入提案。只在适配器引用 SDK。复用 src/runtime/pack/ensure.ts 的可信来源检查，不自动导入机器上的所有 MCP。
- [ ] 建立可版本化协调和事项提示词，按需加载领域 Skill。逐块迁移 slack/investigation.ts、draft.ts 的固定追问与分析策略，保留字段协议、隐私和证据核验。移除旧规则前比较网关使用帮助、普通收悉和关单误判。无需每步叠加模型请求。
- [ ] 补 test/runtime/slack-session.test.ts、slack-investigation.test.ts 的补查说明、图像原轮次、工具结果不可信、域越界、撤权中断和模型不可用。旧授权不自动增加新工具。

### G · 协调与异步委托

- [ ] 新建 src/runtime/matters/{coordinator,session,wake}.ts。src/runtime/scheduler.ts 仅负责领取到期项。启动和断线重连从 Store 找回未完成输入，src/events/bus.ts 只作即时通知。
- [ ] 在 test/runtime/matters.test.ts 验证同事项串行提交、多事项公平、并行只读子 Agent、冲突写租约、子任务回传顺序变化、结果相互矛盾、等待期不占用槽、停止优先、重复/循环委托。
- [ ] 协调者能自己回答、委派、退回重查、请求介入和订阅后续。子工作只能回传结果。不可控副作用需要用户选择独立执行。工作树未合并前保留有引用的产物，不自动清除用户修改。
- [ ] 用个人事项先试运行。只有稳定复现一个主会话接收两个子结果、重启后不重派、继续询问能引用原证据，才能开启 Slack 预览。

### H · Slack 交付与关单

- [ ] 加 src/runtime/matters/{delivery,resolution}.ts。先用 test/runtime/slack-daemon.test.ts 复现已有任务先关单导致失去授权。收敛 daemon、mcp/task-tools、work/store、task-sources、slack/follow-up 的自动完成路径，服务端按可信来源区分本人关闭和代理建议，保留原关单门槛。
- [ ] 用 slack/replies.ts 的真实发送前校验、冷却与回执机制提供唯一发送入口。新 finalReply 授权可见目标、内容范围、过期与取消入口。旧 grant 不升级。先模拟写入，再仅供本人审批，再按明确新授权试点。任务交付与一般 ACK 共享去重和发送中保护。
- [ ] 注入发送前编辑、改稿、换账号、发送后崩溃、本地提交超时、撤权、重复回执。未知先对账。若证据不足、用户已接手、接收者变化，停止自动发送。只有满足解决契约才推进任务，禁止通过降低核验门槛提高成功率。
- [ ] 在 docs/guides/slack-matter-session.md 增加演练、取消、回执不明与恢复。用同批合成多轮样本做对照，真实模型预算单独申请，真实发送另行授权。

### I · 其他渠道、记忆与注意力

- [ ] GitLab 从 collection-api.ts、triage/task-sync.ts 开始只读订阅。跨来源复用证据前校验身份、项目和披露范围。MR 评论、合并、创建 Issue 均是单独 effect。日程只接入已授权的提醒事件。
- [ ] src/runtime/memory/{project-scope,knowledge-provenance,daily-history,lesson-automation}.ts 只接收已验收、可复用、可溯源的经验候选。测试相同主题修订、错误归纳纠正、授权撤销、遗忘及 work/life 隔离。
- [ ] 四模块分别展示事项结果、委托关系、经验来源和能力。Island 合并提醒。测试并发事项与重复通知，用户可定位到对应事项并暂停。

### J · 上线、停用与回滚

- [ ] 增加按账号、来源和事项分配的 owner 记录，模式 off / shadow / preview / assisted / delegated。影子只比对，不运行写工具、不改变真实游标、不默认复制私人资料。切换先冻结新领取、排空或隔离在途效果、核对水位、递增 owner 代次。一个外部写入目的只有一个有效 owner，旧发送端也必须检查。
- [ ] 异常即关新发送、撤销租约，保留所有未知记录。回退先对账再交还 owner，旧路径必须识别已处理水位和撤销记录。不支持旧协议则保持只读。数据库灾难恢复另做离线副本演练。
- [ ] 连续两个完整对照窗口无严重故障、存量授权清零且回滚演练通过，才移除旧本机重复启动、重复业务判断及过期文档。保留有使用者的 RPC 和原生审批。更新 docs/architecture/architecture.md，旧方案注明历史版本。禁止通过删除测试掩盖差异。

## 运行清单与发布判断

以下为实施时的现有入口。使用独立输出目录，先 make help。新增测试注册后按同样方式选取。每个合并批次最终运行一次完整门禁，不在每次小改后循环高成本测试。

```sh
make help
make test-unit FILES=test/runtime/slack-session.test.ts,test/runtime/slack-follow-up.test.ts,test/runtime/slack-investigation.test.ts
make test-integration FILES=test/runtime/launch-daemon.test.ts,test/runtime/slack-daemon.test.ts,test/tooling/layers.test.mjs
make eval SCENARIO=slack-continuity,memory-mcp
make memory-quality-eval LABEL=slack-rounds
make island-smoke
make check
```

**评估口径**。固定事实、图像、对话修订、执行器错误和期望授权，按事项配对，训练提示与验收样本分开。覆盖普通收悉、网关使用、缺信息排障、两图比较、私密信息、等待人决策、来源关闭、同人换题、被撤权、发送未知、用户明确取消。记录事件到首个有效动作和最终交付的 p50/p95，区分等待人和工作时间。按父子调用汇总输入、输出、工具、调用次数和金额，缺价格列未知。离线合约与真实模型质量分表，未到观察期的样本列未决。

| 门禁 | 分母与建议上线条件 |
|---|---|
| 权限与恢复 | 每个故障注入点，越权、错发、重复发送、跨域泄露、提前关单、重复执行不可逆动作均为 0。任何一例阻断 |
| 交付 | 应回复请求中正确送达且证据充分的比例，另报不应回复样本误发率。有效交付率不得低于基线，未回执不算成功 |
| 解决 | 到期可评事项中独立验收通过的数量，报告重开率、误关和未解决数。无回复不自动算解决。误关不能增加 |
| 注意力与成本 | 每个已解决事项的人工介入、重复追问、通知数和总成本，同时报告全部事项成本。建议 p95 活跃耗时和 token 不超过基线 120%，超出先定位原因并复审 |
| 样本充分性 | 提案为每个关键场景至少 20 个独立样本，两个窗口分别通过，报告原始分子分母与置信区间。样本少或旧版无同口径时保留预览，先建立基线 |

以上为拟议验收条件，不代表已执行或已授权。上线前由使用者确定首批账号、自动回复范围和数据保留期限。
