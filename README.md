# 大总管 · dsh-dazongguan

**简体中文** | [English](README.en.md)

> 最新发布：**v0.3.0**（2026-12-29）· [GitHub Release](https://github.com/tanson515/dsh-dazongguan/releases/tag/v0.3.0) · [npm dsh-dazongguan@0.3.0](https://www.npmjs.com/package/dsh-dazongguan/v/0.3.0)

> **DSH Butler** turns DSH into a Jarvis-style autonomous agent that manages other agents and their work. [Read the English README →](README.en.md)

**大总管（DSH Butler）** 是面向 DeepSeek Harness（DSH）的开源自主管家与多 agent 调度插件。它把本机的 DSH、opencode、Hermes、Antigravity 等 agent 统一管起来：了解你的工作习惯与分工，按节奏自动巡检、派活、续接、跟进与验收，用任务看板、项目进度和任务档案让工作持续向前。它负责协调、组织和核实，具体执行仍交给各个 agent。

## 主要能力

| 能力 | 说明 |
| --- | --- |
| 任务看板与项目进度 | 按进行中 / 等你决定 / 已暂停 / 待你验收 / 待办 / 已完成分组，可展开收起；每条显示备注、来源、负责 agent、进展、下一步、时间节点与档案。已完成可单条或批量归档（保留数据）。 |
| 任务档案与「了解你」 | 从本地未归档会话增量提炼工作项、长期习惯和 agent 分工；任务档案记录初衷、需求、设计、变动、完成标准与出处。状态与下一步以任务看板为准。 |
| 自动巡检与推进 | 心跳巡检每小时复查暂停任务、提醒卡住或到期的任务；任务运行时用白名单只读探针（Python 模块 / 本机 HTTP/TCP / 文件 / 人工核查）判定恢复条件，满足就恢复任务并派发工作单；有工作单或待办到期时立即唤醒，不等整点。 |
| 白天进展同步 | 每 5 分钟增量扫描有更新的会话（冷却 10 分钟、每轮最多 8 个、无变化零 LLM），把进展、状态和下一步同步到任务看板；自动完成只置「待验收」、绝不自动标完成，不改暂停、已验收或人工改过的状态。 |
| 每晚维护与任务盘点 | 默认 04:00 在后台单飞依次做「增量了解你 → 经验复盘 → 主动建议评审」，无新数据跳过；失败/超时在 8 小时补跑窗口内退避重试。03:00 左右做每晚任务状态盘点，核对全部未归档任务、纠正错位并找回漏项，盘点期间冻结自动推进。 |
| 多 agent 派活 | 通过 `dazongguan_dispatch` 派给 DSH / opencode / Hermes / Antigravity（CLI 与桌面）；同一任务优先回原负责 agent 的原会话续接，支持关联已有看板任务并自动跟踪结果，不重复建卡。 |
| 关注与主动建议 | 独立关注页配置话题、来源、值得说的条件与频率；到点生成查看任务并回写结果。值得做的事进入主动建议评审，可选「先提一嘴 / 主动调研 / 主动做」三档主动程度；外部副作用仍需你确认。 |
| 失败告警与收件箱整理 | 任意 agent 在 30 分钟内出现 ≥3 个唯一会话失败/异常结束，按 agent 各自聚合为一条高优先级告警（绕过逐条噪声过滤，每 agent 30 分钟冷却）；已投递 24 小时仍未确认的旧事件自动归档；关注查看任务超过 24 小时未回写提醒一次。 |
| 会话续接与轮换 | 上下文压力到阈值或手动请求时，在旧会话空闲后新建「大总管」会话：先投递上岗提示、成功后再切换，旧会话归档不删除，未读事件与任务继续；重启后能恢复中断的接管。 |
| 经验学习（shared-memory） | 可复用的工作方法写入 shared-memory（默认只写个人/本机库）；任务状态、用户习惯、凭据和隐私只留在大总管内部。低置信度与退役经验不注入，每个任务最多 1 条经验卡；shared-memory 不可用时内部经验卡仍可工作。 |
| 数据备份与按类别还原 | 默认关闭，打开后立即首次全量、之后每日增量；1 MiB 内容块去重、SQLite 用 `VACUUM INTO` 做一致快照，凭证随备份保存在仅当前 Windows 用户可读的目录。可按「大总管数据 / DSH / opencode / Hermes / Mnemon」勾选一键还原：先做现网安全备份，独立助手结束 DSH 进程树后写回并校验，失败自动回滚；仅桌面版支持自动重启。旧备份永不自动删除。 |
| 双语面板 | 设置页包含任务、了解你、关注、触发规则、运行日志与设置；提供每晚维护、进展同步状态、主动建议、Agent 数据备份（进度/占用/还原）等卡片，后台任务运行时自动刷新状态。 |

| 清单与卡片回复 | 正式汇报默认用「一句话结论 + 重点卡片 + 简短清单」：等你决定、异常等关键项用 `dzg-card` 围栏，由 DSH 对话界面渲染为带状态色条、标签、选项胶囊的卡片；其余状态用短清单一行带过，大段表格与完整明细留在任务面板。首次「了解你」报告同样用卡片 + 清单；简单闲聊保持短回复，用户明确要求对比表时才输出表格。 |

## 派活规则

同一条任务或项目优先**回到原负责 agent 的原会话续接**（先查 `dazongguan_dispatch action=agents` 看任务归口，发送时带 `session`）。不要仅因为“是开发工作”就改派其他 agent；只有原会话确实过长/不可用，或用户明确要求换人时才调整。原会话过长时也留在同一 agent：新建会话，并在消息里写清任务总结、项目目录、已有文档与验收标准。全新任务才按能力匹配选择 agent。

## 安装与运行要求

- 在 DSH 插件管理 / 插件市场搜索安装，或直接安装：
  - `dsh plugin --profile <profile> add dsh-dazongguan`
  - `dsh plugin --profile <profile> add github:tanson515/dsh-dazongguan`
- 随包依赖 `@tanson515/agent-mesh`（`^0.2.2`，多 agent 派活）与 `dsh-shared-memory`（`^1.4.0`，经验共享），安装大总管时一并装下并自动管理版本：未装则装自带版、偏旧则更新、更新或相同则沿用用户版本、用户明确停用则尊重；缺失时对应能力降级，不影响任务看板与巡检等核心功能。
- 运行环境：DSH **0.3.0-rc.1 及以上**（`engines.dsh >=0.3.0-rc.1 <0.5.0-0`，兼容 DSH 0.3.x 与 0.4.0-rc.1+ 的 workspace v3）；Node.js ≥ 22.15；Windows DSH 桌面版支持自动还原重启，其他宿主需手动重启。
- 兼容性说明：已在 DSH 0.3.0-rc.5 上实测；0.4 适配基于官方类型、源码与升级指南并用 0.4 形状的测试夹具覆盖，升级 0.4 前建议备份 `workspace.json` / `schedule.json`（0.4 会把工作区存储单向升到 v3）。

## 数据、隐私与安全

- 数据目录：`%DSH_HOME%\dazongguan\`（默认 `C:\Users\<你>\.dsh\dazongguan`），含 `settings.json`、`triggers.json`、`events.json`、`tasks.json`、`ledger.json`、`habits.json`、`dossiers.json`、`watches.json`、`suggestions.json`、`state.json`、`audit.jsonl` 等。关键数据原子替换写入，损坏 JSON 自动保留 `.corrupt-<ts>` 备份。
- 只读扫描本地未归档会话（DSH / opencode / Hermes）；Agent 数据备份默认关闭，只在本地保存，不上传云端、不调用 LLM。凭证作为核心文件随备份本地保存，内容不写入日志、审计或会话。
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
npm test            # 20 套：smoke / task-runtime / nightly / session-rollover / engine / session-flow / insight / watch / sync / client-smoke / mesh / render / backup / experience / maintenance / progress / workspace-compat / cards / alerts / tool-deps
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

- **0.3.0（2026-12-29）**：DSH 0.4 兼容（workspace v3 适配，`engines.dsh >=0.3.0-rc.1 <0.5.0-0`）；白天增量进展同步；任意 agent 连续会话失败聚合告警；每晚维护/洞察任务/任务盘点的失败自动退避重试与自愈；旧事件自动归档与防复活；关注查看超时提醒；报告语言与表格规范、首次使用引导、任务运行时探针、会话续接、每晚维护、备份还原等能力完善。全量测试 19 套。
- **0.2.2（2026-12-27）**：experience learning（shared-memory）、每晚维护合并、随包工具自动版本管理与缺失降级。
- **0.2.1（2026-12-26）**：无损省 token 的按需工具帮助、双语 README。
- **0.2.0（2026-12-25）**：首个公开版本：自主管家、任务看板、多 agent 派活、关注与建议、备份还原等基础能力。

完整详细变更见 [CHANGELOG.md](CHANGELOG.md)。

## 文档变更记录

- 2026-12-29：大总管正式回复版式改为清单 + 卡片（`dzg-card` 真卡片围栏 + 简短清单），首次「了解你」报告同步改版；补充对应能力说明与测试数量 20 套。依据：用户反馈大总管回复大表格不好看，希望改成清单或卡片回复；经确认采用「先清单、再真卡片」并覆盖所有正式回复与首次了解报告。
- 2026-12-29：重写面向用户的中英文 README，去掉内部称呼、对话式调试流水账与开发代号，集中说明能力、安装、数据安全与 0.3.0 发布信息；同步 DSH 0.4 兼容说明。依据：用户反馈公开 README 中出现大量内部称呼与过程记录，不适合作为 GitHub / npm / 插件市场的对外说明；本次随 0.3.0 发布整理。
