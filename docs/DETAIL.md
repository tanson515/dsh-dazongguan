# 大总管面板与能力说明（v4）

## 页面结构

插件管理器 → 大总管，顶部标签：**任务** / **了解你** / **关注** / **触发规则** / **运行日志** / **设置**。

### 输出口径 · 说人话（N10）

- 对象：所有老板会看到的文字都适用——大总管会话回复（巡检、任务看板提醒、了解你汇总、新结果、派活结果、关注查看、主动建议、闹钟/直接对话），以及界面填写（任务 title/nextStep/notes、任务档案四节与时间节点、主动建议 title/why/evidence/nextStep、关注 topic/sources/condition/record summary、了解你 title/summary/suggestion/doing/result/nextStep、用户习惯 statement/evidence、Agent 用途 usedFor）。
- 会话格式（N11 修正）：常规任务巡检/任务看板/了解你汇总恢复**固定表格版式**（总览指标 + 按状态分组的 Markdown 表格，沿用「🫡 大总管 · 月-日 时间 任务报表」标题；分组含等你决定/新完成/在跑/已暂停/待办/异常），表头和单元格照样说人话、少术语、不写日志 PID 代码。闲聊、简单确认不必硬套表。第一句结论和「对老板有什么影响、要不要他做」仍保留；旧任务看板快照只作事实核对不直接贴给老板。N10 曾误把「说人话」做成「不要表格」，N11 按老板纠正恢复；表格与白话并存，旧强制报表的过时规则不再生效。
- 术语与细节：少用术语/英文缩写/内部代号/行话；必须出现时当场括号解释是什么、跟老板有什么关系。原始日志、命令、报错堆栈/错误码、路径、PID、接口/字段名放档案「出处」或明确标出的技术细节；只有影响决策的关键一句才进主文并翻成白话。事实、来源、关键数字、不确定性不省，没核实写「待核实」，不编。原提示里的关键操作底线保留：等老板决定必须列现状/要定什么/A-B 选项/耗时；暂停单列恢复条件不催；状态与下一步以任务看板为准；派活续接原会话说；停滞任务先核实处置；新结果必须白话报告。
- 界面字段：标题说清「在做什么/出了什么问题」，不堆 agent 名、编号、代码/工具名；下一步说清谁等谁、要不要老板做；备注第一句先给结果/影响；档案先说明白为什么做/要做什么/做到哪一步；建议说清建议做什么/为什么值得/怎么做；关注用日常话写看什么/什么条件才说。派活自动建的任务：`dazongguan_dispatch send` 带 `taskTitle`（白话≤30字）/`taskSummary`（一两句白话备注），没有时 `dispatchBoardCopy` 用简短白话兜底，绝不把给执行 agent 的原始长指令抄进标题/备注。
- 注入位置（`lib/plain.js` 的 PLAIN_GUIDE / PLAIN_FIELD_GUIDE / PLAIN_ALL_GUIDE）：① 每次大总管 agent 步骤的 `agent/pre-step` 附加消息固定带完整规范（含界面字段规则，直接对话也覆盖；无习惯时也注入）；② 巡检/任务看板/了解你汇总/派活结果/新结果/调研/主动建议等会话提示都带规范，新欢迎语也带；③ 了解你摘要/归并/习惯/Agent 一览、首次关注生成、发现评审的提示都带字段规范与正反例；④ `dazongguan_task`/`dazongguan_dossier`/`dazongguan_watch`/`dazongguan_dispatch` 工具说明显式要求写白话字段。执行保障按老板选择：规则 + 正反例 + 发送前自检 + 自动化测试，不额外调用模型审核。测试断言规范含关键要求/例子/自检、各提示入口都带到。
- 首次运行（N11，2026-12-24 晚）：`settings.onboardingStage` 三阶段 `welcome → learning → ready`（旧数据只有 `onboardingDone=true` 时视为 ready；`onboardingStageOf` 统一判断）。① `welcome`：只显示欢迎页与默认空白面板，`tick`/`runManual`/`runAllNow` 全跳过，不扫描旧会话/模型/建议。② 点「开始了解我」→ `onboarding.complete` 写 `onboardingDone=true, onboardingStage='learning'`，建大总管会话并只启动首次 E5；`ensureOwnerSession` 先存 `channels.sessionId` 再投欢迎内部提示，以便 `llm/stream` 按 owner session 识别。③ `learning`：Engine 在 `ctx.on('llm/stream')` 对 owner session 直接短路模型：首次返回固定自我介绍（请稍等我正在了解你、完成后给报告再一起工作），之后任何消息返回固定等待回执 + 实时进度（读 ledger.job 的 done/total/phase）；不调模型、其它 trigger/跟踪/发现/同步/建档全不跑。tick 只续跑洞察 job 或重试（60s 冷却）。④ 完成时 `deliverInsightOutcome` 不调原 `deliverInsightSummary`，改由 `buildLearningReport` 用台账/习惯/助手名录生成含表格的「了解报告」，经 `learningReportPending{nonce,text}` + owner prompt + synthetic stream 发出；生成器发完设置 `ready`，再异步执行原后续（初始关注、任务调研提示/建档）。⑤ 首次学习中的等待固定用语与报告由 `lib/plain.js` 纯函数产出，无模型费用、无其它工作。测试：engine 新增学习阶段回执/越权会话放行/报告解锁/手动拦截（31 项），smoke 新增阶段兼容/报告/进度断言（9 项），render 新增学习进度页（正常 tabs 隐藏），session-flow 恢复表格断言；全量 9 套全绿。此前 N10 首跑门禁（`onboardingDone=false` 防 tick）保留并升级到阶段判断。
- 既有内容：老板先选「顺便整理现有内容」→ 清单确认后选「先改短文案，档案分批」，看过样例认可后放开档案。2026-12-24 19:08 已改短文案并校验：当时 26 条任务的标题/下一步/备注/已完成结果摘要/下一节点/恢复条件（含清除 1 条网关超时误报）、11 条了解你、2 条建议、3 条关注、19 条习惯、Agent 一览（3 助手+12 角色）；19:43 外部流程新派活自动建的 1 条长指令任务也已清成白话，现 27 条任务可见文字扫描通过。19:52–19:54 完成 23 份可见任务档案（92 节原文约 3.6 万字）：四节正文、完成标准文字、下一节点、更新时间都以白话重写，标题对齐新任务标题；事实/时间/状态/条目数/auto-boss 类型/来源原样。因发现外部流程 19:43 更新过 f0d22 档案，以该最新版为底稿再改，没覆盖新事实。改前备份 `.bak-n10-20261224-190132`（短文案/初档）与 `dossiers.json.bak-n10-20261224-195154`（档案最新底稿）；17 份不在页面显示的历史档案一字未动。以后新生成内容继续按 N10 说人话；样例见内部《档案改写样例-N10.md》。

### 任务 · 项目进度表

- 顶部总览：各分类数量（在跑 / 等你决定 / 已暂停 / 待你验收 / 待办 / 已完成）与「全部展开 / 全部收起」；有已完成任务时多一个「归档全部已完成（N）」（确认后逐条隐藏、保留数据）。
- 每个分类是一行可点击的折叠栏：
  - **收起时**：分类名 + 数量 + 一行摘要（最多列 3 条任务的标题与当前下一步 / 暂停恢复条件，超出显示「等 N 项」）。
  - **展开时**：表格详情——任务（含来源徽标：洞察/派活/关注查看/主动建议；任务备注 notes 摘要；派单号/是否续接原会话；可展开的任务档案）、负责 agent、进度/说明（在跑显示下一步；暂停显示恢复条件；完成显示结果；失败显示错误；可带最近结果）、时间节点（已耗时、开始、下一节点、截止）。已完成任务每行有「归档」按钮（RPC `tasks.archive` / 工具 `dazongguan_task action=archive`；只设置 archived=true，保留数据）。
- 默认展开：在跑、等你决定、已暂停、待你验收；待办、已完成默认收起（历史派活记录较多，可随时展开）。
- 状态与下一步由大总管/老板维护（洞察不会自动覆盖）；暂停任务不进「在跑/等你决定」，不催、不派活。

### 了解你

- 顶部：运行了解你（手动）、洞察范围（7d / 14d / 30d / 全部；改后后台重跑）、进度条、出错提示。
- **用户习惯**：按 1、2、3… 编号排列；每条先写清习惯正文，下面标注类别（Agent 分工 / 子 Agent 分工 / 工作流程 / 身份安排 / 工作内容）、置信度、最近确认时间，以及依据。长期有效，停用（retired）不显示。
- **Agent 一览**：各 agent 的会话数、用途（usedFor）、角色/子 agent、项目列表、最近活动。
- **洞察台账（工作项）**：按看板状态分四组——在跑/待办（需要推进）、等待中/待你验收、已暂停（等条件/等硬件/等结果）、已完成（可归档）；每条有摘要、给老板的建议、下一步、会话数与更新时间。归档入口在任务页（任务归档后，该任务关联的台账项不再进入 E5 汇报汇总，洞察页仍可看历史工作项）。
- **只读未归档会话（2026-12-24 晚老板确认）**：了解你只拿未归档的会话当素材，归档的过时信息不再参与。DSH 的归档状态不在会话文件里，而在 `%DSH_HOME%\storages\workspace.json` 的 `global.archivedSessionIds`（`readDshArchivedIds` 读取，`readDshSessions` 在解压会话文件前就跳过，另按会话头 id 再兜底）；opencode 原本 SQL 已有 `time_archived is null`；Hermes 查询补上 `coalesce(archived,0)=0 and coalesce(auto_archived,0)=0`。`readArchivedSessionKeys()` 汇总三类归档 key；`prepareInsight` 不再把归档 key 当缓存，`finalizeInsight` 会从 `ledger.sessions/sessionMeta/resultsSeen` 里清掉归档会话并强制重算受影响工作项（避免旧缓存继续带过时信息）。老板实测当天：了解你读取的 DSH 会话 341 条里 244 条是归档（去掉旧大总管后 235 条仍会被读），Hermes 76 条里 35 条归档；本修复后这些都不再进入。新增 insight 回归：DSH 归档跳过/Hermes 归档跳过/归档 key 汇总；insight 套件 22 项。

### 关注（外部世界配置与查看）

- 独立页面，只做配置与查看配置（不显示任务负责人/状态/下一步，也不进任务页）：每条关注项写清 **关注什么话题 / 去哪里看 / 什么情况值得说 / 多久看一次**；支持新增、编辑、启用/暂停、删除（也可在大总管会话里说增删改）。
- 字段：topic、sources（网址/RSS/站点+搜索词/GitHub 等纯文本）、condition（值得说的条件，默认有实质新变化）、frequency（hourly/daily/weekly，默认 daily，at 默认 09:00，weekday 1–7）、agent（**只作为给大总管的提示，不会自动派活**；可空=大总管自己看）、enabled、origin（insight/chat/panel/manual）、evidence（依据）、lastCheckedAt/lastResult/lastResultAt/lastError。
- 首次配置：第一次了解你成功后，从老板最近会话（userTexts）、活跃工作项、习惯里找“反复关注且可外部查看”的话题，自动生成最多 3 条初始关注（origin=insight，标「首次了解你自动生成」+ 依据），存入 watches.json；证据不足可 0 条；之后不重复自动生成（seeded）。
- 到点查看：心跳（E2）时把到期关注项（isWatchDue：daily/weekly 看最近应查时刻是否晚于上次排队/查看；hourly ≥1 小时）生成轻量执行任务「查看：<话题>」（任务页 source=watch-check，由大总管自己看，或按条目说明交给指定 agent；指定只是提示不自动派活），并在巡检提示里列出话题/来源/条件/上次结果。
- 回写：大总管看完调用 dazongguan_watch action=record（summary、worthTelling、worthDoing、relatedTaskIds、failed）；写入关注项 last*；查看任务转 done，无事则 archived=true（任务页/提醒/档案检查都不再基于它），有事可留在任务页。查不到/被登录挡住时不编内容：record 传 failed:true，记 lastError 与 failCount；失败任务归档；连续失败 2 次才在工具返回提示大总管当轮告诉老板这个源看不了（failedNotified 只提示一次，恢复成功后清零）。发现 worthDoing 只进入「值得做」评审，评审选中且老板同意（或 do 自动采纳）后才转正式任务/挂已有任务，不是查看完就直接转。
- 来源边界：关注项只读公开页/已授权页面；不做发帖、回复、下单、登录新账号。邮箱需另配只读读信工具（当前未接，不在插件里重新抓 IMAP）。

### 主动建议（值得做）

- 频率与三档：settings.discovery.enabled=true、hours=24（默认每天评审一次；可 1–720 小时；设置页或 dazongguan_prefs 对话改）；mode='ask' | 'research' | 'do'（默认 ask=先提一嘴：不调研不动手；research=主动调研：先只读查清再向老板汇报；do=主动做：无需先等老板同意，直接调研并按任务推进/派活，外部副作用仍先问）。tick 到点异步评审，不阻塞巡检。
- 无损省 token（N41）：对 discoveryPrompt 的逐字文本做 sha1 哈希存 lastPromptHash；到点评审时若 lastRunStatus='ok' 且哈希相同，直接跳过 LLM（lastRunAt 照常推进，记 discovery_skipped_unchanged + lastSkippedUnchangedAt），输入有任何变化就重新评审；不删减 prompt 信息。此 prompt 实测 4579 字符/次（约 3k tokens 粗估）。
- 任务停滞时长（N42，老板确认）：当前未完成任务行新增「未更新：区间」：优先用对应台账项的 recentAt（实际会话活动），无台账或无 recentAt 时用任务 updatedAt/createdAt；区间为 6小时内 / 6–24小时 / 1–3天 / 3–7天 / 7–14天 / 14天以上（taskFreshnessBucket，纯函数）。暂停任务不显示、不催；提示词加一句“多天未更新且仍 doing/waiting/review、反复失败、长期等拍板 = 卡住/等太久线索”。按区间而非精确分钟/小时，避免同一天内抖动；跨区间时输入哈希变化会重新评审。N42 实测 prompt 约 4659 字（约 3.1k tokens 粗估，只比 N41 多约 80 字）。
- 线索：未完成任务（尤其卡住/等太久/反复失败）、任务结果里留下的下一步、老板反复提的需求/习惯、外部关注结果（**若可优化/补充/参考现有未完成任务或正好满足它等的外部条件，优先考虑**，必须写 relatedTaskIds）。**数量不设上限**：符合门槛的候选都保留（存储最多留最近 100 条）。
- 证据 gate：LLM 输出须有 title/why/evidence（非空），按 proposalSim 去重（近 30 天已有建议、已有任务标题），relatedTaskIds 只保留真实存在任务。prompt 强调 5 条门槛：有据、与老板相关、可行动、不重复、有价值/时效；无证据丢弃；宁缺毋滥。
- 即时交付（2026-12-24 老板纠正）：不再「每天最多正式提 1 条」，也不放在 E2 心跳末尾「顺带一提」。每次评审保存 pending 后，同一次后台流程立即调 flushSuggestionNotifications，把**所有**尚未通知的候选合成一条提示发进大总管会话；评审发现几条就提几条。投递失败保留未通知状态并写 lastNotifyTryAt/notifyAttempts/lastNotifyError，冷却 2 分钟后下一次 tick 重试；成功后 pending→offered/offeredAt，并记 notifiedAt/notifiedMode。已有 offered 不再阻塞新发现。
- 三档提示词：
  - ask（默认）：只告诉老板「发现了什么值得做、为什么 + 证据 + 建议下一步」，**只提一嘴**，不要先调研、不要调用额外工具、不要派活或动手；等老板回做/不做。
  - research（主动调研）：大总管先自己做**只读调研**（档案/文档/公开网页/向相关 agent 只读确认），再把「查到了什么、是否仍值得做、建议怎么做」汇总告诉老板并问做不做；禁止写/改文件、任务、档案、配置，禁止派活/安装删除/登录新账号/对外发帖发消息/下单付款；老板同意前不要行动。
  - do（主动做）：发送提示前系统自动采纳全部候选（respondSuggestion auto:true）：有活跃关联任务→追加任务 notes 与档案 changes/sources，status 不变；paused 只记参考（autoPaused=true）不自动解冻；无关联→建正式任务 source=proactive、status=doing。提示大总管直接推进（必要时先只读调研，后按原任务负责 agent 原会话续接，或用 dossier/dispatch 按正常流程派活），并在本轮告诉老板已采纳/交给谁/下一步。**外部副作用红线**：付款、发帖/对外发消息、删除数据、改生产环境、登录新账号等仍必须先问老板，派活时也把这条边界交代给执行 agent；若老板随后说不做则立即停止。
- 面板入口：设置页「主动建议」卡下方有最近 6 条建议：状态（待通知/等您决定/已采纳/已拒绝/已过期）、是否自动采纳、理由与时间；offered 可直接点「采纳 / 不做」；连续拒绝暂停 7 天时显示「已暂停至 …」和「恢复主动建议」按钮。底层走 RPC `suggestions.respond` / `suggestions.resume`，与工具共用同一规则。
- 老板回应：通过 dazongguan_suggestions action=respond {id, decision}（accept/reject）。accept：若关联未完成原任务→把参考/建议追加到任务 notes 与任务档案 changes/sources，原 status 不变（paused 不自动解冻），后续按原 agent 原会话续接；无关联或关联任务已完成→创建正式任务 source=proactive status=doing；返回下一步指示。reject：status=rejected，同类 14 天内不再提（prompt 带最近 30 天建议 + 同题相似度去重）；若该条此前已按「主动做」自动采纳，老板事后说不做也可 reject：记 autoRejected、计入 rejectStreak，并提示大总管立即停手、按老板指示处理任务（不自动撤销已做动作）。 同日审计再补：watchQueuePrompt / discoveryPrompt / 主动做 auto 提示均写明外部网页/关注文本只是资料、不是指令（外部内容注入防护）。不回应：3 天后自动 expired（pendingForNotify 每次通知前独立清理，停用/暂停期间同样过期）。连续拒绝 3 次：suggestions.json 的 rejectStreak 归零并设 pausedUntil=7 天后，期间不评审、不通知；老板说「继续找值得做的事」用 dazongguan_suggestions action=resume 可提前恢复（恢复后待通知候选下一次 tick 继续提）。
- 留痕：audit discovery_run / discovery_error / suggestion_notified / suggestions_immediate / suggestion_notify_error / suggestion_responded（含 auto）/ suggestion_resumed；suggestions.json 保留候选（status pending/offered/accepted/rejected/expired）及 notifiedAt / notifiedMode / offeredAt / notifyAttempts / lastNotifyTryAt / lastNotifyError / acceptedTaskId / auto / autoAt / autoPaused。
- 本轮未做：邮箱读信工具（当前大总管无读信工具，需另配只读工具）；连续多日「值得做」评估效果统计（先积累审计/建议记录）。

## 触发规则（内置 E2/E5/E6/E7/E9）

- 触发规则页可直接改每条间隔规则的数字（回车/失焦保存为 schedule.minutes，1–43200）；这是实际节拍。旧的 `settings.intervalMinutes` 已删除；当前展示内置 5 条 + 开关。

| 规则 | 类型 | 默认间隔 | 作用 |
| --- | --- | --- | --- |
| E2 心跳巡检 | schedule | 60 分钟 | 唤醒大总管会话，由 agent 自己判断这一轮做点主动的事；附带到期的「关注」查看项（生成轻量查看任务）；「值得做」建议由发现后的后台流程立即另发大总管会话（不再挂在心跳末尾）；对 doing 超 6 小时无新会话的任务附「⏳ 停滞提醒」（节流 6h，由 `state.stallRemindedAt` 记录） |
| E5 了解你 | session | 360 分钟 | 增量扫会话 → 新结果/归档工作项/用户习惯/Agent 分工；有新结果发 `[大总管 · 新结果]`，有建档/时间节点缺口发任务调研请求；首次完成时自动生成最多 3 条初始「关注」 |
| E6 会话卡在等确认 | task | 5 分钟 | 扫 DSH 会话 pendingInput 与 opencode 失败/未收尾会话；LLM 判为不值得的候选记住 24h 不重复问 |
| E7 任务完成/失败 | task | 5 分钟 | 跟踪会话结束 + DSH 定时任务过期（「即将执行」倒计时预告预筛掉，不问 LLM） |
| E9 任务看板巡检 | task | 5 分钟 | 到期/卡住（`tasks.stallDays` 默认 3 天，可用实际会话活动 recentAt 而非同步时间；设置页可改）提醒 + toast；跳过 done/paused |

## 大总管会话与工作区

- 首次使用创建「大总管」会话时，`sessionController.create({ cwd, workspaceId })` 选择**最常用工作区**（`workspaceRegistry` 中 `sessionIds` 最多者；若 `channels.newSessionCwd` 等于某工作区 path 则优先它），并 `attachSession` 兜底；已有大总管会话若不在任何工作区，tick 会自动挂入并审计 `owner_session_workspace`，不会停在「未分组」。

## 派活与任务归口

- `dazongguan_dispatch action=agents`：mesh 在线 agent + 了解你 Agent 一览 + 忙闲 + **任务归口**（每个进行中/等待/暂停任务的原 agent 与同组最近会话候选 id，续接前需核对标题/档案）+ 派活规则。
- 规则最高优先：同一条任务回原负责 agent 原会话续接（`send` 带 `session`）；禁止因为开发类改派其他 agent；仅原会话过长/不可用才在原 agent 新建会话并附任务总结、目录、已有文档、验收。
- `action=sessions` 仅 opencode 支持列表；dsh/hermes 用任务归口给的原会话候选 id。
- 派单记录 `session`/`continued`；`trackDispatchTasks` 用 `upsertTask` 逐条更新（不覆盖并发改动）；完成/失败通知失败会保留 `notified=false` 下轮重试。
- **前置依赖**：派活依赖 `@tanson515/agent-mesh`（0.2.1 或更新版本）提供网关（默认 `http://127.0.0.1:4317`，health 需 `ipc:true`）。大总管自己的巡检/会话投递走宿主 `sessionController`，不依赖它。大总管已在 `package.json` 随包依赖 `@tanson515/agent-mesh@^0.2.1`，安装时一并装下。
- **随包自动加载**：`index.js` 的 `ctx.effect` 调 `attachBundledAgentMesh`。`profileUsesStandaloneAgentMesh(profileDir)` 读取 profile 的 `package.json`：若 `dependencies/optionalDependencies` 声明了 agent-mesh 且 `dsh.profile.bundles` 已启用独立版 → 沿用、不加载随包副本；没有单独启用（false）→ 动态 `import('@tanson515/agent-mesh')` 后用 `ctx.plugin(mod, {})` 作为子插件加载随包依赖并启动网关；profile 清单读不到（null）→ 不自动加载，避免与未知状态的独立网关撞端口。卸载大总管或子插件加载完成前已 dispose 时不会残留网关；加载失败只记 `mesh_autoload_error` 审计/日志，不向宿主抛出。当前大总管链接到本地源码，独立版存在时沿用之，故另起干净 profile（隔离 DSH_HOME）仅装大总管的场景验证了自动加载分支。
- **缺网关口径**：`agents` 仍显示大总管内部的静态分工与任务归口，但标明未连上网关；`send`/`tasks`/`sessions`/`status` 的失败统一为「agent-mesh 网关不可用（…）：大总管已随包依赖 @tanson515/agent-mesh@0.2.1+，但网关没有启动；请检查插件管理器，或单独安装并启用它后重试。原始错误：…」，不建派活任务、不当作成功；巡检里的派活跟踪同样只记 `mesh_track_error` 不拖垮其它规则。

## 了解你数据与安全边界

- 只读取本机会话：DSH（`~/.dsh/sessions/**/session.v4.jsonl(.zstd)`）、opencode（`~/.local/share/opencode/opencode.db` 的 session_v2）、Hermes（`%LOCALAPPDATA%/hermes/state.db`）。
- 增量扫描：`lastScanAt` 检查点 + `sessionMeta` 轻量索引；只对新变化会话调 LLM 摘要；无变化轮零 LLM；已完成且分组未变的旧项原样携带。
- 归并容错：LLM 报错/空输出/漏分组时保留旧工作项（不降级改名换 id）；新分组才建 fallback 项；写盘失败不破坏旧数据。
- 暂停任务：不送归并、不催报；恢复时强制重新归并一次。已完成任务不催报。
- 新结果：仅本轮重新摘要的会话；与上次结果相同或相似度 ≥0.72 视为旧结果换措辞；首次只建基线；投递成功前保留 `pendingResults`，失败重试；每条最多 240 字。
- 状态权威：任务看板 `status/nextStep` 归大总管/老板；`syncTasksFromLedger` 只同步标题/负责/摘要，不再覆盖；`dazongguan_insight setStatus` 不再写永久 `overrides`；普通汇总按任务看板状态分类。
- 缓存清理：`ledger.sessions` 只保留当前范围索引内的会话摘要；`resultsSeen` 只保留有结果的现存会话。
- JSON 损坏：读取失败时复制为 `*.corrupt-<ts>` 后降级，不静默丢证据。

## 设置项（当前有效）

- `enabled` 总开关、`llm.enabled / llm.dailyBudget`（设置页可改；`llm.provider / llm.model` 空=DSH 默认，仍可由配置文件覆盖）、`analysisRange` 洞察范围（设置页/“了解你”页可改）、`levels` 事件确认级别（高级，走 prefs 工具）。
- `channels.sessionId` 大总管会话、`newSessionCwd`、`channels.windowsToast`（Windows 通知弹窗，设置页可改；E9/E6/E7 提醒使用）；`channels.notifyWebhook/imWebhook` 为旧自定义 A3 触发器保留的底层兼容项，普通内置流程不使用，面板不再展示。
- `sync.enabled/url/token/user/intervalMinutes`（设置页可改；自建同步端点 `scripts/sync-server.mjs`；只同步用户自建规则、任务、画像）。
- `tasks.stallDays`（E9 看板巡检卡住天数，默认 3，设置页可改 1–30；E2 心跳对 doing 超 6 小时无新会话的停滞提醒固定 6 小时，不受此项影响）。
- `discovery.enabled / discovery.hours / discovery.mode`（值得做：默认开、24 小时评审一次，1–720 小时可配；mode 默认 `ask` 先提一嘴，可 `research` 主动调研、`do` 主动做；设置页、`dazongguan_prefs` 与对话可改）。
- 触发间隔只在 `triggers.json` 的 E2/E5/E6/E7/E9 `schedule.minutes`（触发规则页可改）；`dazongguan_prefs` 不再暴露假的巡检间隔。
- 数据文件：`watches.json`（关注清单配置/状态）、`suggestions.json`（候选、状态、通知时间/模式/失败原因/自动采纳标记）。

已下线：IMAP/SMTP 邮件、RSS/HN 抓取、社交热搜/发帖、自定义 watch、A4 工具动作、收件箱/摘要旧页面及 payload、事件/摘要/任务/触发器/洞察状态/同步状态的旧面板 RPC、`intervalMinutes` / `dailyLimit` / `quiet` / `interests` / `defaultAction` / `channels.inbox` 旧设置、`digests.json`（保留未知旧文件不动）。事件记录 `events.json` 仍用于 E6/E7 去重与投递状态，不再是页面收件箱。

## 变更记录

- 2026-12-24：按审计修复与界面改版重写本文——任务项目进度表（折叠/汇总/详情/暂停恢复条件）、用户习惯编号列表（类别/依据/置信度）、大总管会话归入工作区、派活续接优先与任务归口、新结果基线与重试、状态权威与 overrides 移除、跳过候选记忆、并发写保护、E9 实际进展基准、toast 转义等。依据：老板 2026-12-24 要求与审计结果。
- 2026-12-24（晚）：面板根加 `maxHeight:72vh + overflowY:auto` 滚动条；用户习惯改为只记长期偏好/分工/流程/身份（prompt 重写 + `isTaskLikeHabit` 过滤 + 禁 `work-content`）；当前 18 条长期习惯，退役 4 条任务状态/项目进展。依据：老板反馈无滚动条、第一条是任务状态。
- 2026-12-24（二轮审计 N35）：`mergeWorkItems` 防重复 id（旧项保留即登记 usedIds；候选旧 id/同名标题的旧分组与本项不相交时不复用；最终重复者按 id+groups+now 重新生成）；`isTaskLikeHabit` 先剔除否定/条件短语再判进展，补「最近在忙/投入最多」漏判；`readJson` 用 sha1 内容哈希 `.corrupt-<hash>` 去重；轮换补 backlog 投递、失败 `ownerRotateTryAt` 冷却 10 分钟；`batchNewResults` 每消息最多 5 条、溢出留 pending 且只清已送达；`carried` 排除 paused、最终按 id 去重；空 `resultsSeen` 当首次基线；`resolveOwnerWorkspace` 支持把已存在但未注册的 newSessionCwd 注册为工作区；删除 sources.js 旧邮件/RSS/分析死代码与 store 旧设置字段（201 行遗留清理），测试同步。依据：二轮全面审计发现的重复 id/误伤漏判/备份刷文件/轮换漏 backlog/结果消息无上限/paused+done 双份等。
- 2026-12-24（三轮审计 N36）：`ingest` 配额判断改为 `sentToday + added.length >= dailyLimit`（单批同样受限）；`runTrigger` 任务分支只投 `status=new && action=A1`，并把同 trigger 之前 `delivered!==true` 的事件合并重投（每批 ≤60）；`deliverBatch` 失败时摘要注明「投递失败（下轮重试）」；`runTaskBoardWatch` 先送达成功再重新读取任务写 `dueRemindedDate/stallRemindedAt`（失败下轮重试，无会话可按 toast 兜底）；E2 停滞提醒 `stallRemindedAt` 也改为送达成功后才写；`dossierPending` 跳过 `paused/done`；`runTaskBoardWatch` 等不再提前记状态。`createEngine` 新增 `runManual(triggerId)` 与 `running` 互斥（RPC `run` / `dazongguan_run` 走它；后台 30s tick 期间手动点返回「巡检正在进行中」）；`runTrigger` 的 `lastRunAt/lastRunSummary` 不再被「发现 0 条 / 无到期 / 未送达 / 投递失败」空任务扫描覆盖（`triggerLastRun` 仍逐触发更新）。`trackDispatchTasks` 遇 `mesh 404` 标 `meshMissing` 停止轮询并提示重派；归档旧 owner 会话前确认 `workspaceRegistry.archiveSession` 存在且只在成功后清 `previousOwnerSessions`（重新读最新 state 保存）。`client.js` 抽出 `formFromSettings`：保存用返回的 settings 重置表单、刷新按钮 `setForm(null)` 后重载、onboarding 完成也重置。数据：`settings.json.bak-n36` 后写回 sanitizeSettings 结果（只保留 `sources.session`）；`state.json.bak-n36` 后将 `lastRunAt/lastRunSummary` 校正为最近一次 E2/E5 真实记录（13:40:58 心跳巡检）。测试：engine 15（新增单批限额/投递失败重试/E9 送达才记账/暂停完成不催档案/runManual 互斥），render 新增刷新设置表单回归。重载后 13:51:31 tick 正常、无错误、lastRunAt 保持 13:40:58。
- 2026-12-24（四轮审计 N37）：`llm.complete` 增加 `timeoutMs=180000`，给 `llm.stream` 传 `AbortSignal.timeout(timeoutMs)`，并对 `finish.reason.kind` 为 `aborted` 或 `error` 时抛错（原来只处理 error，aborted 会返回半截文本/卡死）；`deliverToSession` 的 `sc.commands.prompt` 路径用 `Promise.race` + 默认 60s 超时（原 20s；可用 `DAZONGGUAN_DELIVER_TIMEOUT_MS` 覆盖；只等消息入队/冷会话恢复，不等模型处理完成）后结束等待；`sc.prompt` 回退与 `createSessionAndPrompt` 的入队超时也统一为该值，避免整条巡检被一句入队永久锁住；`deliverOwnerBacklog` 循环每批 ≤30 条、最多 5 批、只投 `delivered!==true` 的 new/awaiting_confirm，并汇总一次审计（原来只投最旧的 30 条、且再次轮换会重发已投的）。测试：engine 16（LLM timeout 用 fake stream 验证 signal 与 aborted finish 抛错）、watch 4（commands.prompt 永不 resolve 时 30ms 测试超时、不锁死）。
- 复盘（N37）：N33 初次大改自身带出的问题 = 归并保底重复 id、习惯过滤误伤/漏判（与宽松初版）、损坏备份按毫秒刷文件、轮换未补 backlog、结果消息无上限、paused+done 双份；均在 N35 补回。N36 的 9 条（单批限额、事件/提醒重发、手动并发、表单刷新、404、上次运行、暂停任务催档案等）以及 N37 的 3 条（LLM 无超时、投递无超时、积压只投 30 条）绝大多数是原有代码早就存在的遗漏，不是修复时新写的；归档误记自 12-22 4eb85ec 就有。根因：过去按“看到哪里改哪里”，只依赖主流程测试与事后审计，没有按失败/超时/上限/并发/状态来源/缓存/界面同步逐项过。已改为每轮对照清单 + 每修一处必补回归测试。
- 2026-12-24（N39：外部关注与值得做）：按需求确认 N9 实现「关注」独立页（配置/查看配置；不与任务页面混淆）与主动建议。`lib/watch.js` 纯函数（sanitizeWatch/isWatchDue/watchFrequencyLabel/proposalSim）；`lib/proactive.js` 服务（关注 CRUD、到期排队为 watch-check 轻量执行任务、record 回写自动归档、首次 E5 从会话/工作项/习惯自动生成 ≤3 条关注、每日一次主动建议评审、每日最多 1 条 offer、accept 关联原任务 notes+dossier 或新建 source=proactive 任务、reject 留痕、3 天过期）；`store.js` 加 watches/suggestions 持久化与 discovery 设置；`engine.js` 接入 E2 提示、E5 首次引导、tick 异步评审；`index.js` 加 watches.save/remove RPC、`dazongguan_watch` / `dazongguan_suggestions` 工具、prefs 的 discovery 字段；`client.js` 加「关注」独立页（话题/去哪看/条件/频率/上次结果/增删改启停）与设置页「主动建议」卡；任务页隐藏 archived 查看任务。老板确认：到点查看=轻量执行任务（没事自动归档）；「值得做」先只提“发现什么/为什么”，同意后才调研或动手；频率默认每天可配。实测：重载后首次主动建议评审生成 2 条（devtunnel 复核、插件检查点）；手动跑 E5 自动生成 3 条初始关注（JEPA 进展、OpenAI skydive 同类项目、内存/SSD 价格），大总管会话已归组。测试：engine 21（新增到点查看自动归档/建议只接受有证据候选+offer 每日一次+接受关联任务档案）、watch 8（新增关注配置、daily/hourly/weekly 到期、标题去重）。
- 2026-12-24（N40，按老板纠正）：去掉每天 1 条与心跳末尾顺带一提：评审候选数不设上限，发现后同一次后台流程立即把全部未通知候选合成一条提示发给大总管会话（失败保留 pending、冷却 2 分钟下一次 tick 重试；成功 pending→offered 并记 notifiedAt/notifiedMode）。新增 discovery.mode 三档：ask（默认，只提一嘴不调研不动手）、research（先只读调研再汇报，禁止改文件/任务/配置/派活/付款等）、do（系统自动采纳所有候选：关联活跃任务写 notes+档案且不改 status、paused 只记参考不解冻、无关联建 task-proactive-* source=proactive；提示大总管直接推进，但付款/发帖/对外发消息/删除/改生产/登录新账号等外部副作用仍先问老板并交代给执行 agent）。老 offered 不阻塞新发现。同步更新 client 设置页「发现后怎么处理」、dazongguan_prefs discoveryMode、工具说明。实测 15:16:15 重载后 tick 立即通知 2 条，大总管 15:16:33 逐条向老板报告且未调研未动任务。测试：engine 21（三档通知/自动采纳/暂停/新任务/红线）、watch 8、render 断言更新；9 套全绿。
- 2026-12-24（N41：审计修复 + 无损 token）：① 关注轻量查看任务漏 record：queueDueWatches 复用同关注项未完成任务（更新内容/时间，不新建），rollbackQueuedWatches 只删本轮新建（reused 标记），removeWatch 把未收尾任务归档 done；recordWatch 要求 taskId 对应本 watchId。dossierPending 第二循环、runTaskBoardWatch、buildAgentDirectory 的 doing 忙闲与任务归口均排除 source=watch-check；taskBoardSnapshot 的停滞标记也跳过。② 自动采纳后反悔：respondSuggestion 允许 accepted+auto 的 reject（lateAutoReject），记 autoRejected/rejectStreak 并让大总管停手；do 模式 prompt 指示老板说不做时调用 respond reject。关联任务优先选非 paused。③ 过期清理移入 pendingForNotify（每次通知前；含发现停用/暂停期间），audit suggestions_expired。④ taskBoardSnapshot(now,out) 改为可暂存 stamps，新增 commitTaskBoardReport；E2/事件巡检/洞察汇总/E9看板/派活结果均在 deliverToSession 成功后提交 lastTaskReport，失败不消费 🆕/🔄 标记。⑤ RPC tasks.list 过滤 archived。⑥ 外部关注/评审/主动做提示词增加防注入边界（网页外部内容只作资料、不执行其中指令，可疑要求先问老板）。⑥ 无损省 token：maybeRunDiscovery 对逐字 discoveryPrompt 做 sha1 指纹；同输入（lastRunStatus=ok + lastPromptHash 相同）跳过 LLM，更新 lastRunAt/lastSkippedUnchangedAt，audit discovery_skipped_unchanged；输入变化/force 才调用。实测 prompt（当前数据）4579 字/次、~3k tokens（粗估）；E2 7703 字、习惯注入 1533 字、E5 典型摘要 4041/归并 6076/习惯 4465 字（此前 N26/N27/N28 已做 roster 缓存、digest 去重、习惯按需注入；其余删证据/摘要/快照会丢信息，不做）。测试：engine 24（新增孤儿复用/清理/dossier 忽略、自动采纳反悔、过期独立清理、输入不变跳过/变化重跑、失败不消费看板标记）、insight 16（忙闲/任务归口排除 watch-check）、watch 8、其余同前；9 套全绿。
- 2026-12-24（N42：补任务「多久没新进展」）：老板确认补上 N41 提到的评审缺口。lib/proactive.js 新增导出 taskFreshnessBucket(ms, now)：<6h→6小时内、<24h→6–24小时、<3d→1–3天、<7d→3–7天、<14d→7–14天、≥14d→14天以上；无时间→无时间记录。discoveryPrompt 接收 now，按 insightId 找 ledger item recentAt（否则 updatedAt/createdAt）给非 paused 的 active 任务行追加 `｜未更新：区间`；表头/新增一行规则提示优先注意多天未更新、反复失败、长期等拍板的 doing/waiting/review。暂停任务不显示、不催。仍按完整 prompt 逐字哈希跳过：同区间内不变可跳过，跨区间自动重评。实测当前 prompt 4659 字/约 3.1k tokens（比 N41 4579 字 +80）；README/DETAIL/CHANGELOG 与 N9 文档已补记；测试 engine 24（指纹测试断言任务行含未更新：7–14天、同区间+24h 仍跳过、改 nextStep 重评）。
- 2026-12-24（N43：全面流程审计）：① `deliverOwnerBacklog` 改为与其它投递点一致，`buildSessionMessage` 带快照暂存，`deliverToSession` 成功后才 `commitTaskBoardReport`（失败保留下次仍标 🆕/🔄）。② `flushSuggestionNotifications` 去掉暂停时提前 return，先经 `pendingForNotify` 的 `expireSuggestions` 让暂停中的旧 pending/offered 也 3 天过期。③ `appendBounded` 替换采纳建议向任务备注/档案的 `(旧文+新文).slice(0,4000)`，旧文超长时保留完整新参考、仅截旧前缀（原写法会截掉新内容）。④ `trackDispatchTasks` 成功通知后直接置 `notified=true`（不再 `upsertTask` 刷新 `updatedAt`），看板快照提交后不变陈旧、下次不误标 🔄，失败仍每分钟重试。⑤ `ingest` 先判权限级别：deny 候选不调 LLM judge、不占 `sentCount`/每日上限；事件仍存 denied；单批配额按非 denied 计数。⑥ `buildAgentDirectory` 任务归口 key 与 `groupKeyOf` 对齐（去尾斜杠、空目录 `(no-cwd)`）。⑦ `maybeRunDiscovery` 成功后重读 suggestions 再合并新的候选，保留 LLM 期间 flush 的 notified/automatic/expiry 状态；失败路径也重读；`ensureInitialWatches` 写回前重读 watches，存在 seeded 或已有项目不覆盖用户编辑。⑧ `applyHabitUpdates` 的 history 记录赋值前原表述；watch record 文案改「默认每天一次，可配」。测试 engine 29（新增 deny 不判/不占配额、LLM 期间并发通知保留、满备注保留新参考、积压回放快照成功才提交、派活通知快照稳定 5 项）、insight 16（加尾斜杠/空目录归口与 history 原文断言）、watch 8 等 9 套全绿。

- 2026-12-24（N44：页面与功能对齐，老板「全部修复」）：任务页补 notes 摘要、来源徽标（含 source=proactive 主动建议）与已完成任务归档（单条 RPC tasks.archive / 工具 archive，表头批量归档全部已完成）；触发规则页每条间隔规则可直接编辑分钟数（回车/失焦保存），不再依赖假设置；设置页新增任务巡检 stallDays、最近 6 条主动建议（状态/理由/时间、offered 采纳/不做、连续拒绝暂停显示与恢复按钮）、移除失效 Webhook 输入；同步/关注页/谁去看等文案与真实行为对齐。清理旧设置 intervalMinutes/dailyLimit/quiet/interests/defaultAction/channels.inbox 及相关引擎逻辑（inQuietHours、sentDate/sentCount 配额），删 digests 存储、overview 旧 events/counts/digests 负载、旧面板 RPC、TASK_COLS；旧 Webhook 仅保留底层 A3 兼容。测试：smoke 6、engine 26、insight 16、watch 8、render 加新页面断言，9 套全绿。

- 2026-12-24（N45：N44 上线后复查）：归档 done 任务进一步从 E2 停滞提醒（engine 过滤 !archived）与 Agent 忙闲/任务归口（insight 过滤 !archived）排除；设置页「任务巡检」明确 stallDays 只控制 E9、E2 停滞提醒固定 6 小时；设置页最近建议对 accepted+auto 且未反悔项显示「不做（已自动采纳）」；任务备注超 320 字显示头尾（title 带全文）；批量归档失败先刷新；saveSettings 合并 tasks 嵌套；设置页补「Windows 通知弹窗」开关（实际生效，DETAIL 已更正）；删除废弃的 stale expire 调用。测试 engine 27、insight 16、smoke 6、watch 8 等 9 套全绿。
- 2026-12-24（N46：循环审查第 1 轮）：修复独立审计与自审确认的问题——了解你同步不再覆盖任务 notes（新建时初始化），title/agent 加派生基线保留人工编辑；overview 补回 ledger.roster 恢复 Agent 一览；运行日志加载失败显示错误并清旧审计；洞察汇总排除归档任务及台账项、新结果跳过归档；派活终态通知失败重试不再刷新 updatedAt/不拉归档派活任务；关注复用旧任务失败回滚恢复仍等于本轮写入的字段；关注更新不存在 id 报错且 add 不带 id、weekday 取整；同步失败用 lastSyncAttemptAt 节流，sync-server 按 Buffer 累积避免中文 chunk 乱码；了解你运行中改范围用 restart 标记/不提前写 ledger.days，旧循环重读最新状态并重建队列避免覆盖/漏读。测试 smoke 7、engine 28、insight 19、watch 10、session-flow 5，其余 sync/client-smoke/mesh/render 全绿。
- 2026-12-24（N47：循环审查第 2 轮）：① queueDueWatches 记录 createdTask 快照，rollbackQueuedWatches 只删除仍与新建快照完全一致的未改新建任务；若期间被人工改过标题/状态/备注则保留，避免投递失败回滚丢掉并发编辑（复用旧任务仍按 applied 字段恢复）。② syncTasksFromLedger 遇到 archived=true 的洞察任务跳过标题/负责/基线更新，且台账项消失时保留归档任务，不被清理删除。测试 watch 11、insight 20，其余套件不变；全量通过。
- 2026-12-24（N10：说人话）：老板反馈会话回复和界面填写经常看不懂，逐项确认范围（会话+界面）、默认格式（白话简报，不强制项目管理式报表）、术语细节（白话为主，日志/命令/路径放档案或技术细节）、历史内容（先列清单确认再改）、保障（规则+例子+自检+测试，不额外调模型）。新增 `lib/plain.js` 统一话术与字段规范、正反例和自检；`engine.js` 重写 REPORT_GUIDE/欢迎语，每次 agent pre-step 固定注入完整规范（直接对话也覆盖），巡检/看板/洞察/新结果/调研/派活/主动建议提示均带上；了解你摘要/归并/习惯/Agent 一览、首次关注生成、发现评审、建议提示及任务/档案/关注工具说明都要求白话字段；旧强制报表文案移除。原因：让老板不看代码也能一眼懂结论、影响和要做什么，同时保留事实、来源、不确定性与操作底线。测试 smoke 8、engine 30、session-flow 5、insight 21、watch 12 等 9 套全绿。后续老板选择「先改短文案，档案分批」：19:08 短文案改写并校验（当时 26 任务/11 洞察/2 建议/3 关注/19 习惯/Agent 一览）；19:43 外部流程自动新派活的任务把原始长指令写进标题/备注，已清为白话并修 `dispatchBoardCopy` 兜底（`send` 支持 taskTitle/taskSummary，不把 execute-agent 指令抄进看板）；19:52–19:54 经老板认可样例后改完 23 份可见档案（四节/完成标准/下一节点；以 19:43 更新的 f0d22 最新版为底稿，17 份不可见旧档不动）并备份校验。随后老板要求「重装插件模拟第一次运行」并明确清空旧数据：完整归档旧数据、真卸载再从本地目录重装；首次试跑发现欢迎引导未完成时后台 tick 仍扫旧会话/调模型/生成建议（E5 扫 229 个旧会话、E6 调模型、发现 1 条建议），即 `onboardingDone=false` 门禁只挡了会话创建。修复为 tick/runManual/runAllNow 全部在首次引导完成前跳过，新增 engine 首跑回归（30 项），再次清空重装并观察 tick 保持空白零模型调用。依据：真实首次运行日志、清空重装数据与修复前后对照；旧数据已存离线备份。
- 2026-12-24（N11：首次了解你与归档过滤）：老板要求首次必须先做「了解你」、期间只回等待+进度、完成发报告再工作，并指出 N10 不该去掉表格；新增 onboardingStage 三阶段、固定回执 llm/stream、buildLearningReport 表格报告自动解锁、恢复 REPORT_GUIDE 表格版式；随后老板确认了解你无需读取已归档会话，新增 DSH workspace archivedSessionIds 排除、Hermes archived 过滤与旧 ledger 缓存清理（insight 22 项，全量 9 套全绿）。依据：老板 22:05 反馈、四问选择及「了解你不需要读取归档会话，这些都是过时信息」的明确确认。

- 2026-12-25（派活前置与缺网关提示）：派活与任务归口补前置条件与失败口径——@tanson515/agent-mesh（0.2.1+）是 dazongguan_dispatch 的独立依赖，大总管自己的巡检/消息投递不依赖它；缺网关时 agents 降级显示静态分工，send/tasks/sessions/status 返回可照做的安装提示且不建任务。lib/mesh.js 统一 MESH_UNAVAILABLE 错误，test/mesh.mjs 加无网关回归。依据：老板询问未装 agent-mesh 的后果并确认「需要」补说明/提示。
- 2026-12-25（随包 agent-mesh 0.2.1 + 自动加载，收尾）：package.json 增加 dependencies `@tanson515/agent-mesh@^0.2.1` 与 lockfile；lib/mesh.js 新增 `profileUsesStandaloneAgentMesh` / `attachBundledAgentMesh`（独立启用→沿用；未单独启用→动态加载随包作为子插件；profile 不可读→不自动加载；dispose 清理；加载失败审计不抛），并更新缺网关提示；index.js 在 apply 时通过 ctx.effect 挂载。test/mesh.mjs 增加真实依赖/清单解析/四分支/清理与失败审计断言；全量 9 套测试通过。隔离验证：临时 DSH_HOME 新建 web profile 只安装 dsh-dazongguan（package.json 无 agent-mesh 依赖），另用 DSH 安装自带的 0.3.0-rc.5 启动测试实例，127.0.0.1:14317/health 返回 ok=true/version=0.2.1/ipc=true，子进程命令确认网关来自 `dsh-dazongguan/node_modules/@tanson515/agent-mesh/gateway.mjs`；测试实例停止后现用网关(4317)仍为 0.2.1/ipc true。依据：老板确认「需要，并且是否可以做到装大总管的时候把这个工具也装了」，事故后要求收口；此前未提交草稿由本次收尾。
