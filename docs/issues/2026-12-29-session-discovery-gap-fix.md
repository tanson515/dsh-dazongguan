# 漏读新会话 / 看板不更新 / 重复跟踪 — 根因分析与修复说明（2026-12-29）

对应问题报告：[2026-12-29-session-discovery-gap.md](2026-12-29-session-discovery-gap.md)。本轮为**未发版修复**（版本号仍为 0.3.0，不发布 npm/GitHub/市场，不重启生产 DSH）。内部设计与执行记录见 `D:\DSH Workspace\dsh-dazongguan-internal\会话发现与跨系统对账-设计与执行-20261229.md`。

## 一、根因（带代码位置与真实证据）

### 1. 根因一：进展同步按「agent + 工作目录」归并，新会话被塞进已完成的旧任务 → 摘要成功也不建卡、不更新

- 代码：`lib/progress.js` 的 `mergeProgressItems` 用 `items.find(x => (x.groups || []).includes(groupKeyOf(s)))` 找归属；`groupKeyOf`（`lib/insight.js`）只由 `agent` 和 `cwd` 组成。同一工作区的所有 DSH 会话共用一个 group。`applyProgressToTasks` 遇到 `existing.archived || existing.status === 'paused' || existing.status === 'done'` 直接 `continue`，不新建卡。
- 真实台账证据（`C:/Users/tanso/.dsh/dazongguan/ledger.json`）：
  - `wi:b503d631a3`（多助手协作平台升级/抢救）对应 `task-insight-b503d631a3` 已 `done`，其 `groups` 含 `dsh::C:/Users/tanso/Documents/deepseek-harness/default-workspace`。简历会话 `session-33b65ffa-c330-458d-89a3-0dfeb65f30a5` 同属该工作区 → 被并入 b503；`ledger.sessions['dsh:session-33b65ffa…']` 有 `doing/result` 摘要且 `sessionMeta.updatedAt` 为 17:46，说明**白天摘要实际执行过**，但任务已 done 被跳过。
  - `wi:b080ed3978`（大总管助手重装…）对应任务已 `done`，`groups` 含 `dsh::D:/DSH Workspace`、`sessionCount:13`。PPT、go2、JEPA、Skydive、价格等 DSH 新会话都归进该组，被旧 done 任务吞掉。
  - 审计 `progress_synced`：16:14–16:57 多次 `tasksChanged:0`（如 16:35、16:46、16:57）；当天三张补卡 `task-1798537049917-2995`（简历）、`task-1798537239783-2235`（PPT）、`task-1798537239806-750`（go2）的 `source` 都是 `agent`、创建时间 17:37–17:40，是老板追问后手工补录；唯一 `insight` 自动建卡是 17:54 误派临时会话产生的 `task-insight-387a638f36`。
- 复现：夹具 ledger 含 `status=done`、`groups:['dsh::D:/DSH Workspace']` 的旧工作项；同一工作区新会话进入进度的摘要/归并/应用。修复前：旧 item 被更新、`tasksChanged=0`、无新卡；修复后见 `test/progress.mjs` 第 13 项（新会话不并入旧项、未关联、带 sessionId 立卡后持续更新且不重复建卡）。

### 2. 根因二：缺少独立的「今日新会话/变更会话」发现层与固定输入，发现只看板不汇报，也没有审计

- `runProgressSync` 的职责只是增量改看板：审计 `progress_synced` 只有 `scanned/changed/summarized/tasksChanged/created/remaining`，**没有会话 id/标题/工作区/未立卡原因/盲区**；没有逐会话发现基线。
- E2 心跳（`lib/engine.js` 的 schedule 分支）只注入任务看板快照/关注查看队列/暂停复查/运行工作单/停滞提醒，**没有任何今日会话清单**；提示让模型自行决定看什么，模型靠临时脚本读文件。17:18 巡检时大总管确实看到过 33b65ffa 的 mtime，但没有读正文；17:18–17:33 回复“其他任务都读过了”“没有发现需要新立卡的新任务”。不能只归因“模型粗心”：程序没有把强制输入、证据和审计责任交给它。
- 今天审计 673 条中没有任何 `session_discovery` 类记录，无法审计扫了哪些工作区、漏了哪些、为什么没立卡。

### 3. 根因三：mtime 被当真实更新时间、改名/续写没有变成可核实的“变化”

- `readDshSessions`（`lib/insight.js`）原来 `updatedAt: st.mtimeMs`；`sessionFingerprint` 含 `updatedAt/userCount/lastAssistant.length/title`。`parseDshSessionLog` 能取最后 `session/title`，但不产出真实事件时间、消息计数、结束状态。
- 真实：`session-7d376310…` 最后事件为 12-25 23:52，但 mtime 12-29 04:01 被触碰 → `sessionMeta.updatedAt=1798488074156`（04:01），被当作新变化；简历日志 17:20 有第二次 `session/title`（旧标题「你去笔记本的dsh把我的简历怎」→《简历内容更新与投递准备》），17:36 有新消息/文件，但只看任务看板或旧标题的轮次不会重读。注意：`readDshSessions` **本来就遍历全部工作区**，不是“只扫默认工作区”的问题；问题是真实活动口径、归属层和发现层。

### 4. 根因四：关注项与 DSH 日程互不可见

- `lib/proactive.js`/`lib/watch.js`/`lib/engine.js` 只读写 `watches.json`；`lib/sources.js` 的 `scanSchedules` 只把 `schedule.json` 用于过期/即将执行提醒；仓库中没有任何对账代码。
- 真实：`watches.json` 的 JEPA `w:fb53412b7f`（daily 09:00）在 DSH 12:07 取消/删除跟进日程后仍保持 `enabled:true`，直到 17:40 才被人工暂停；价格 `w:c970ce3b74` daily 09:00 仍启用，而 `schedule.json` 中 `schedule-93cdf59a…` `rrule=RRULE:FREQ=DAILY`、`scheduledAt=2026-12-30T02:00:00Z`（每日 10:00）仍 active；Skydive `schedule-83896cd5…` 每日 09:00 active；硬件到货 `schedule-495ca3f8…` 12-27 单次已过期。两套时间/口径不同，09:21 大总管报告只有京东和失效源，没提 DSH 10:30 的拼多多回写。

### 5. 根因五：自评没有真实执行结果输入

- `trigger_done`/`insight_tasks_synced` 等审计只代表调度/投递跑了；owner 会话真实结果在 `turn/end`：实测 `session-a24b5162…` 共 122 个 `turn/end`，`completed` 86、`error` 36（失败率 35.3%）；错误样例 `{"type":"turn/end","time":1798305187310,"data":{"reason":{"kind":"error","error":{"message":"Connection error.: ... ECONNRESET","code":"TRANSPORT"}}}}`；12-27 01:13 起至 12-28 07:16 多次失败。E2 提示完全没有这些数字，模型只能凭调度器仍在触发作「三天多都正常」的自评（与 10:27 独立复盘不符）。

### 6. 根因六：旧记录被当新结果周期性补报

- `finalizeInsight` 的 `newResults` 只认 `fresh` 会话与 `resultsSeen` 差异，但没有「会话真实活动足够新」门槛，也没有清理过期 `pendingResults`。12-27 额度/积压导致旧会话在 12-28 21:25 才首次被摘要并积压 17 条 `pendingResults`；12-29 04:01 `insight_results_delivered count=5 tasks=[各助手“回一句 OK”的通道测试…]` 把 12-27 旧测试补报；当前 `pendingResults` 仍有 10 条旧结果会被后续继续投递。

## 二、修复设计（已实施）

1. **真实会话口径**（`lib/dsh-session-log.js`、`lib/insight.js`）
   - `parseDshSessionLog`：新增 `meta.lastEventAt`（最后带 `time` 的事件）、`eventCount/userCount/assistantCount`、`lastTurnEndAt/lastTurnEndKind/outcome`（completed→done，error→failed，其它保留）；标题取最后一个 `session/title`。
   - `readDshSessions`：`updatedAt = lastEventAt || mtime`；可选 `stats` 统计根目录/工作区/会话目录/归档跳过/无日志/解析失败/空会话/已读；`makeSession` 透传附加字段；`sessionFingerprint` 纳入消息/事件/结束状态，mtime-only 不再产生新指纹。
2. **今日新会话/变更会话发现**（新增 `lib/session-discovery.js`）
   - 全工作区 DSH + opencode + Hermes；owner/子会话排除；读不到/不存在的源（DSH 根目录、opencode/Hermes DB）与未接入的 Antigravity 全部写入 `blindSpots`，不静默无结果。
   - 基线 `state.sessionDiscovery.sessions`；按真实 `updatedAt`/标题/消息计数/outcome 对比出 `new/renamed/newMessages/activity/completed`；首次历史会话只建基线；只保留今日索引；旧会话 mtime 变化 = 0 变化。
   - `buildSessionDiscoveryBlock` 固定输出：扫描日期/源/工作区/读会话数/盲区、变化数分类、每个会话证据（title、agent、cwd、最后活动时间、用户/助手/事件数、状态、摘要）、已关联任务或 ⚠ 未关联、强制逐项处置与「未关联任务/不立卡原因」输出，明确禁止无证据说“没有新任务/都看过/一切正常”。
   - E6 `checks.discovery`（默认 true，旧 triggers 自动补 discovery/progress）；`runSessionDiscoveryNow` 入箱稳定 dedupeKey 的 `noJudge` 候选（新建/改名/新完成）并随现有 E6 批量投递；成功入箱后才标记已通知并保存 `state.sessionDiscovery`；每轮审计 `session_discovery`（来源/工作区/读取数/今日变化分类/unlinked/blindSpots/candidates/added/delivered）。新消息/活动只进今日清单不逐条打扰。
   - E2 心跳只读 preview 并固定注入块（不提交基线）；E6 提交。
3. **进展归属修正**（`lib/progress.js`、`lib/insight.js`、`index.js`）
   - `mergeProgressItems`：`sessionOwner`/item `sessionKeys` → 显式任务 `sessionId/sessionIds/sessionKeys` → 旧补卡标题归一化匹配（去括号/标点、≥6 字包含）→ 仅对应任务仍活跃且无 `sessionKeys` 的旧项一次性绑定；不再按 cwd 无条件归并。未匹配会话只更新 cache/meta 并记 `unlinked`，由发现层通知大总管决定立卡/并入/不立卡，不污染旧任务。
   - `applyProgressToTasks` 按 insightId 或会话绑定找任务，写回 `sessionKeys/sessionIds/sessionId`；不自动 done、不改 paused/done/review/人工状态。
   - `latestItemActivity` 优先 item 绑定的 `sessionKeys`；`dazongguan_task add/update` 支持 `sessionId/sessionIds` 并显示；帮助同步更新。
4. **关注 ↔ DSH 日程对账**（新增 `lib/watch-schedule.js`、`lib/watch.js`、`lib/engine.js`、`index.js`）
   - 只读 `<DSH_HOME>/storages/schedule.json`，按 `scheduledAt`+重复规则定 active；主题匹配排除机器配置泛词/“进展、日报、简报”等泛词，标题特征词（如“围棋”）单命中即可。
   - 两边 active 同主题 → `duplicates` 仅提示与建议（保留 DSH 日程权威口径、可 `dazongguan_watch update id=… enabled=false`），**不擅自取消**；价格关注等老板决定。
   - 曾关联的 DSH 日程消失/过期而 watch 仍启用 → E6 apply 自动 `enabled=false` + `scheduleSync` + 审计 `watch_auto_disabled_schedule_gone`（E2/E6/list 明示）。反向（watch 已停、匹配日程仍 active）→ `reverse` 提示，不写 DSH 日程。`schedule.json` 缺失/读取失败 → 报盲区不改 watch。
   - E6 每轮 apply；E2 只读报告并固定注入块；`dazongguan_watch list` 追加短提示。
5. **真实执行健康**（新增 `lib/exec-health.js`、`lib/engine.js`）
   - 读 owner 会话日志 `turn/end` 统计 72h/今日成功/失败/其它、失败率、错误原因分布、最近失败；结合审计 `trigger_start` 与维护/盘点/投递/进展同步失败类型；日志缺失/读失败报盲区。
   - `buildExecHealthBlock` 固定注入 E2；明确「调度次数≠执行成功」「提到是否正常必须引用真实成功/失败轮次与失败原因，禁止只凭调度次数说一直正常」；E2 审计 `exec_health`。
6. **旧结果 24h 防重报**（`lib/insight.js`、`lib/engine.js`）
   - `RESULT_FRESH_MS=24h`、`isFreshActivity`、`filterStaleNewResults`、`resultUpdatedAtOf`；`finalizeInsight` 只对真实 `updatedAt` ≥ now-24h 的会话生成新结果并带 `updatedAt`；过期 `pendingPrev` 不进入 pending。
   - `deliverInsightSummary` 投递前过滤 `newResults` 中真实会话活动超过 24h（或缓存可判定过期）的条目，保存时从 `pendingResults` 移除并审计 `insight_results_stale_dropped`；已投递 key 不回流。
7. **测试与隔离**
   - 新增 `test/discovery.mjs` 16 项：全隔离 DSH_HOME + 临时 store；覆盖跨工作区发现/证据/盲区、mtime-only 零变化、改名不误算新消息、新消息不打扰、新完成候选、sessionId/标题关联、关注↔日程匹配与 apply/只读/缺失、执行健康、旧结果两轮不重报、E6 发现审计+投递+基线+第二轮不重复、E2 三类固定输入。
   - `test/progress.mjs` 14 项（更新归属规则断言 + 新增 2026-12-29 回归：旧 done 任务不吞同目录新会话、显式 sessionId 卡被更新不重复建卡）。
   - 更新 `test/smoke.mjs`、`test/maintenance.mjs`、`test/session-rollover.mjs` 的字段/默认值断言；`package.json` test 加入 discovery。
   - 保留此前凌晨 03:00–03:59 盘点窗口隔离（maintenance/alerts nightlyReconcile done）与 `test/cards.mjs` 5 项。

## 三、改动文件

- 修改：`index.js`、`lib/dsh-session-log.js`、`lib/engine.js`、`lib/insight.js`、`lib/progress.js`、`lib/store.js`、`lib/tool-help.js`、`lib/watch.js`、`package.json`、`test/maintenance.mjs`、`test/progress.mjs`、`test/session-rollover.mjs`、`test/smoke.mjs`、`README.md`、`README.en.md`、`CHANGELOG.md`、`docs/DETAIL.md`
- 新增：`lib/session-discovery.js`、`lib/watch-schedule.js`、`lib/exec-health.js`、`test/discovery.mjs`、`docs/issues/2026-12-29-session-discovery-gap-fix.md`
- 未改版本号、未发版。

## 四、验证（修复前后对比）

- **修复前复现（真实只读证据）**：16:14–16:57 `progress_synced tasksChanged:0`；简历摘要已在 ledger 但无新卡；审计无 `session_discovery`；价格 watch 与 DSH 日程同时启用无提示；JEPA watch 在 DSH 日程删除后仍启用（至 17:40 人工关）；04:01 新结果又投 5 条 12-27 旧通道测试。
- **修复后夹具回归**：
  - 同样旧 done 工作项 + 同工作区新会话 → `mergeProgressItems` 旧 item 保持 done/sessionCount/samples 不变、不新增 item；`unlinked` 准确列出；不给未关联会话自动建噪音卡；带 `sessionId` 的任务被绑定并更新 `progressNote`，`created=0` 不重复建卡。
  - 两个工作区新会话均被发现并带证据（简历标题/旧→新、用户/助手/事件计数、工作区、最近摘要）；旧会话 mtime 被触碰 = 0 变化；改名只记 renamed 不计新消息；新消息只进摘要；新完成生成候选；重复扫描不重复候选；读取不到 DSH 根/opencode/Hermes/Antigravity 全部列盲区。
  - 价格关注只匹配价格日程（不误配 Skydive）；JEPA 不误配；价格两边 active 只提示重复、不自动关；曾关联日程缺失的 JEPA watch apply 自动暂停并审计一次；反向 watch 停/日程 active 明确提示；缺 schedule.json 不改 watch。
  - 执行健康：15 轮 = 11 成功 + 4 失败（429 QUOTA），72h 窗口外旧失败不计；提示块带失败率/原因/最近失败/调度次数与禁止只看调度自评；缺日志明确盲区。
  - 旧结果：旧通道测试条目在首轮投递被过滤并审计 `insight_results_stale_dropped`，只投新结果；第二轮不再出现；`pendingResults` 不再保留旧 key。
  - E6 隔离 tick：审计出现 `session_discovery`（DSH 2 工作区/today/new/unlinked/blindSpots/added），发现候选事件带 `sess-disc:` dedupeKey 并投递，基线落 `state.sessionDiscovery`；第二轮 `added=0` 不重复投递；JEPA 同步暂停、价格只关联不关。E2 心跳提示同时含「执行健康 · 实测」「今日新会话 / 变更会话」「关注 ↔ DSH 日程对账」三块，含真实失败 4 轮、今日变化与未关联任务、价格重复提示与禁止无证据说没有新任务的规则。
- **热重载后真实环境只读核查（2026-12-29 18:25–18:26 +08，未重启 DSH）**：`plugin_manager set_plugin include:dazongguan` 停用再启用（application=applied；既有 uavs-studio-mcp token 警告与本次无关）。18:25:03 真实 E6 巡检已执行新代码并审计：①`session_discovery`：DSH 12 个工作区/读取 12 会话（sessionDirs 2488、archivedSkipped 1862、emptySkipped 35）、opencode 0、Hermes 1、Antigravity 列盲区；今日 12 个变化（新建 6、新消息/活动 6、其中完成 4）、未关联 9、候选 12 全部入箱并 delivered=true；state.sessionDiscovery 写入 2026-12-29 索引（12 条基线）。②`watch_schedule_duplicate`：价格 watch 已关联 DSH 日程 `schedule-93cdf59a…`《每日10点内存与SSD查价并更新曲线》（next 2026-12-30 10:00），仍保持 enabled=true（未擅自取消），JEPA watch 保持 false 未误动；触发摘要含「关注对账：重复 1」。③热重载后审计无 error/fail 类记录，tasks 总数仍 26（未重复建卡）；大总管已收到 12 条发现证据并在 18:25–18:26 把 go2 任务补上 `session-8fdda42e…`、把本轮开发任务 `task-1798537668553-1030` 补上 `session-7d376310…`，简历与 PPT 旧补卡此前已按标题关联，说明发现→固定输入→任务关联闭环在真实环境生效。④E2 在本轮热重载后尚未到下一次整点（下一轮 19:xx），其固定块由隔离 E2 引擎测试验证通过。
- **命令与结果**：`node test/discovery.mjs` → 15 checks passed；`node test/progress.mjs` → 13 checks passed；`npm test` → **21 套全部通过**（EXIT=0；日志 `D:\DSH Workspace\.tmp\npm-test-final.log`；其中 smoke 13、session-rollover 6、maintenance 16、progress 13、discovery 15）。另：`node --check` 全改动文件通过；README 双语表格检查通过（tableErrors=[]）、中英文 README「老板」计数 0、`git diff --check` 通过。

## 五、需要老板决定 / 后续

- 价格关注 `w:c970ce3b74`（大总管每日 09:00）与 DSH 日程《每日10点内存与SSD查价并更新曲线》（每日 10:00）同主题重复：现实现只提示与建议，不擅自取消。建议保留 DSH 日程作为权威口径，暂停大总管价格关注（`dazongguan_watch update id="w:c970ce3b74" enabled=false`）；是否暂停由老板决定。
- JEPA：DSH 日程已在 12:07 删除，关注项已于 17:40 手动暂停；新逻辑对以后同类「曾关联日程消失/过期」会自动同步暂停并审计。
- Skydive：目前只有 DSH 日程 active、无大总管 watch，不重复；无需动作。
- 本轮不需要重启 DSH（热重载插件即可），未发布新版本。


## 六、老板复查：自查发现并修复的同类问题（2026-12-29 第二轮）

按要求“再检查一圈、看看有没有同类问题”做了代码 + 真实数据只读复查，确认并修复以下问题（均加隔离回归）：

1. **同名 done/paused 旧任务仍可能吞掉新会话**：上一轮加的“旧补卡标题匹配”在 `lib/progress.js` 和 `lib/session-discovery.js` 里未限制任务状态——新会话若与一个已完成/暂停任务同名，会被判为已关联，进展同步因 done/paused 跳过且不报 unlinked，等于换条路复现原 bug。现改为：显式 sessionId/sessionKeys 关联不受影响；标题 fallback 只认尚未 done/paused 的活跃任务；旧分组 fallback 仍要求任务活跃。测试：discovery 同名 done/paused 不算关联、活跃任务才算；progress 同名 done/paused 不吞新会话。
2. **进展同步会擅自改大总管/老板手工建的任务状态**：`applyProgressToTasks` 对 source=agent 的人工任务首次绑定时因无 autoProgress 基线，会把 waiting 改 doing/review，或把下一步改成自动值。现改为人工任务（`source` 非 insight）只更新 `progressNote/progressAt`，绝不改 status/nextStep、不写 autoProgress；只有洞察自动建的卡允许自动推进。测试：waiting 人工任务保持 waiting/下一步不变、进展说明更新。
3. **真实执行状态仍可能挂着上一轮的 failed/done**：`parseDshSessionLog` 只看最后一个 turn/end；失败后老板又发新消息或新 turn/start（本轮尚未结束）仍显示失败，影响发现块状态/完成判定。现记录轮次开始时间：`lastTurnStartAt > lastTurnEndAt` 时 outcome 置为空（进行中），保留上一轮 kind 供排查。测试：失败后新 turn/start+user 消息 → 进行中。
4. **非 DSH 会话（opencode/Hermes）完成/失败变化不一定进入指纹**：`sessionFingerprint` 只加了 outcome/turnEndKind，而这两源用 stateHint（makeSession 不写 outcome），状态切换若不伴随 lastAssistant 长度变化可能漏同步。现纳入 `stateHint`；测试 stateHint running→done/failed 指纹改变。
5. **失效日程自动暂停后，手动重新启用会被同一旧关联反复自动暂停**：`reconcileWatchSchedules` 自动暂停后仍保留 dshScheduleId，若老板手动重新开启该关注，下轮又因旧 schedule 不存在被关。现自动暂停时把失效关联写入 `scheduleSync`/审计并从 watch 清空 `dshScheduleId/dshScheduleTitle/dshScheduleSyncedAt`；老板重新启用后不再被同一失效关联反复暂停。测试覆盖重新启用保持启用。
6. **手工/agent 任务（带 sessionId 但无 insightId）会被停滞检测误报**：E2/E9 卡住提醒和任务看板停滞小时数只看 insightId→工作项/任务自身 updatedAt，不看新加的 task.sessionId/sessionKeys；绑定会话还在活跃也可能被报停滞。新增 `latestTaskActivity(task,item,ledger,fallback)`：任务会话（sessionMeta 按 id/key 匹配）→工作项（sessionKeys/旧 groups）→任务时间，E2/E9/看板三处统一使用；测试覆盖三条回退。
7. **派活归口提示仍只按同目录猜原会话**：`buildAgentDirectory` 的任务归口只按 item.groups 找同组最近会话，任务已显式带 sessionId/sessionKeys 时仍列出同目录其他会话候选，易回错会话。现优先显示“已绑定原会话：<id>（标题）”；未绑定时才用 item.sessionKeys（无则旧 groups）列候选。测试 `test/insight.mjs` 覆盖绑定任务只给绑定 id，旧尾斜杠/空 cwd 分组测试保留。
8. **执行健康审计计数可能被截断而不自知**：`loadAudit(12000)` 达到上限时计数可能偏低。现返回 `auditTruncated`，命中时在固定块明确提示“审计达到上限，更早计数可能不全”，不把缺数当正常。
9. **展示口径小修**：发现摘要/块把“新完成”写成“其中新完成 N”，避免与新建/活动并列相加产生误解；早于今天创建但今天有新活动的会话记为“今日新活动”而非“新会话”（上一轮已加并测试）。真实待投递旧结果只读核对（18:30）：10 条中 7 条超过 24h（12-27 旧通道测试）会在下次洞察投递时丢弃，3 条为近 24h 未投结果（短剧 18:13、摄像头/3D 12-28 22:44）保留。

**同类残留（未改，属设计边界/需另立大改）**：
- 夜间「了解你」`groupSessions/mergeWorkItems` 仍按 `agent+cwd` 粗分组并把同组会话送 LLM，一个工作目录里多主题无法拆成多个工作项；旧 done 台账项可能继续混合摘要。它现在**不再能静默吞掉新会话**（白天 progress 不再按 cwd 归并 + 今日发现独立通知 + 新卡按 sessionId 绑定），但若要求夜间归并也精确按会话归属，需要重构洞察工作项/LLM 输出协议，属于较大改动，建议先报老板确认再做。
- Antigravity 尚无稳定会话读取器，仍在每次发现块的 `blindSpots` 明确列出（未静默）；失败告警扫描里 DSH 失败项用真实 `lastEnd.time` 作 createdAt，旧失败不会被 mtime 触碰误报；但 DSH/opencode/Hermes 以外的新 agent 若接入，需要各自增加读取器/失败信号。
- 热重载后大总管运行时把新会话 `session-6d74693b…` 绑定到了已 done 的 `task-insight-b080ed3978`（原有手工动作，非本轮代码写入）；该任务后续进展同步会按 done 规则跳过。建议大总管复核这条关联是否应改为新卡或拆分，避免旧完成卡接住新工作。

**第二轮验证**：`test/discovery.mjs` 16 项、`test/progress.mjs` 14 项、`test/insight.mjs` 22 项；全量 `npm test` **21 套全部通过**（EXIT=0，日志 `D:\DSH Workspace\.tmp\npm-test-selfcheck.log`）。第二轮修复提交、文档同步与热重载验证见提交记录与内部执行记录。

**第二轮提交与热重载实测**：代码+`CHANGELOG`/`DETAIL`/本说明提交 `54c8ff4` 已推送 `origin/main`。再次用 `plugin_manager set_plugin include:dazongguan` 停用→启用热重载（`application=applied`，未重启 DSH）后，真实 E6 于 **18:41:25–18:41:34** 执行新代码：`session_discovery` 审计扫描 DSH 12 工作区/12 会话、opencode 0、Hermes 1、盲区仅 Antigravity；今日 12 变化（新建 6、新消息/活动 8；其中新完成 5）、未关联 7、`added=0`（基线已存在，不重复通知）、`delivered=true`；触发摘要含新口径「其中新完成 5」「进展同步 核对 1 个新变化，更新 1 条任务」「关注对账：重复 1」；state.sessionDiscovery 更新于 18:41:25；价格 watch 仍启用并保持 DSH 日程关联，JEPA 仍暂停；热重载后审计无 error 类记录（近 6 分钟）。

## 七、运行中复查：20:06 真实状态与误报清理

- **E2 新固定块已真实送达**：只读 owner 会话日志确认 19:18:58 的心跳提示包含「执行健康 · 实测（114 轮/成功 78/失败 36，今日 36 轮全成功）」「今日新会话 / 变更会话（2026-12-29，DSH 12 工作区/12 会话、Hermes 1、opencode 0，Antigravity 盲区）」「关注 ↔ DSH 日程对账（价格与 DSH 每日 10 点重复，JEPA 已停）」三块；大总管在 19:20:49 的回复逐项处置了 12 个今日会话（6 个已关联、3 个日常/已叫停不立卡、3 个误开临时会话不立卡），引用了真实失败统计并汇报了 4 项暂停复查。
- **发现功能误报（大总管在回复里指出）**：三个误开临时会话（`session-a99ac07f…`《大总管会话漏读根因分析与修复》、`session-5f962a65…`《大总管会话发现漏报根因修复》、《停止任务并交接原维护会话》）被列为今日新会话且前两个仍显示「进行中」。只读日志查实：这两个会话是在 17:54 被直接停掉/进程被中断的，日志只有工具调用，**从来没有 `turn/end`**；原展示把它当成「进行中」是状态口径误报（不是新任务）。已修：
  1. `lib/session-discovery.js` 新增 `statusLabelOf`：DSH 会话日志没有任何 `turn/end`（`lastTurnEndAt=0`）时显示「未收尾/可能已中断（日志无 turn/end）」，不写「进行中」；`lastTurnEndAt` 写入今日索引与候选摘要。E2 块、候选摘要、`discoverySummaryText` 同步。
  2. 新增「已核实不立卡」登记：`dazongguan_task action=no_card`（带 `sessionId`/`sessionIds` + `reason`，原因必填）→ `recordSessionNoCard` 写入 `state.sessionDiscovery.noCard` 与当日索引项、审计 `session_discovery_no_card`；发现块/摘要把该会话标「已核实不立卡：原因」并从「未关联任务」计数剔除，不再每小时重复催；原因落盘可审计。E2/E6 块说明已同步教大总管使用。
  3. 新增隔离回归 `SELF-REVIEW 2026-12-29: 无 turn/end 的未收尾会话不谎报“进行中”；no_card 登记原因后不再重复算未关联`（discovery 17 项）；全量 `npm test` 21 套通过（日志 `D:\DSH Workspace\.tmp\npm-test-livecheck.log`）。
- **真实待投递核对**：`filterStaleNewResults` 对真实 10 条 pending 结果只读验证：7 条 >24h（12-27 旧通道测试）下次投递会丢弃并审计，3 条近 24h（短剧 18:13、摄像头/3D 12-28 22:44）保留；`progressSync` 已无 `unlinked`，真实任务 26 张；`state.sessionDiscovery` 基线覆盖 12 个会话，`sess-disc:` 事件 13 条全部 delivered。
- **提交与热重载实测（20:12–20:15）**：第三轮代码提交 `69ffdd7` 已推 `origin/main`；再次热重载后通过真实 `dazongguan_task action=no_card` 登记 6 个已核实不立卡会话（价格：日常比价由 DSH 10:00 日程与关注跟踪；Skydive：每日简报由 DSH 09:00 日程跟踪；JEPA：老板已叫停；三个误开临时会话：已停止、只读/交接无文件改动无交付），4 条 `session_discovery_no_card` 审计入账、`state.sessionDiscovery.noCard` 6 条。真实 E6 于 **20:14:54–20:14:57** 执行：触发摘要显示「今日变化 12 个会话…；未关联任务 0；已核实不立卡 6」，发现块对 a99/5f 显示「未收尾/可能已中断（日志无 turn/end）｜已核实不立卡：…」；`added=0`、无 error 审计。20:06 只读核对待投递旧结果 10 条中 7 条 >24h 将过滤、3 条近 24h 保留；`sess-disc:` 事件 13 条全部 `delivered`；`tasks` 仍 26 张无新增重复卡。E2 下一次整点尚未到，但 19:18 真实心跳已确认三类固定块送入 owner 会话且大总管 19:20 回复逐项处置 12 个会话。
