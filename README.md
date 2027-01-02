# 大总管 · dsh-dazongguan

**简体中文** | [English](README.en.md)

> 最新发布：**v0.5.2**（2027-01-01）· [GitHub Release](https://github.com/tanson515/dsh-dazongguan/releases/tag/v0.5.2) · [npm dsh-dazongguan@0.5.2](https://www.npmjs.com/package/dsh-dazongguan/v/0.5.2)

> **DSH Butler** turns DSH into a Jarvis-style autonomous agent that manages other agents and their work. [Read the English README →](README.en.md)

**大总管（DSH Butler）** 是面向 DeepSeek Harness（DSH）的开源自主管家与多 agent 调度插件。它把本机的 DSH、opencode、Hermes、Antigravity 等 agent 统一管起来：了解你的工作习惯与分工，按节奏自动巡检、派活、续接、跟进与验收，用任务看板、项目进度和任务档案让工作持续向前。它负责协调、组织和核实，具体执行仍交给各个 agent。

## 主要能力

| 能力 | 说明 |
| --- | --- |
| 任务看板与项目进度 | 按进行中 / 等你决定 / 已暂停 / 待你验收 / 待办 / 已完成分组，可展开收起；每条显示备注、来源、负责 agent、进展、下一步、时间节点与档案，并直接展示最新实况（实况结果/建议下一步/老板与助手最新消息/最近活动时间/回合状态）、推进策略、锁定字段、锁定冲突/共享会话歧义提示以及待重放老板消息。任务显式关联的全部会话都归档后自动结案（状态被人工锁定时只标待确认），后续不再提醒、跑探针或派活。已完成可单条或批量归档（保留数据）。 |
| 任务档案与「了解你」 | 从本地未归档会话增量提炼工作项、长期习惯和 agent 分工；工作项**按会话归属（sessionKeys）而非工作目录粗分组**：同目录不同主题各自成项、已归属会话只刷新自己的项、无依据旧项作为历史只读冻结保留（progress 也不再把新会话塞回旧项）；新工作项已有任务则复用绑定、不重复建卡、不覆盖人工字段，自动新卡不会直接置 done；LLM 异常时每会话单独成项兜底。归并模式可配 `off/shadow/on`，默认先影子跑只写预览与审计、不改可见台账/不建卡，核对后切 `on` 会安全认领影子预览里的新项且不覆盖 progress 已更新项；归档会话会从活跃项清键。任务档案记录初衷、需求、设计、变动、完成标准与出处；状态与下一步以任务看板为准。 |
| 自动巡检与推进 | 自动巡检（心跳与看板）只对有效 `auto` 且非歧义任务复查暂停条件、提醒卡住或到期；`manual` 等用户手动，`observe` 只采集实况不提醒不复查；任务有真实新活动但看板未回流时先按实况同步，不拿旧卡判停滞。等老板拍板/验收的任务默认不进入每小时提醒，只在早晚汇总窗口（08:00–10:00、20:00–22:00）汇总一次且统一走全局 `waiting_digest` 8 小时冷却，新结果由系统即时投递；同一任务+原因在证据未变时冷却，不因换文案重复叫醒。任务运行时用白名单只读探针（Python 模块 / 本机 HTTP/TCP / 文件 / 人工核查）判定恢复条件，满足就恢复任务并派发工作单；有工作单或待办到期时立即唤醒，不等整点。任务支持 `advancePolicy`：默认 `manual`（等用户手动，只更新实况、不自动推；全局默认可在设置页改为 auto/observe，任务行下拉可单独覆盖）；只有显式设为 `auto` 或大总管已派出去跟踪（`source=dispatch`）的任务才自动推进；`observe` 只观察不提醒不推进；简报只列 auto 且用户/助手近期无活动的自动推进候选，`manual/observe/待核实` 不进候选，停滞与暂停硬门控同样遵守策略。 |
| 白天进展同步与任务实况回流 | 每 5 分钟增量扫描有更新的会话（冷却 10 分钟、每轮最多 8 个、无变化零 LLM），先把最新实况写入关联任务：最近活动时间、最新用户/助手证据、实况摘要与建议下一步；修复旧已完成任务抢占共享会话导致活跃任务收不到进展的问题，只补会话关联也会保存绑定。仅有效 `auto` 任务在老板于关联会话发新进展/让继续时，review/paused 自动回 doing 并更新下一步；有效 auto 任务证据明确时才同步状态与下一步，但自动完成只置「待验收」、绝不自动标 done；`manual`/`observe` 只更新实况、最新用户/助手事实与指纹表，不改状态/下一步、不写待重放，pinnedFields 锁定的 status/nextStep 不覆盖，只提示冲突。同一会话显式关联多个未完成任务时，只把实况广播给所有关联任务并标记“看板待核实：同一会话关联多个活跃任务”，不猜归属、不自动改任一任务；无歧义的单一任务正常自动回流。另新增近实时实况层：engine tick 每 60 秒做一次无 LLM 的确定性同步，关联会话里的用户新消息/助手活动不等摘要冷却就写入任务；用户 30 分钟内、助手 15 分钟内的活动视为正在处理，不自动催。 |
| 新会话发现与漏读防护 | 每 5 分钟跨 DSH 全部工作区、opencode、Hermes 扫描今日新建、改名、新消息/新活动和刚完成的会话，以日志真实事件时间和消息数为准（文件 mtime 变化不算）；把会话证据、未关联任务和读不到的源（盲区）作为固定输入交给管家并写入审计，未关联任务逐项要求说明立卡/并入/不立卡原因。核实不立卡的会话可用 `dazongguan_task action=no_card` 登记原因（进审计，不再每小时重复催）；日志没有收尾记录的强制停止会话标为「未收尾/可能已中断」而非进行中。同目录新会话不再被并入旧任务；旧会话和超过 24 小时的旧结果不重复上报。任务可通过 `sessionId`/`sessionIds` 绑定原会话。 |
| 真实执行健康 | 每次心跳附管家会话真实执行统计：最近 72 小时与今日的成功/失败轮次、失败率、失败原因、最近一次失败，以及调度触发次数和系统失败审计；调度器跑过不等于执行成功，自评必须引用真实数字。 |
| 每晚维护与任务盘点 | 默认 04:00 在后台单飞依次做「增量了解你 → 经验复盘 → 主动建议评审」，无新数据跳过；失败/超时在 8 小时补跑窗口内退避重试；主动建议阶段把截断/不可解析输出记为失败（不写成功缓存），下次维护会重跑。03:00 左右做每晚任务状态盘点，核对全部未归档任务、纠正错位并找回漏项，盘点期间冻结自动推进。 |
| 新 Agent 首次自读接入 + WorkBuddy 派活 | 不为新 agent 写私有本地读取器，项目更轻。agent-mesh 出现尚无归口的新 agent 时，`dazongguan_dispatch action=agents` 会给出通用“首次自读”提示词，由大总管用现有 `dazongguan_dispatch`（`newSession:true`）发一次，让该 agent 只读查看自己的历史会话/任务与定时提醒，返回 `tasks / reminders / notes`；大总管自己归类、去重、建卡并绑定真实 sessionId，后续跟踪、派活、续聊、推进全部经 agent-mesh（`workbuddy-desktop` 推荐 / `workbuddy` CLI，运行中/空闲可见）。内建 DSH/opencode/Hermes 始终视为已接入；已有带会话绑定任务（含已归档历史任务）的 agent 不重复提示首次接入；引导里的 agent id/cwd 做单行清理。首次自检只读、不改数据、不发消息、不授权；读不到的写 notes 不编造；定时提醒只在自检结果只读展示，不改不混入日程。Hermes 读取统一优先迁移后的 `D:/hermes/state.db`（兼容旧位置与 `DZG_HERMES_DB`）。 |
| agent-mesh 通用会话观测层接入 | 不为其他助手写私有本地读取器：经 agent-mesh 只读观测层（contract v1）统一读取非本地助手（WorkBuddy 桌面/CLI、Antigravity CLI/桌面等）的会话列表、面向用户可见消息、等待状态、归档/删除标志与只读提醒。DSH/opencode/Hermes 仍走原本地读取器（能力不变、不重复）；mesh 来源自动进入今日发现、了解你、看板实况（60 秒层 + 显式绑定任务跨窗口刷新，识别运行中/等待中/已完成/失败；遵守 advancePolicy/pinnedFields，不代授权）、归档收尾与 status/E6 只读提醒（名称/启用中/下次时间，不改不建不停不删）。单个助手不支持/失败或 mesh 不可用只记盲区，不影响本地三源；测试用 `DZG_MESH_DISABLED=1` 隔离。 |
| 多 agent 派活 | 通过 `dazongguan_dispatch` 派给 DSH / opencode / Hermes / WorkBuddy 桌面与 CLI / Antigravity（CLI 与桌面）；同一任务必须回原负责 agent 的原会话续接：带 `existingTaskId` 时自动沿用任务记录的原会话，传错 session 或改派其他 agent 会被拒绝；DSH 不带 session 默认拒绝并可用 `action=sessions agent=dsh` 从了解你索引查近期会话（含「大总管开发和维护」等原维护会话；已归档会话不显示）；确需新开会话必须显式 `newSession:true` + `cwd` 并附交接总结/目录/文档；回复明确区分「已续接原会话」与「⚠ 新建会话（不是续接）」。支持关联已有看板任务并自动跟踪结果，不重复建卡；显式 `newSession:true` 新开会话的 id 由任务跟踪自动回写（DSH headless 按派活时间+cwd+首条消息 hash 从会话日志认领），写回 `dispatchSession` 并清 `pendingSessionBind`，审计 `dispatch_session_bound`。agent-mesh 0.3.0+ 网关下，`action=sessions agent=dsh` 优先使用其原生 DSH 会话列表（优先原生列表并自动剔除 mnemon 内部运行会话，不足 12 条时用了解你索引补足；旧网关直接回退了解你索引）；新增 `action=cancel taskId=...` 可取消 agent-mesh 自己启动的本地 headless 运行任务（只支持 hermes/codex/antigravity CLI/dsh headless 子进程任务；桌面 IPC/opencode/antigravity-desktop 不可取消），成功会同步本地看板活动卡为 waiting 并停止跟踪/通知；旧网关明确返回不支持。 |
| 关注与主动建议 | 独立关注页配置话题、来源、值得说的条件与频率；到点生成查看任务并回写结果。每轮与 DSH 日程同主题对账：两边都启用时提示重复并建议保留 DSH 日程，DSH 日程消失/过期时自动同步暂停关注，关注已停而日程仍启用时反向提示。值得做的事进入主动建议评审，可选「先提一嘴 / 主动调研 / 主动做」三档主动程度；外部副作用仍需你确认。评审调用走最低推理档，输出预算不足/空截断时自动升档重试一次；仍无有效输出会明确报错并在维护中重试，不再把失败缓存成“没有新建议”。 |
| 失败告警与收件箱整理 | 任意 agent 在 30 分钟内出现 ≥3 个唯一会话失败/异常结束，按 agent 各自聚合为一条高优先级告警（绕过逐条噪声过滤，每 agent 30 分钟冷却）；已投递 24 小时仍未确认的旧事件自动归档；关注查看任务超过 24 小时未回写提醒一次。 |
| 会话续接与轮换 | 上下文压力到阈值或手动请求时，在旧会话空闲后新建「大总管」会话：先投递上岗提示、成功后再切换，旧会话归档不删除，未读事件与任务继续；重启后能恢复中断的接管。 |
| 经验学习（shared-memory） | 可复用的工作方法写入 shared-memory（默认只写个人/本机库）；任务状态、用户习惯、凭据和隐私只留在大总管内部。低置信度与退役经验不注入，每个任务最多 1 条经验卡；shared-memory 不可用时内部经验卡仍可工作。 |
| 数据备份与按类别还原 | 默认关闭，打开后立即首次全量、之后每日增量；1 MiB 内容块去重、SQLite 用 `VACUUM INTO` 做一致快照，凭证随备份保存在仅当前 Windows 用户可读的目录。Hermes 备份/还原与读取器共用同一路径规则（优先迁移后的 `D:/hermes/state.db`，兼容旧 `LOCALAPPDATA/hermes` 与 `DZG_HERMES_DB`），包含 `state.db` 与 `SOUL.md`；还原助手环境同样携带解析后的路径。可按「大总管数据 / DSH / opencode / Hermes / Mnemon」勾选一键还原：先做现网安全备份，独立助手结束 DSH 进程树后写回并校验，失败自动回滚；仅桌面版支持自动重启。旧备份永不自动删除。 |
| 双语面板 | 设置页包含任务、了解你、关注、触发规则、运行日志与设置；提供每晚维护、进展同步状态、主动建议、Agent 数据备份（进度/占用/还原）等卡片，后台任务运行时自动刷新状态。 |

| 清单与卡片回复 | 正式汇报默认用「一句话结论 + 重点卡片 + 简短清单」：等你决定、异常等关键项用 `dzg-card` 围栏，由 DSH 对话界面渲染为带状态色条、标签、可点击选项按钮（点击直接更新对应任务状态，不发消息、不耗 token）的卡片；其余状态用短清单一行带过，大段表格与完整明细留在任务面板。首次「了解你」报告同样用卡片 + 清单；简单闲聊保持短回复，用户明确要求对比表时才输出表格。 |

## 派活规则

同一条任务或项目必须**回到原负责 agent 的原会话续接**：先查 `dazongguan_dispatch action=agents` 看任务归口，再用 `dazongguan_dispatch action=sessions agent=<agent>` 核对原会话（DSH 在 agent-mesh 0.3.0+ 走原生会话列表，旧网关自动回退了解你会话索引列出近期会话标题/工作区/id）；带 `existingTaskId` 发送时工具会自动沿用任务记录里的原会话（`dispatchSession`/`sessionId`/`sessionIds`/`sessionKeys`），无需手抄。传错 session 或把已有任务改派给别的 agent 会被拒绝；**DSH 不带 session 默认拒绝**（否则会新建一个不在原会话里的 headless 会话）。只有原会话确实过长/不可用，或用户明确要求换人时才调整：原会话过长也留在同一 agent，并显式传 `newSession:true` + `cwd`，在消息里写清任务总结、项目目录、已有文档与验收标准；全新任务才按能力匹配选择 agent。工具回复若出现「⚠ 新建会话（不是续接）」，必须核对是否派错。

## 安装与运行要求

- 在 DSH 插件管理 / 插件市场搜索安装，或直接安装：
  - `dsh plugin --profile <profile> add dsh-dazongguan`
  - `dsh plugin --profile <profile> add github:tanson515/dsh-dazongguan`
- 随包依赖 `@tanson515/agent-mesh`（`^0.2.2 || ^0.3.0`，多 agent 派活；0.3.0 起声明兼容 DSH 0.4 并提供原生 DSH 会话列表与运行任务取消，旧 0.2.2 网关仍兼容）与 `dsh-shared-memory`（`^1.4.0`，经验共享），安装大总管时一并装下并自动管理版本：未装则装自带版、偏旧则更新、更新或相同则沿用用户版本、用户明确停用则尊重；缺失时对应能力降级，不影响任务看板与巡检等核心功能。
- 运行环境：DSH **0.3.0-rc.1 及以上**（`engines.dsh >=0.3.0-rc.1 <0.5.0-0`，兼容 DSH 0.3.x 与 0.4.0-rc.1+ 的 workspace v3）；Node.js ≥ 22.15；Windows DSH 桌面版支持自动还原重启，其他宿主需手动重启。
- 兼容性说明：已在 DSH 0.3.0-rc.5 与 **DSH 0.4.0-rc.2 上实机验证**（工作区 v3、原生 DSH 会话列表、取消接口、巡检与看板正常）；升级 0.4 前建议备份 `workspace.json` / `schedule.json`（0.4 会把工作区存储单向升到 v3）。
- 智能心跳（省 token）：自动心跳先做确定性硬门控（有效 auto 且非歧义任务的运行工作单、需复查的外部条件类无探针暂停；未关联新会话、异常/停滞、关注到期等直接唤醒主会话；明确等用户本人说继续/有空验收的暂停不自动催）；无硬待办时由小上下文“轻量巡检工人”判断是否值得主动推进/提醒，值得才唤醒主会话，无事静默且状态未变时不重复调模型；同一提醒 4 小时冷却（含 fallback 兜底；等待验收汇总统一走全局 `waiting_digest` 8 小时冷却）；工人异常会回退为唤醒核实，手动心跳、换会话首次巡检和运行时紧急唤醒保留完整提示。需要完全回退旧行为时设 `heartbeat.smart=false`。
- 上下文与提示词预算：主会话压力到窗口 50% 即同身份换干净会话（旧会话归档可查）；心跳只带未处理项与紧凑快照；各工具长用法/示例按需用 `dazongguan_help` 查询。

## 数据、隐私与安全

- 数据目录：`%DSH_HOME%\dazongguan\`（默认 `C:\Users\<你>\.dsh\dazongguan`），含 `settings.json`、`triggers.json`、`events.json`、`tasks.json`、`ledger.json`、`habits.json`、`dossiers.json`、`watches.json`、`suggestions.json`、`state.json`、`audit.jsonl` 等。关键数据原子替换写入，损坏 JSON 自动保留 `.corrupt-<ts>` 备份。
- 只读扫描本地未归档会话（DSH / opencode / Hermes）；新 agent 首次接入由它自己只读自检，大总管不新增本地读取器；Agent 数据备份默认关闭，只在本地保存，不上传云端、不调用 LLM。凭证作为核心文件随备份本地保存，内容不写入日志、审计或会话。
- 备份目录首次创建时用 ACL 限制为仅当前 Windows 用户可读；默认目录可在设置页修改。旧快照与对象永不自动删除。
- 一键还原只从设置页确认后触发（工具不会自动触发），且会先自动对现网做安全备份；任一步失败自动回滚。

## 工具一览

- `dazongguan_task`：任务看板增删改查、暂停/恢复条件、只读探针、完成验收与归档。
- `dazongguan_dossier`：写/读任务档案；`dazongguan_insight`：查看了解你台账；`dazongguan_work`：任务运行时工作单。
- `dazongguan_dispatch`：跨 agent 派活、续接、查询分工与结果；`dazongguan_session`：大总管会话轮换与状态。
- `dazongguan_watch` / `dazongguan_suggestions` / `dazongguan_prefs`：关注清单、主动建议、大总管设置。
- `dazongguan_reconcile`：每晚任务盘点与漏项处理；`dazongguan_backup`：备份状态/列表/立即备份。
- `dazongguan_help topic=<工具名>`：按需查看各工具完整用法；精简 schema 常驻上下文。

## 开发与测试

```powershell
pnpm install        # 渲染测试所需开发依赖：jsdom / react / react-dom
npm test            # 26 套：smoke / archived-sessions / task-runtime / nightly / session-rollover / engine / session-flow / insight / watch / sync / client-smoke / mesh / render / backup / experience / maintenance / progress / workspace-compat / cards / alerts / tool-deps / discovery / session-merge / dispatch-route / agent-onboarding / mesh-observe
```

- 项目无运行时第三方依赖（仅 Node 内置模块与 DSH 宿主服务）；随包工具自身依赖见安装说明。
- 开发调试可对本地 link 的插件热重载；详细功能与内部实现见 [docs/DETAIL.md](docs/DETAIL.md)，完整变更历史见 [CHANGELOG.md](CHANGELOG.md)。

## 面板

DSH 插件管理 → 大总管：

- **任务**：项目进度表，分组可折叠，含备注、来源徽标、负责 agent、进展/说明、时间节点与档案。
- **了解你**：用户习惯（类别、置信度、依据）、Agent 分工一览、洞察工作项。
- **关注**：话题 / 去哪里看 / 什么情况值得说 / 多久看一次，支持暂停与查看上次结果。
- **触发规则**：内置与自定义定时规则、启停与间隔。
- **运行日志**：最近审计事件。
- **设置**：总开关、模型与预算、任务卡住阈值、每晚维护卡片、Agent 数据备份与按类别一键还原。

## 版本记录

- **0.5.2（2027-01-01）**：任务页与最新功能对齐（实况层、锁定/冲突/歧义、待重放老板消息、最近活动时间与边界修复）；会话归档后自动收尾关联任务并全链路停止跟进（显式关联的全部会话归档→自动完成；pinned 状态只标待确认；人工重开/重新派活带重开快照与在途终态保护）；「值得做」恢复发现（最低推理档、4800→6400 有界重试、schema 校验与截断保留有效候选、失败不写成功缓存、旧假成功缓存失效、审计诊断）。全量 24 套 298 项测试通过；同一 opencode 会话 16 轮复审最终未发现 P0/P1/P2/P3；**2027-01-02 已获老板验收通过**。
- **0.5.1（2027-01-01）**：默认推进策略改为 `manual`（等用户手动；仅显式 `auto` 或已派活跟踪任务自动推进，`observe` 只采集实况）；新增近实时实况同步（60 秒 tick）、按会话指纹的老板新消息恢复与阻塞期间待重放消息、`pinnedFields`/歧义/并发人工改卡保护；E6 看板、E2 复查/探针/工作单与等待验收冷却统一守策略并只对有效 auto，fallback 也受 4 小时冷却；全量测试统一临时目录隔离真实用户数据；同一 opencode 会话七轮独立复审修复全部 P1/P2 后未发现阻塞问题（全量 23 套 277 项通过）。
- **0.5.0（2026-12-31）**：省 token 智能心跳（确定性硬门控 + 小上下文巡检工人；无事静默、状态未变跳过重复调用、4 小时提醒冷却、硬待办直唤醒）；巡检工人最低推理强度、3,200/4,800 有界输出重试与解析容错；心跳/工具 schema/常驻规则瘦身与 50% 上下文预算；摘要语义去重+增量更新+运行中 10 分钟去抖；经验复盘证据指纹；一次性定时任务完成后不再误报过期。实机自然心跳验证正常通知与静默路径、无兜底；优化后 7 次自然心跳 E2 相关原始 token 约 −48.8%。全量 23 套测试通过。
- **0.4.0（2026-12-30）**：派活防错派（自动沿用原会话、错误会话/跨 agent 改派拒绝、显式新开会话 id 自动回写）；支持 agent-mesh 0.3.0 原生 DSH 会话列表（过滤 mnemon 内部运行会话、本地索引补足）与 `action=cancel` 取消运行中本地 headless 派活任务；了解你会话级归并 v2（默认 shadow）；今日会话发现、跨系统对账与真实执行健康；DSH 0.4.0-rc.2 实机验证通过。全量测试 23 套。
- **0.3.0（2026-12-29）**：DSH 0.4 兼容（workspace v3 适配，`engines.dsh >=0.3.0-rc.1 <0.5.0-0`）；白天增量进展同步；任意 agent 连续会话失败聚合告警；每晚维护/洞察任务/任务盘点的失败自动退避重试与自愈；旧事件自动归档与防复活；关注查看超时提醒；报告语言与表格规范、首次使用引导、任务运行时探针、会话续接、每晚维护、备份还原等能力完善。全量测试 19 套。
- **0.2.2（2026-12-27）**：experience learning（shared-memory）、每晚维护合并、随包工具自动版本管理与缺失降级。
- **0.2.1（2026-12-26）**：无损省 token 的按需工具帮助、双语 README。
- **0.2.0（2026-12-25）**：首个公开版本：自主管家、任务看板、多 agent 派活、关注与建议、备份还原等基础能力。

完整详细变更见 [CHANGELOG.md](CHANGELOG.md)。

## 文档变更记录

- 2027-01-03 大总管接入 agent-mesh 通用会话观测层复审修复（未发版）：按 opencode 只读复审（对象 ea948d1 + agent-mesh 64035ab）修 P1：mesh 观测失败/某助手不支持只记 warnings（不进入 errors），不再阻断「了解你」/夜间维护/E5，并写 insight_source_warning 审计；P2：WorkBuddy `deleted_at=0`/`''` 视为未删除（agent-mesh 侧，恢复真实 active 会话不被误删/误归档）、会话 title/cwd 与提醒 name 两侧统一防御性脱敏、未闭合内部标签删除至末尾；P3：仅配置本地三源时不误报提醒“需更新网关”、归档 keys 30s TTL 缓存+失败缓存、agent-mesh app.asar 解析边界校验与合成夹具测试。`test/mesh-observe.mjs` 8→9 项，全量 `npm test` 26 套 320 项通过；agent-mesh 七套全过；版本仍 0.5.2 未发版、未重启 DSH。
- 2027-01-03 大总管接入 agent-mesh 通用会话观测层（未发版）：老板夜间要求推进完成大总管与 mesh 升级且原有能力不丢失。新增 `lib/mesh-observe.js`（经 agent-mesh contract v1 只读读取非本地助手：capabilities、会话、可见消息+等待状态、归档/删除、只读提醒；跳过已有本地读取器的 DSH/opencode/Hermes；防御性清洗内部标签与凭据；失败/不支持只记该来源盲区）；`lib/insight.js`/`lib/session-discovery.js`/`lib/progress.js` 接入了解你、今日发现、60 秒实况与显式绑定任务跨 10 分钟窗口刷新（`readMeshBoundSessions`）、归档收尾；`lib/engine.js` 的 E6 摘要与 `index.js` 的 `dazongguan_status` 恢复只读提醒展示；`client.js` 增加等待中状态标签与来源名；`lib/alerts.js`/`lib/tool-help.js` 同步。新增 `test/mesh-observe.mjs` 9 项（mock mesh 服务，`test/isolate-env.mjs` 默认 `DZG_MESH_DISABLED=1` 保持旧测试稳定），全量 `npm test` 26 套 320 项通过；agent-mesh 侧同步修复 WorkBuddy 5.14.3 桥兼容（app.asar 内存加载 channel-sdk 2.5.4）与带属性 `<system-reminder>` 过滤；真实环境验证 4317 观测接口、只读提醒 2 条、真实任务卡实况清洗且状态未被擅自改动；版本保持 0.5.2 未发布、不重启 DSH。依据：老板 2027-01-02 夜间指示与 `大总管接入agent-mesh通用会话观测层-设计-20270102.md`。
- 2027-01-02 opencode 复审修复同步（未发版；对象 bba5878，在新架构 3339cf9/4bf09eb 上处理）：① P2-1 Hermes 备份/还原与 `resolveHermesDbPath` 共用同一路径规则——`lib/backup.js` 的 Hermes 根目录改为解析后的库所在目录（迁移后 `D:/hermes`，兼容旧 `LOCALAPPDATA/hermes` 与 `DZG_HERMES_DB`；`DZG_HERMES_MIGRATED_DB` 可覆盖迁移默认位置用于测试/自定义安装），备份包含 `state.db` 与 `SOUL.md`；还原任务 `job.env` 携带解析后的 `DZG_HERMES_DB`，旧还原任务也按同一规则兜底；`test/backup.mjs` 增至 10 项（新增迁移路径备份/还原、旧路径兼容与还原助手环境传递回归）。② 其余 WorkBuddy 本地读取器专项（P1 不可读不致命、P2-2 标题/提醒名称脱敏、P3 测试敏感标题/只读哈希）已随 `3339cf9` 按老板确认的通用首次自读架构撤除 `lib/workbuddy.js`/`test/workbuddy.mjs` 及本地读取链路而消解；README 双语改为如实描述通用首次自读（只读、脱敏、不编造、不新增本地读取器），不再声称读取 WorkBuddy 本地库或把失败降级为本地盲区。全量 `npm test` 25 套 311 项通过；版本保持 0.5.2 未发版、不重启、不改用户数据。依据：opencode 对 `bba5878` 的只读复审与 `新Agent首次自读接入-架构调整设计-20270102.md`。
- 2027-01-02 新 Agent 首次自读接入复审修复（未发版）：按 opencode 只读复审修 P2 误报与 P3 边界——`lib/agent-onboarding.js` 预置内建来源 `dsh/opencode/hermes` 为已接入（空台账/空任务/了解你未跑也不再触发首次自检）；归档任务带真实会话绑定仍算历史归口，并修正测试旧断言；mesh 返回的 agent id/cwd/type 统一单行清理（去换行/控制字符/反引号并限长），提示词占位符改用单次正则替换（agent 名含 `{days}`/`{agent}` 不被二次替换）；`index.js` 抽出 `buildAgentsActionText` 并在 `dazongguan_dispatch action=agents` 实际复用，补真实拼接测试。`test/agent-onboarding.mjs` 6→8 项，全量 `npm test` 25 套 311 项通过；README 双语、CHANGELOG、DETAIL、内部实测报告同步；版本仍 0.5.2 未发版，不重启、不改用户数据。依据：opencode 对 `3339cf9+080a722` 的只读复审意见与 `新Agent首次自读接入-复审修复设计-20270102.md`。
- 2027-01-02 新 Agent 首次自读接入（轻量通用架构，未发版）：老板纠正“不该为每个新 agent 写私有本地读取器；只在第一次接入时让 agent 自己读自己总结，后续任务由大总管经 agent-mesh 跟踪派发推进；提示词做一份通用模板，项目更轻量”。因此撤掉 `lib/workbuddy.js`/`test/workbuddy.mjs` 及洞察/发现/实况/状态/E6 中 WorkBuddy 专属本地读取链路；保留 Hermes 迁移路径修复（移至 `lib/source-paths.js`）和 WorkBuddy 派活/忙闲标签。新增 `lib/agent-onboarding.js`：通用首次自检提示词（只读、面向用户可见文本、脱敏、tasks/reminders/notes、不编造、排除测试/归档、最多 20 项）+ `unonboardedAgents`/`buildAgentOnboardingGuide`；`dazongguan_dispatch action=agents` 仅在出现尚无归口的新 agent 时附带一次性和引导，不新增协议/调度器/观察者会话。新增 `test/agent-onboarding.mjs` 6 项并纳入 `npm test`；全量 25 套 309 项通过；版本保持 0.5.2 未发版、不重启、不改任何 agent 数据/配置。依据：老板 2027-01-02 关于通用提示词和更轻量的确认，以及 `新Agent首次自读接入-架构调整设计-20270102.md`。
- 2027-01-02 WorkBuddy 桌面任务纳入大总管 + Hermes 迁移路径修复（未发版；已由后续“新 Agent 首次自读接入（轻量通用架构）”替代，仅留历史）：老板确认「桌面任务全部纳入管理」，要求自动发现/看板实况、派活续聊、定时提醒只读展示，并顺带修 Hermes 迁移后仍读旧 C 盘的问题。新增 `lib/workbuddy.js`（只读 SQLite/JSONL、可见文本过滤与凭据脱敏、保守跳过归档/删除/后台自动化/测试标题、定时提醒只读）；`lib/insight.js`/`session-discovery.js`/`progress.js`/`sources.js` 接入 WorkBuddy 发现、归档、摘要与显式绑定任务的每分钟实况刷新（不受 10 分钟回看窗口限制），`liveTurnStateOfSession` 映射运行/结束/失败；`dazongguan_status` 与 E6 汇总追加只读提醒；`index.js`/`tool-help.js`/`dispatch-route.js` 补 `workbuddy-desktop`/`workbuddy` 派活说明与运行中/空闲展示；`lib/alerts.js`/`client.js`/提示词补来源标签。Hermes 统一走 `resolveHermesDbPath`（显式 > 环境变量 > `D:/hermes/state.db` > 旧 LOCALAPPDATA 兼容）。新增 `test/workbuddy.mjs` 9 项并纳入 `npm test`；全量 25 套 311 项通过；版本保持 0.5.2 未发版，不改 WorkBuddy 数据、不重启、不发布。依据：`需求确认-WorkBuddy任务纳管-20270102.md` 与 `WorkBuddy任务纳管-技术设计与改动计划-20270102.md`。
- 2027-01-02 对话卡片按钮改为直接改任务状态（未发版）：老板纠正按钮不应发消息浪费 token；`dzg-card` 新增 `taskId` 与结构化 `actions`（label/status/nextStep/resultSummary），点击通过插件 RPC `tasks.cardAction` 直接更新对应任务（清 pending/review/conflict、done 清 nextStep、尊重 pinnedNext 等），不发会话消息、不调用模型；旧字符串 actions 仅作建议文本不显示为按钮；新增 `lib/card-actions.js` 校验/补丁与 store 级测试，同步提示词、README 与测试。依据：老板反馈与 `对话卡片按钮直接改任务状态-设计-20270102.md`。
- 2027-01-02 对话卡片选项升级为真可点击发送（未发版）：老板指出“我想要可以点击啊，点击会方便很多啊”；`DzgCardFence` 接收会话 `sessionId`，`actions` 改为真实按钮并通过当前会话官方 `conversation.send` 直接发送选项文字；发送中/已发送禁用按钮、失败显示错误可重试；客户端插件 `inject` 增加 `sessions`；同步提示词、双语 README 与测试。依据：老板反馈与 `对话卡片选项可点击发送-设计-20270102.md`。
- 2027-01-02 对话卡片选项假按钮修复（未发版）：明确 `dzg-card` 的 `actions` 只是建议回复文字、不是可点击按钮；卡片渲染改为纯文本“可直接回复：…”并移除胶囊底色/边框，提示词与双语 README 同步说明；修复截图反馈“等你决定”选项看起来可点但点击无反应。依据：老板反馈与 `对话卡片选项按钮假可点击修复-设计-20270102.md`。
- 2027-01-02 0.5.2 验收收尾：补记老板 2027-01-02 04:16 明确验收通过大总管 0.5.2（原话「大总管 0.5.2 ok了」）；更新 0.5.2 版本亮点验收状态与发布验证中的商城 PR #28865 合并状态（2027-01-02 00:24 +08 合并，上游条目描述已是 0.5.2；线上目录 version 字段仍缓存 0.5.1 属上游刷新延迟）；新增内部验收收尾记录。原因：验收收尾核对发现文档缺老板验收结论且商城状态仍写“待合并”；只补文档与发布状态，不改功能、不发新版。
- 2027-01-01 0.5.2 发布验证：npm `dsh-dazongguan@0.5.2` 已是 `latest`（shasum `a6e35d1c0f47ec28f2fa84a53342c2dc77e2d344`，51 files / 504.5 kB，tarball 已下载核验）；GitHub Release v0.5.2 双语已发；商城 PR #28865 检查全绿 clean，已于 2027-01-02 00:24 +08 由维护者合并（merge commit `7e9456a`，上游条目中英文描述已为 0.5.2）；本地 link 热重载 applied，真实运行 `lastRunOk=true`、0 错误。
- 2027-01-01 发布 0.5.2（升版依据：0.5.1 已在 npm/GitHub/商城发布，0.5.1 之后的页面实况对齐、归档会话收尾与「值得做」修复需要新版本承载）：package.json/package-lock 升到 0.5.2，更新最新发布链接与 0.5.2 版本亮点，CHANGELOG 将未发版条目归入 0.5.2；全量 24 套 298 项通过。
- 2027-01-01 归档重开快照边界修正（opencode 第十三轮 P2，未发版）：只有任务当前确实处于归档关闭/待确认状态时才写 override/快照；已重开任务后续工作期间改状态不再刷新/扩大快照；快照失效且全归档窗口拦截重新派活；取消终态清 `pendingSessionBind`；派活短锁容忍时钟回拨；发送成功但本地写回失败清短锁并明确提示。归档回归 21 项。依据：`opencode第十三轮复核-20270101.md`。
- 2027-01-01 归档收尾与发现修复再补齐（opencode 第十二轮 3 个 P2 + P3，未发版）：override 增加重开会话快照生命周期（新会话绑定并归档后重新收尾）；派活路由校验前置、发送短锁 5 分钟且成功后才写 override/审计、失败清锁；pendingSessionBind 终态清理；同状态人工重开/审计/summary 清理；discovery 保留截断有效候选对抗次轮空/非法输出，evidence 空容器无效。归档回归现 21 项。依据：`opencode第十二轮复核-20270101.md`。
- 2027-01-01 归档会话收尾与发现修复补齐（opencode 第十一轮 P2/P3，未发版）：`existingTaskId` 派活守卫（已结案拒绝先显式重开、开放全归档任务派活即重开、在途派活不被对账关闭）；discovery 增加 schema 校验，截断部分候选也升档重试并记录 `truncated:true`；pinned 已 done/解锁摘要/pendingConfirm 清理与任务页待确认徽标；夜间盘点与关注查重过滤关闭任务。新增回归共 18 项。依据：`opencode第十一轮复核-20270101.md`。
- 2027-01-01 归档会话收尾与「值得做」修复（未发版）：任务关联会话全部归档后自动结案并停全链路跟进，尊重 pinned 状态与人工重开；「值得做」改最低推理档 + 4800/6400 有界重试，截断/空输出不再静默成功，旧假成功缓存失效。同步任务看板/主动建议/每晚维护能力说明与测试清单（24 套）。依据：老板反馈、opencode 第十轮排查报告与设计文档。
- 2027-01-01 页面与最新功能对齐（未发版）：任务页补实况层、锁定字段/锁定冲突、共享会话歧义、待重放老板消息与最近活动时间展示；更新任务页/策略下拉/E2 触发说明；同步任务看板功能描述与渲染断言；并按 opencode 第八轮 bug 审查修补异常/秒级时间戳、未来时间、空冲突、空白实况回退、done 过期回合状态、长文本换行与 E2 复查块文案，render 补边界断言。依据：后端 overview 已返回相关字段、老板提问页面与最新功能是否匹配、页面与最新功能对齐设计及第八轮只读 bug 审查报告。
- 2027-01-01 0.5.1 发布验证：npm `dsh-dazongguan@0.5.1` 已是 `latest`（shasum `791b141f60d2e349f733218209e791316c24f8e6`，50 files / 485.6 kB，下载 tarball 已核验）；GitHub Release v0.5.1 双语已发；商城 PR #28690 检查全绿待上游合并；本地仓库 0.5.1 已热重载。依据：npm/GitHub/商城发布记录与测试结果。
- 2027-01-01 发布 0.5.1（升版依据：`0.5.0` 已于 2026-12-31 发布到 npm/GitHub/商城，后续默认 manual 策略、实况回流与七轮复审修复需要新版本承载）：更新 package.json/package-lock 到 0.5.1，更新最新发布链接与版本亮点，CHANGELOG 将未发版条目归档为 `0.5.1（2027-01-01）`。
- 2026-12-31 opencode 第六轮复审修复同步（未发版）：修复任务工具显式改状态/下一步/策略时消费 pending 的存储层删除（`persistTaskUpdate` + `pendingOwnerClearPatch`），真实 store 回归通过；无用户时间戳 + map 旧指纹差异保守不重开；pending 文案取真实 owner 会话；DETAIL 旧历史记录加策略门控注记；真实环境全量 23 套 277 项通过。依据：`opencode第六轮复审-20261231.md`。
- 2026-12-31 opencode 第五轮复审修复同步（未发版）：真实 `pinnedFields:[]` 解锁保留 pending；opencode/Hermes 读取器补真实消息时间戳并加无时间戳时间上界；manual/observe 摘要与歧义广播消费 pending 指纹；tool-help 限定仅有效 auto 自动恢复；真实环境全量 23 套 277 项通过。依据：`opencode第五轮复审-20261231.md`。
- 2026-12-31 opencode 第四轮复审修复同步（未发版）：修正人工改卡消费 pending + 时间戳保护、摘要多会话按指纹表判定、pending 捕获时间/实际会话键、opencode/Hermes 无时间戳锚点、策略 RPC/insight setStatus 清理 pending，并明确 `manual`/`observe` 只更新实况不改状态/下一步；真实环境全量 23 套 275 项通过。依据：`opencode第四轮复审-20261231.md`。
- 2026-12-31 opencode 第三轮复审修复同步（未发版）：说明摘要/实时指纹表同步、无 map 多会话防误判、人工改卡清理 pending 与陈旧 pending 丢弃、dispatch 404 并发人工改卡保护、阻塞 pending 不重复审计、runtime 冲突卫生；真实环境全量 23 套 273 项通过且 fs 钩子测试零真实会话数据访问。依据：`opencode第三轮复审-20261231.md`。
- 2026-12-31 opencode 第二轮复审修复同步（未发版）：说明阻塞解除后自动重放待处理老板消息、派活跟踪遵守歧义/nextStep 锁定且事实写入不刷 updatedAt、运行时保留 pinned nextStep、多会话按会话记录用户指纹、全部测试统一临时目录隔离并支持 `DZG_OPENCODE_DB/DZG_HERMES_DB`、到期工时单排除归档/完成/锁定任务；同步 client.js 与 DETAIL。依据：`opencode第二轮复审-20261231.md` 与老板复审要求。
- 2026-12-31 opencode 独立审查修复同步（未发版）：更新自动巡检/看板提醒口径为仅有效 `auto` 且非歧义任务，明确 `manual` 不自动复查、`observe` 不提醒、等待验收汇总统一走全局 `waiting_digest` 冷却；补充 fallback 冷却、帮助文本 `defaultAdvancePolicy`、元数据与文档描述。新增 engine/progress/task-runtime/insight/smoke 回归；真实环境全量 23 套 267 项断言通过。依据：opencode 独立审查报告（`opencode独立审查-20261231.md`）与修复方案。
- 2026-12-31 二次自检补齐只观察任务的档案调研过滤（`dossierPending` 不再为 observe 任务发 `[任务调研]` 系统消息），并清理 CHANGELOG 中旧的“默认 auto”矛盾描述；engine 断言与全量 23 套通过。依据：只观察任务不应触发任何自动提醒/调研消息，文档口径需与默认 manual 一致。
- 2026-12-31 自检补齐手动/只观察任务在自动探针、已排队工作单、盘点疑点硬唤醒与全局 [新结果] 投递上的策略过滤（均只对有效 auto 且非歧义任务自动执行/提醒）；task-runtime 10 项、engine 58 项，全量 23 套通过。依据：默认 manual 后必须让所有自动执行链路一致遵守任务策略，避免 observe/manual 仍被后台探针或通知打扰。
- 2026-12-31：按老板“开干”确认调整默认推进方式：未显式设置的任务默认 manual（等用户手动，只更新实况不自动推），仅显式 advancePolicy=auto 或 source=dispatch 的任务自动推进；新增设置 tasks.defaultAdvancePolicy（默认 manual）与设置页“任务默认推进方式”下拉、任务行单任务策略下拉（tasks.policy RPC）、dazongguan_prefs defaultAdvancePolicy。依据：用户通常自己主动去各 agent 会话推进任务，大总管应默认观察与等待，不抢着推进。
- 2026-12-31：新增近实时实况同步（tick 60 秒无 LLM 确定性事实采集）、任务级推进策略 advancePolicy（auto/manual/observe）与确定性分类门控（owner_active/agent_active/auto_candidate/waiting_owner/manual_wait/observe/needs_review）；progress 24 项、engine 58 项，全量 23 套通过。依据：老板确认按“用户主动推进为主、大总管及时判断该自动推还是等用户”的方向改造。
- 2026-12-31：自检补齐多活跃任务共享同一会话的歧义保护（只广播实况不猜归属）、进行中优先展示 doing、waiting 老板新消息恢复 doing、洞察改状态同步 statusChangedAt 与解锁清冲突；progress 测试 22 项。依据：上线后实机发现 3651/823 共享同一维护会话，旧逻辑只给一张卡回流并可能误判归属。
- 2026-12-31：补充任务实况回流与自动推进：任务实况层、老板新消息自动恢复 doing 与更新下一步、pinnedFields 锁定保护、心跳简报真实最近活动/实况与任务级证据冷却、等待验收任务改为早晚汇总不再小时提醒、owner 换会话继承任务关联。依据：老板确认三条策略并要求把真实进展同步到任务状态。
- 2026-12-31：补充 0.5.0 发布验证（npm 正式 latest、shasum/integrity/50 files、GitHub Release、全量测试通过）以及商城条目更新状态。依据：npm 与 GitHub 发布完成、tarball 已下载核验。
- 2026-12-31：发布 0.5.0，更新版本记录与公开更新说明，汇总省 token 智能心跳、巡检/摘要健壮性、后台摘要去重与定时提醒修正的成果与实测数据（不含内部会话/任务细节）。
- 2026-12-30：补充进展同步对运行中 DSH 会话的摘要去抖（仅助手中间输出/工具调用变化时最多每 10 分钟重摘要一次；新用户消息、回合结束/失败立即摘要；延后会话保留游标不丢）。依据：落实省 token 设计中剩余的运行中会话去抖项，同时保持看板进展最终一致。
- 2026-12-30：补充智能心跳（硬门控 + 小上下文轻量巡检工人 + 状态未变零调用 + 提醒冷却）、50% 上下文预算与按需工具说明/摘要去重说明；测试计数 engine 57、experience 10、progress 17、dispatch-route 10。依据：用户批准按省 token 研究设计实施，并要求不能丢掉主动推动任务的能力。
- 2026-12-30：更新 0.4.0 发布信息、实机兼容性说明与版本记录；同步整理 CHANGELOG/DETAIL 的公开表述（去除内部称呼/路径）。依据：DSH 0.4.0-rc.2 实机验收通过并发布 0.4.0。
- 2026-12-30：原生 DSH 会话列表上线实测发现会混入 mnemon-run-v1-* 等内部运行会话并挤掉真正的原会话，补充说明 `action=sessions agent=dsh` 取原生前 50 条后剔除 mnemon 内部运行/评审/任务会话，并用了解你索引补足最多 12 条。依据：重启用 0.3.0 网关实测原生列表出现多条 Mnemon skill review 内部会话且挤掉了较早的真实会话。

- 2026-12-29：补充支持 agent-mesh 0.3.0 新特性（`action=sessions agent=dsh` 优先原生列表、旧网关回退；新增 `action=cancel` 取消运行中本地 headless 派活任务并同步看板/跟踪；依赖范围改为 `^0.2.2 || ^0.3.0`）；更新测试计数为 dispatch-route 9 项、engine 56 项。依据：agent-mesh 维护会话已将上游升级到 0.3.0（`237c02f`/`069b5e2`，DSH 0.4 兼容声明+原生接口），用户指示大总管继续升级消费该特性。
- 2026-12-29：补充 `action=sessions agent=dsh` 过滤已归档会话说明；记录三条历史误开会话已通过宿主 `workspaceRegistry.archiveSession` 归档（日志保留未删除）。依据：用户确认「3. 归档即可」。
- 2026-12-29：补充显式新开会话 id 自动回写说明（`pendingSessionBind` → 跟踪识别 mesh `result.sessionId` 或 DSH 会话日志时间/cwd/首条消息 hash → 写回 `dispatchSession`、`continued` 并记 `dispatch_session_bound`）；测试更新 dispatch-route 8 项/engine 55 项。依据：用户确认第 2 点需要自动回写新会话 id。
- 2026-12-29：补充 `action=agents` 注入的派活规则与防错派说明同步（自动沿用原会话、DSH 从了解你索引查近期会话、必须显式 `newSession:true`+`cwd` 才新开、回复明确区分续接/新建），并在 `test/dispatch-route.mjs` 加校验。依据：派活防错收尾时发现 agent 目录内仍留有“不带 session 新建会话”的旧指引，会误导大总管。
- 2026-12-29：补充派活防错派规则（existingTaskId 自动沿用原会话、传错 session/跨 agent 改派拒绝、DSH 不带 session 默认拒绝并在 action=sessions 从了解你索引列近期会话、显式 newSession:true+cwd 才新开、回复明确区分续接/新建）；测试数量更新为 23 套。依据：12-29 17:47–17:57 大总管漏传 session 连续误开 DSH 临时会话事故复盘。
- 2026-12-29：补充了解你 shadow→on 安全切换（认领影子预览新项/刷新，progress 更新优先）、归档清键、progress 不再把新会话塞回无依据旧项/标题匹配任务去重/冻结保护说明，并同步自检回归数量（session-merge 9 项、progress 16 项）。依据：全面自检发现并修复影子切换漏项、归档全量重算、progress 兼容绑定与重复建卡问题。
- 2026-12-29：补充「了解你」会话级归并说明（schema v2 归属、legacy/frozen 旧项只读、任务复用去重与不自动 done、影子模式默认及回退开关）；测试数量更新为 22 套。依据：用户确认「可以按推荐来」会话级改造方案。
- 2026-12-29：补充未收尾/强制停止会话的状态口径（无 turn/end 显示「未收尾/可能已中断」）与核实不立卡登记（`dazongguan_task action=no_card`，原因入审计，不再每小时重复催）。依据：运行中复查发现误开临时会话被显示为进行中并反复列为未关联。
- 2026-12-29：大总管正式回复版式改为清单 + 卡片（`dzg-card` 真卡片围栏 + 简短清单），首次「了解你」报告同步改版；补充对应能力说明与测试数量 20 套。依据：用户反馈大总管回复大表格不好看，希望改成清单或卡片回复；经确认采用「先清单、再真卡片」并覆盖所有正式回复与首次了解报告。
- 2026-12-29：补充未发版修复说明：跨全部工作区的今日新会话/变更会话强制发现（真实事件时间、审计、盲区、固定输入）、同目录新会话不再并入旧任务、关注与 DSH 日程对账、真实执行健康、旧结果 24 小时防重报；测试套件增至 21 套。本说明不代表已发布新版本。
- 2026-12-29：重写面向用户的中英文 README，去掉内部称呼、对话式调试流水账与开发代号，集中说明能力、安装、数据安全与 0.3.0 发布信息；同步 DSH 0.4 兼容说明。依据：用户反馈公开 README 中出现大量内部称呼与过程记录，不适合作为 GitHub / npm / 插件市场的对外说明；本次随 0.3.0 发布整理。
