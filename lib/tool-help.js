// 大总管各工具的完整用法原文：平时不进入工具列表，由 dazongguan_help 按需读取。
// 说明文本移出 schema 只为省每轮固定 token，信息本身完整保留；修改工具用法时同步更新这里。
export const TOOL_HELP = {
  "dazongguan_status": "查看大总管的状态：启用与否、上次巡检、事件记录、用户习惯、LLM 用量。",
  "dazongguan_run": "立即执行一次大总管巡检（全部事件规则）。可传 triggerId 只跑某一条规则。",
  "dazongguan_backup": "查看或立即执行大总管「Agent 数据备份」。备份开关默认关闭，需在设置页打开；打开后首次自动全量、之后每天定时增量，旧备份永不自动删除。action=status 看开关/上次结果/占用/下次时间；action=list 列最近备份时间点；action=run 立即做一次（首次全量、之后增量；开关没开时不会执行）。备份包含凭证，目录只允许当前用户访问；一键还原会结束并重启 DSH，只能由老板在设置页勾选类别并确认，不要用本工具触发。",
  "dazongguan_inbox": "列表大总管的事件记录（未读+待确认；旧收件箱已下线，底层事件仅作去重/投递记录）。可按状态、类型过滤。返回 id 供 ack/confirm 使用。",
  "dazongguan_ack": "把一条大总管事件记录标记为已读/忽略/完成（read/dismissed/done），或恢复未读（new）。",
  "dazongguan_confirm": "确认执行一条 awaiting_confirm 的事件记录（会按事件配置的动作投递会话 / 新建会话 / 通知等）。",
  "dazongguan_dossier": "任务档案（大总管深入调研后的任务理解）：action=get 读档案；write 写/更新档案（origin 初衷 / requirements 需求 / design 设计 / changes 变动 四节必填，另 criteria 完成标准 [{text, check:\"auto\"|\"boss\"}]、sources 出处；时间节点：startedAt 开始、due 截止/计划完成、nextAt 下一节点时间、nextNode 下一节点做什么）；list 列出建档情况。洞察发现任务后，先用工具调研（会话原文/文档/git/现状）再 write。档案会直接显示给老板：四节必须说人话，先白话讲清为什么做/做什么/做到哪一步，技术词当场解释，原始日志/路径/代码关键词放出处或明确标出的技术细节。",
  "dazongguan_task": "管理大总管的任务看板（任务总账）：add/list/update/archive/remove。状态 todo/doing/waiting/review/paused/done。paused=已暂停（条件未达/等硬件/等外部结果/老板让冻结）：恢复条件写 resumeWhen；暂停期间不进「在跑/等你决定」、不催、不派活，等条件满足或老板说恢复再改回。每次心跳都要实测暂停任务的恢复条件并用 update 带 resumeCheckNote 记下结果；满足时同时把 status 改 doing，再回原 agent 原会话续跑。能自动检查的暂停条件请写 resumeProbe（白名单：pythonModules/http/tcp/file/manual）+ resumeEveryMinutes，由任务运行时确定性调度；done 任务可用 doneProbe 自动验收。archive=把已完成/不再展示的任务隐藏归档（保留数据）。状态与下一步由大总管/老板维护；仅有效 auto 任务在实况证据明确时才由进展回流更新，manual/observe 只更新实况；不再因 source=agent 或旧 autoProgress 基线冻结。add/update 可用 pinnedFields 锁定 status/nextStep（数组；[] 解锁）；可用 advancePolicy 设置单任务推进策略：manual（默认，等用户手动推进，不自动推，只更新实况）/ auto（明确允许自动推进）/ observe（只采集实况，不提醒不推进）；dispatch 来源任务默认 auto；全局默认可在设置页“任务默认推进方式”或 dazongguan_prefs defaultAdvancePolicy 改，锁定字段不会被自动覆盖，只会写 syncConflict 提示；有效 auto 任务在老板于关联会话发新进展/让继续时可让 review/paused 自动回 doing（manual/observe 不会），完成只转 review 绝不自动 done。add/update 可带 sessionId/sessionIds 关联原会话（今日会话发现逐项处置立卡/并入任务时带上；进度同步据此持续更新这张卡）。 no_card 用于今日会话发现里核实为“不立卡”的会话：带 sessionId 和 reason，登记后不再每小时重复当未关联任务催，原因写入审计 session_discovery_no_card。title/nextStep/notes 会直接显示给老板，必须说人话：标题说清在做什么；nextStep 说清谁等谁、要不要老板做什么；notes 第一句先给结果/影响，别堆代码名、PID、原始日志或内部任务 id。",
  "dazongguan_work": "任务运行时工作单（N15）：list 看待处理工作单；receipt 回执结果。收到【任务运行时工作单】后，每张必须实际处理并调用 action=receipt（id、outcome=done|blocked、summary 白话写清做了什么/卡在哪）；不回执会一直挂着并被重新催办。",
  "dazongguan_reconcile": "每晚 03:00 任务状态盘点专用：status 看当前盘点；trigger 在老板要求时立即发起一轮（下一调度节拍投递，不受03点窗口限制）；mark_review 把证据冲突/无法核实的一项标为「待老板核对」（不改任务状态）；clear_review 核实无问题后清标记；missing_added / missing_ignore / missing_review 处理「台账/档案有登记但看板无对应任务」的漏项候选（已补回任务留痕、确实无需补、留待老板核对）；finish 结束盘点并解除自动动作与备份冻结。收到【每晚状态盘点】后，全部任务和漏项核对完必须调用 action=finish runId=<本轮id> summary，否则盘点会冻结到15分钟超时。除 status/trigger 及盘后补记 missing_added 外，写动作必须带提示里的本轮 runId，防超时旧轮误操作新一轮。",
  "dazongguan_session": "同一个大总管换一个干净的工作会话（不是换人、不是继任）：旧会话太长/上下文压力大，或老板说「换一个新会话」时，用 action=rotate 请求。系统会在当前这轮回复结束、旧会话空闲后，新建另一个名为「大总管」的会话，让它按需读任务看板/了解我/档案等持久配置，并把旧聊天里没落盘的口头小事提炼成待核实线索带入，切换后立即做一次巡检；旧会话归档留查。action=status 看当前切换请求/上次结果。",
  "dazongguan_insight": "查看/修改「了解你」工作台账：list 列出工作项（状态/摘要/下一步），setStatus 改工作项状态（continue=需要继续推进 / waiting=等待中 / done=已完成），并同步任务看板。",
  "dazongguan_dispatch": "把任务派给其他 agent（agent-mesh 任务总线），或让它继续之前的对话：action=send 发给 opencode / hermes / dsh / antigravity（Antigravity CLI）/ antigravity-desktop（Antigravity 桌面版，需先启用 agent-mesh bridge sidecar，像用户本人一样发消息并读回复）（跨机写 d70/opencode；不带 session=新建会话，带 session=续接之前的对话）；sessions 列出该 agent 最近的会话（opencode、antigravity-desktop 走 mesh；dsh 在 agent-mesh 0.3.0+ 优先用原生会话列表，旧网关自动回退了解你会话索引列出近期会话的标题/工作区/id，用于找回「大总管开发和维护」等原维护会话）；status 查任务进度/结果；agents 看各 agent/子角色分工、当前忙闲与派活规则（派活前先查它）；tasks 看最近任务；cancel taskId=<mesh任务id或带meshTaskId的本地任务id> 取消运行中的本地 headless 派活任务（需 agent-mesh 0.3.0+，只支持其启动的本地 headless 子进程任务：hermes/codex/antigravity CLI/dsh headless；不支持桌面 IPC 注入/opencode/antigravity-desktop；成功会同步本地活动看板为 waiting 并停止跟踪/通知；0.2.2 旧网关明确返回不支持）。大总管随包依赖 @tanson515/agent-mesh（0.2.2+ 兼容旧网关；0.3.0+ 支持 DSH 原生会话列表与运行任务取消，并声明 DSH 0.4 兼容），未单独启用它时会自动加载来派活；网关仍不可用会返回检查/安装提示，不要当成派活成功。续接优先且防错派：同一任务/项目先回原负责 agent 的原会话（action=sessions 查标题/工作区拿 session id → send 带 session；带 existingTaskId 时工具会自动沿用任务记录里的原会话 dispatchSession/sessionId/sessionIds/sessionKeys）。传错 session 或改派给别的 agent 会被工具拒绝；dsh 不带 session 默认拒绝（会新建独立 headless 会话，先查 sessions）；确需在原 agent 新开会话（仅原会话过长/不可用）必须显式 newSession:true + cwd，并在 message 附交接总结/目录/已有文档。新开会话的 id 由任务跟踪自动回写（DSH headless 的 sessionId 为 null 时按派活时间+cwd+首条消息 hash 认领会话日志，写 dispatchSession 并清 pendingSessionBind）；工具回复会明确说「已自动续接原会话 X」或「⚠ 新建会话（不是续接）」，看到后者必须核实是否派错，不能当成已回到原会话。老板的活该由别的 agent 做时用它，不要自己硬做。派活会在任务页自动建一条记录：send 时必须带 taskTitle（说人话，≤30字，写清让谁做什么）和 taskSummary（一两句大白话说明要做什么/做到哪一步）；message 是给执行 agent 的技术说明，不要把原始长指令、代码/路径/内部编号直接抄进 taskTitle/taskSummary，否则界面会看不懂。缺省时系统会用简短白话兜底，不把指令原文铺到看板。",
  "dazongguan_watch": "管理「关注」清单（看外部世界：看什么话题、去哪里看、什么情况值得说、多久看一次）。action=list 查看；add/update 新增/修改（topic 关注什么必填；sources 去哪里看；condition 什么情况值得说；frequency hourly/daily/weekly；at HH:MM；weekday 1=周一…7=周日；agent 建议谁去看（只提示大总管，不自动派活；可空=大总管自己）；enabled）；remove 删除；record 是大总管到点查看后回写结果（id、taskId、summary 看到了什么、worthTelling 是否值得告诉老板、worthDoing 是否可能值得做、relatedTaskIds）。老板说「帮我盯着/关注 XX」「别盯 XX 了」「把 XX 改成每天看」时用 add/update/remove。topic/sources/condition/summary 会直接显示在老板的关注页和回复里，必须说人话：用日常话写清看什么、什么情况才值得说、看到了什么/对老板有什么用，别堆内部行话或网页原文。",
  "dazongguan_suggestions": "管理插件主动筛出的「值得做」建议：发现合格候选就立即发到大总管会话，**不限每天条数**；提示方式按设置 discovery.mode 三档（默认先提一嘴=不调研不动手；主动调研=先只读查清再汇报；主动做=无需等老板确认直接推进，但付款/发帖/对外发消息/删除/改生产等外部副作用仍先问老板）。action=list 看最近建议；respond 传老板的决定：{id, decision:\"accept\"|\"reject\", note?}；resume 是老板说「继续找值得做的事」时提前恢复被连续拒绝暂停 7 天的建议。只有老板明确说做/不做时才 accept/reject（主动做模式已自动 accept 的除外）；accept 会把建议关联到原任务或转成正式任务。不要替老板决定。非主动调研/主动做模式下，老板同意前绝不先调研、派活或动手（调研要花 token）。",
  "dazongguan_habits": "读取「了解你」提炼的用户习惯（用户习惯用哪个 agent / 子 agent 做什么类型的工作、身份安排、工作流程等）。大总管给建议或安排工作前先看这个。",
  "dazongguan_prefs": "读取或修改大总管设置：LLM 预算、投递会话、分析范围、事件确认级别、「值得做」方式与新任务默认推进策略。老板说「以后发现值得做先自己调研/直接去做/还是先问我」时用 discoveryMode 改：ask=先提一嘴（默认，不调研不动手）、research=主动调研（只读查清再汇报）、do=主动做（直接推进，外部副作用仍先问）。defaultAdvancePolicy 改新任务默认推进策略（manual/auto/observe；默认 manual 等用户手动，显式单任务 advancePolicy 优先）。注意：主动建议评审随「每晚维护」运行（设置页可改开关/时间/子项），不再单独配置频率；触发规则页只有心跳巡检和任务与会话巡检。",
}

export const TOOL_HELP_NAMES = Object.keys(TOOL_HELP)

export function resolveToolHelpTopic(topic) {
  const raw = String(topic || '').trim()
  if (!raw) return ''
  const key = raw.startsWith('dazongguan_') ? raw : 'dazongguan_' + raw
  return Object.prototype.hasOwnProperty.call(TOOL_HELP, key) ? TOOL_HELP[key] : ''
}

export function toolHelpTopicNames() {
  return TOOL_HELP_NAMES.map((x) => x.replace(/^dazongguan_/, '')).join('、')
}
