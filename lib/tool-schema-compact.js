// 省 token 的工具 schema：模型每轮只看到短描述和关键参数提示；完整用法由 dazongguan_help topic=<工具简称> 按需读取（TOOL_HELP 原文保留）。
// 只压缩 description/参数说明文案，不改工具名、参数名、类型、枚举、必填项或执行逻辑。
const DESCRIPTIONS = {
  dazongguan_status: '查看大总管状态：启用、上次巡检、事件、习惯、LLM 用量。',
  dazongguan_run: '立即执行一次巡检；可传 triggerId 只跑一条规则。',
  dazongguan_backup: 'Agent 数据备份：action=status|list|run；开关在设置页，还原只能在设置页由用户操作。',
  dazongguan_inbox: '列出事件记录（未读+待确认）；可按 status/kind 过滤，返回 id。',
  dazongguan_ack: '把事件记录标为 read/dismissed/done，或恢复 new。',
  dazongguan_confirm: '确认执行一条 awaiting_confirm 事件记录。',
  dazongguan_dossier: '任务档案：action=get|write|list；write 必填 origin/requirements/design/changes，说人话、技术细节放出处。详见 dazongguan_help topic=dossier。',
  dazongguan_task: '管理任务看板：action=add|list|update|archive|remove|no_card；status=todo/doing/waiting/review/paused/done；paused 写 resumeWhen，恢复用 update doing+resumeCheckNote；字段详见 dazongguan_help topic=task。',
  dazongguan_work: '任务运行时工作单：action=list|receipt；收到工作单每张必须处理后回执。',
  dazongguan_reconcile: '每晚任务盘点：action=status|trigger|mark_review|clear_review|missing_added|missing_ignore|missing_review|finish；收到盘点必须 finish(runId,summary)。详见 dazongguan_help topic=reconcile。',
  dazongguan_session: '同一个大总管换干净工作会话：action=status|rotate；旧会话过长/压力大时用。详见 dazongguan_help topic=session。',
  dazongguan_insight: '查看/修改了解你工作台账：action=list|setStatus，setStatus 同步任务看板。',
  dazongguan_dispatch: '派活/续接（agent-mesh）：action=send|status|agents|tasks|sessions|cancel。同一任务优先回原负责 agent 原会话（带 existingTaskId 自动沿用原会话；错 session/跨 agent/DSH 无 session 拒绝；原会话过长才显式 newSession:true+cwd 新开；回复区分续接/新建）。action=cancel 可取消运行中的本地 headless 任务。详见 dazongguan_help topic=dispatch。',
  dazongguan_watch: '管理关注清单：action=list|add|update|remove|record；关键字段 topic/sources/condition/frequency/at/weekday/agent/enabled。',
  dazongguan_suggestions: '管理值得做建议：action=list|respond|resume；respond 仅在用户明确表态时调用。详见 dazongguan_help topic=suggestions。',
  dazongguan_habits: '读取了解你提炼的用户习惯。',
  dazongguan_prefs: '读取/修改大总管设置（LLM 预算、投递会话、范围、事件确认级别、discoveryMode、defaultAdvancePolicy 新任务默认推进策略）。详见 dazongguan_help topic=prefs。',
  dazongguan_help: '按 topic 查看大总管工具完整用法；无 topic 列出主题。',
}

// 只保留少量真正影响用法的参数说明；其余参数靠名称/枚举即可理解，完整说明在 TOOL_HELP。
const PARAM_HINTS = {
  dazongguan_task: {
    status: 'todo/doing/waiting/review/paused/done', resumeWhen: '暂停恢复条件（paused 必写）', resumeCheckNote: '心跳实测恢复条件后的结论',
    resumeProbe: '结构化恢复探针', doneProbe: '完成验收探针', sessionId: '原会话 id（关联任务）', sessionIds: '多个原会话 id', pinnedFields: '人工锁定字段 status/nextStep（[] 解锁，自动回流不覆盖）', advancePolicy: '推进策略 manual|auto|observe（不设跟随全局默认 manual；dispatch 任务默认 auto；manual 等用户手动，auto 允许自动推，observe 只观察）', no_card: '已核实不立卡原因（action=no_card 必写）',
  },
  dazongguan_dispatch: {
    action: 'send|status|agents|tasks|sessions|cancel', agent: '目标 agent', message: '任务说明', session: '原会话 id；续接首选用',
    existingTaskId: '关联任务 id，自动沿用任务记录的原会话', newSession: 'newSession：仅原会话过长/不可用时 true（勿同时传 session；dsh 需 cwd）', cwd: '工作目录（新会话/指定会话时）', wait: '同步等回复', taskId: 'mesh 任务 id（status/cancel）',
  },
  dazongguan_watch: { action: 'list|add|update|remove|record', topic: '关注什么话题（≤40字）', sources: '去哪看', condition: '什么情况值得说', frequency: 'hourly|daily|weekly' },
  dazongguan_reconcile: { action: 'status|trigger|mark_review|clear_review|missing_added|missing_ignore|missing_review|finish', runId: '本轮盘点 runId（写动作必填）' },
  dazongguan_dossier: { action: 'get|write|list', origin: '初衷（说人话）', requirements: '需求', design: '设计', changes: '变动', criteria: '完成标准 [{text,check:"auto"|"boss"}]' },
  dazongguan_backup: { action: 'status|list|run' },
}

function stripDescriptions(v) {
  if (Array.isArray(v)) return v.map(stripDescriptions)
  if (!v || typeof v !== 'object') return v
  const out = {}
  for (const [k, val] of Object.entries(v)) {
    if (k === 'description') continue
    out[k] = stripDescriptions(val)
  }
  return out
}

export function compactToolSchema(def) {
  if (!def || typeof def !== 'object') return def
  const out = { ...def }
  if (DESCRIPTIONS[out.name]) out.description = DESCRIPTIONS[out.name]
  if (out.parameters && out.parameters.properties && typeof out.parameters.properties === 'object') {
    const hints = PARAM_HINTS[out.name] || {}
    const props = {}
    for (const [key, val] of Object.entries(out.parameters.properties)) {
      if (!val || typeof val !== 'object') { props[key] = val; continue }
      const p = { ...val }
      const keep = hints[key] || (typeof p.description === 'string' && p.description.length <= 24 ? p.description : '')
      if (keep) p.description = keep
      else delete p.description
      if (p.properties && typeof p.properties === 'object') p.properties = stripDescriptions(p.properties)
      if (p.items && typeof p.items === 'object') p.items = stripDescriptions(p.items)
      props[key] = p
    }
    out.parameters = { ...out.parameters, properties: props }
  }
  return out
}

export function compactToolSchemas(tools) {
  return (Array.isArray(tools) ? tools : []).map(compactToolSchema)
}
