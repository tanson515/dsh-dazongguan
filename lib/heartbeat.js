// 省 token 的主动巡检：把每小时心跳的“自由巡检判断”移到小上下文工人；主会话只在有具体可推进事项时被唤醒。
// 这里只构造简报/解析决策，不读写 store、不投递；确定性硬待办（运行工作单、手动暂停复查、未关联会话等）仍由 engine 直接唤醒主会话。
import { createHash } from 'node:crypto'
import { isTaskClosedByArchivedSession } from './archived-sessions.js'

export const HEARTBEAT_NOTIFY_COOLDOWN_MS = 4 * 3600 * 1000
// 该模型是 reasoning 模型：maxTokens 同时约束思考+回答；实测 1600 仍可能被思考吃光返回空文本，主调用给 3200，max-tokens 空输出时再单次升到 4800。
export const HEARTBEAT_WORKER_MAX_TOKENS = 3200
export const HEARTBEAT_WORKER_RETRY_MAX_TOKENS = 4800
export const HEARTBEAT_WORKER_TIMEOUT_MS = 90000
export const PAUSED_RECHECK_MS = 6 * 3600 * 1000

// 暂停条件明确在等用户本人动作（如“等老板有空时主动说继续”“等用户把工具升级后再继续”）：不应每小时自动唤醒复查，等服务恢复即可。
export function isUserGatedPause(task) {
  const r = String(task?.resumeWhen || '')
  if (!r) return false
  return /等.{0,10}(?:老板|用户)|(?:老板|用户).{0,14}(?:主动|有空|说|决定|指示|通知|确认|恢复|升级)|想好.{0,8}(?:方向|再|后)/.test(r)
}
export function pausedNeedingReview(tasks = [], now = Date.now(), recheckMs = PAUSED_RECHECK_MS) {
  return (Array.isArray(tasks) ? tasks : []).filter((t) => t && !t.archived && t.status === 'paused' && !isUserGatedPause(t) && (!Number(t.resumeCheckedAt) || now - Number(t.resumeCheckedAt) >= recheckMs))
}

function clip(s, n = 80) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}
function hash(s) { return createHash('sha1').update(String(s || '')).digest('hex').slice(0, 20) }
function ago(now, ms) {
  const h = (now - (Number(ms) || 0)) / 3600000
  if (!Number.isFinite(h) || h < 0) return '未知'
  if (h < 1) return '不到1小时'
  if (h < 24) return Math.floor(h) + '小时'
  return Math.floor(h / 24) + '天'
}

// 精简但保留主动发现能力的状态简报：任务全貌（活跃项）、今日变化、关注、习惯、执行健康、最近已提醒。
export function isWaitingDigestWindow(now = Date.now()) {
  const h = new Date(now).getHours()
  return (h >= 8 && h < 10) || (h >= 20 && h < 22)
}

export const HEARTBEAT_DIGEST_COOLDOWN_MS = 8 * 3600 * 1000
export function heartbeatReasonCooldownMs(reasonType = '') {
  return reasonType === 'waiting_digest' ? HEARTBEAT_DIGEST_COOLDOWN_MS : HEARTBEAT_NOTIFY_COOLDOWN_MS
}

// 任务真实最近活动：任务自身时间 + 实况层 + 显式绑定会话的最新事件时间（不再只看 updatedAt）。
export function taskRealLastActivity(task, ledger = {}) {
  const t = task || {}
  let last = Math.max(
    Number(t.updatedAt) || 0, Number(t.observedAt) || 0, Number(t.progressAt) || 0,
    Number(t.latestUserAt) || 0, Number(t.latestAssistantAt) || 0, Number(t.liveAt) || 0,
  )
  const meta = ledger && ledger.sessionMeta && typeof ledger.sessionMeta === 'object' ? ledger.sessionMeta : {}
  const keys = new Set(Array.isArray(t.sessionKeys) ? t.sessionKeys : [])
  const ids = new Set([t.sessionId, ...(Array.isArray(t.sessionIds) ? t.sessionIds : [])].map((x) => String(x || '').trim()).filter(Boolean))
  for (const [k, m] of Object.entries(meta)) {
    if (!m) continue
    if (keys.has(k) || ids.has(String(m.id || '')) || ids.has(String(k).replace(/^[^:]+:/, ''))) last = Math.max(last, Number(m.updatedAt) || 0)
  }
  return last
}

export const TASK_ADVANCE_POLICIES = ['auto', 'manual', 'observe']
export const OWNER_ACTIVE_GRACE_MS = 30 * 60 * 1000
export const AGENT_ACTIVE_GRACE_MS = 15 * 60 * 1000
export function taskAdvancePolicy(task, settings = null) {
  const p = String(task?.advancePolicy || '')
  if (TASK_ADVANCE_POLICIES.includes(p)) return p
  // 默认等用户手动；只有明确授权（任务 advancePolicy=auto）或大总管已经派出去跟踪的任务（source=dispatch）才自动推进。
  if (task?.source === 'dispatch') return 'auto'
  const d = String(settings?.tasks?.defaultAdvancePolicy || '')
  return TASK_ADVANCE_POLICIES.includes(d) ? d : 'manual'
}

// 确定性推进分类：决定“该不该由大总管自动推进”还是“用户/助手正在处理/等用户/手动等待/只观察/待核实”。
export function classifyTaskAdvance(task, ledger = {}, { now = Date.now(), ownerGraceMs = OWNER_ACTIVE_GRACE_MS, agentGraceMs = AGENT_ACTIVE_GRACE_MS, settings = null } = {}) {
  const t = task || {}
  if (t.archived || t.status === 'done' || !t.status || isTaskClosedByArchivedSession(t)) return 'idle'
  const policy = taskAdvancePolicy(t, settings)
  if (policy === 'observe') return 'observe'
  // 优先级：observe → 歧义待核实 → 暂停 → 老板刚处理 → 助手刚活动 → 等待老板 → manual 兜底 → auto 候选。
  // 这样 manual/review/paused 不会被旧状态标签掩盖刚发生的真实活动，避免“老板刚说话却判成等待/手动”。
  if (t.syncConflict?.ambiguous) return 'needs_review'
  if (t.status === 'paused') return 'paused'
  const userRecent = Number(t.latestUserAt) > 0 && now - Number(t.latestUserAt) < ownerGraceMs
  if (userRecent) return 'owner_active'
  const lastAt = taskRealLastActivity(t, ledger)
  if (lastAt > 0 && now - lastAt < agentGraceMs) return 'agent_active'
  if (t.status === 'waiting' || t.status === 'review') return 'waiting_owner'
  if (t.status === 'todo' || t.status === 'doing') {
    if (policy === 'manual') return 'manual_wait'
    return 'auto_candidate'
  }
  return 'idle'
}

// 精简但保留主动发现能力的状态简报：
// - 工人候选只放 todo/doing；等待老板拍板/验收（waiting/review）默认不出现，只在早晚汇总窗口汇总一次；
// - 每个候选带“最近活动/最新实况/老板最新消息/看板待回流/锁定冲突”，旧 nextStep 不能冒充现状。
export function buildPatrolBrief({ tasks = [], watches = [], habits = [], ledger = {}, healthBlock = '', discovery = null, lastNotice = null, settings = null, now = Date.now() } = {}) {
  const lines = []
  const all = (Array.isArray(tasks) ? tasks : []).filter((t) => t && !t.archived && !isTaskClosedByArchivedSession(t))
  const classified = all.map((t) => ({ t, advance: classifyTaskAdvance(t, ledger, { now, settings }) }))
  const autoCandidates = classified.filter((x) => x.advance === 'auto_candidate').map((x) => x.t)
    .sort((a, b) => taskRealLastActivity(b, ledger) - taskRealLastActivity(a, ledger))
  const ownerActive = classified.filter((x) => x.advance === 'owner_active').map((x) => x.t)
  const agentActive = classified.filter((x) => x.advance === 'agent_active').map((x) => x.t)
  const waitingOwners = classified.filter((x) => x.advance === 'waiting_owner').map((x) => x.t)
    .sort((a, b) => taskRealLastActivity(b, ledger) - taskRealLastActivity(a, ledger))
  const manualWait = classified.filter((x) => x.advance === 'manual_wait').map((x) => x.t)
  const observe = classified.filter((x) => x.advance === 'observe').map((x) => x.t)
  const needsReview = classified.filter((x) => x.advance === 'needs_review').map((x) => x.t)
  const paused = classified.filter((x) => x.advance === 'paused').map((x) => x.t).filter((t) => !isUserGatedPause(t))
  const waitingTotal = all.filter((t) => ['waiting', 'review'].includes(t.status)).length
  lines.push(`【任务】总数 ${all.length}：待办 ${all.filter((t) => t.status === 'todo').length} / 在跑 ${all.filter((t) => t.status === 'doing').length} / 等老板决定或验收 ${waitingTotal}（默认不提醒） / 暂停 ${all.filter((t) => t.status === 'paused').length} / 完成 ${all.filter((t) => t.status === 'done').length}；自动推进候选 ${autoCandidates.length} / 用户或助手在处理 ${ownerActive.length + agentActive.length} / 手动等待 ${manualWait.length} / 只观察 ${observe.length} / 待核实 ${needsReview.length}`)
  if (ownerActive.length || agentActive.length) {
    const act = [
      ...ownerActive.slice(0, 6).map((t) => `${t.id}《${clip(t.title, 20)}》老板最新消息${t.latestUserAt ? ago(now, t.latestUserAt) + '前' : '刚到'}`),
      ...agentActive.slice(0, 6).map((t) => `${t.id}《${clip(t.title, 20)}》助手/任务最近活动${ago(now, taskRealLastActivity(t, ledger))}前`),
    ]
    lines.push(`【用户/助手刚在处理 · 不提醒、不自动推进】${act.join('；')}${ownerActive.length + agentActive.length > 12 ? '…' : ''}`)
  }
  if (manualWait.length) lines.push(`【等用户手动推进 · 不自动推】共 ${manualWait.length} 项：${manualWait.slice(0, 10).map((t) => t.id).join('、')}${manualWait.length > 10 ? '…' : ''}`)
  if (observe.length) lines.push(`【只观察 · 不提醒】共 ${observe.length} 项：${observe.slice(0, 10).map((t) => t.id).join('、')}${observe.length > 10 ? '…' : ''}`)
  if (needsReview.length) lines.push(`【看板待核实 · 同一会话关联多个活跃任务，不自动改卡】共 ${needsReview.length} 项：${needsReview.slice(0, 10).map((t) => t.id).join('、')}${needsReview.length > 10 ? '…' : ''}`)
  if (autoCandidates.length) {
    lines.push('【可自动推进候选（仅 auto 策略且用户/助手近期未在处理；先看最近活动与实况，旧看板下一步不是现状）】')
    for (const t of autoCandidates.slice(0, 24)) {
      const lastAt = taskRealLastActivity(t, ledger)
      const observedNewer = Number(t.observedAt) > Number(t.updatedAt) || Number(t.latestUserAt) > Number(t.updatedAt)
      const freshAt = Number(t.observedAt || t.progressAt) || 0
      const parts = [`- ${t.id}｜${t.status}｜${clip(t.title, 42)}｜负责 ${clip(t.agent || '未标注', 20)}｜看板下一步 ${clip(t.nextStep, 50) || '-'}`]
      if (t.nextAt) parts.push(`｜节点 ${clip(t.nextAt, 20)}`)
      if (t.due) parts.push(`｜截止 ${clip(t.due, 16)}`)
      parts.push(`｜最近活动 ${ago(now, lastAt)}`)
      const obsText = t.observedResult || t.progressNote || ''
      if (obsText && (observedNewer || (freshAt && now - freshAt < 24 * 3600000))) {
        parts.push(`｜最新实况${freshAt ? `（${ago(now, freshAt)}前）` : ''}：${clip(obsText, 60)}`)
      }
      if (Number(t.latestUserAt) && now - Number(t.latestUserAt) < 48 * 3600000 && t.latestUserText) {
        parts.push(`｜老板最新说（${ago(now, t.latestUserAt)}前）：${clip(t.latestUserText, 55)}`)
      }
      if (observedNewer) parts.push('｜看板待回流：以实况为准，不按旧卡判停滞')
      if (t.observedNextStep && t.observedNextStep !== t.nextStep) parts.push(`｜实况建议下一步：${clip(t.observedNextStep, 44)}`)
      if (Array.isArray(t.pinnedFields) && t.pinnedFields.length) parts.push(`｜人工锁定字段：${t.pinnedFields.join(',')}`)
      if (t.syncConflict) parts.push(t.syncConflict.ambiguous ? '｜看板待核实：同一会话关联多个活跃任务，只展示实况不自动改卡' : `｜锁定冲突待确认：${clip((t.syncConflict.fields || []).join(',') + ' ' + (t.syncConflict.observedNextStep || ''), 55)}`)
      if (t.error) parts.push(`｜异常 ${clip(t.error, 40)}`)
      lines.push(parts.join(''))
    }
    if (autoCandidates.length > 24) lines.push(`（其余 ${autoCandidates.length - 24} 个活跃任务略，见任务页）`)
  } else {
    lines.push('【可自动推进候选】当前没有需要大总管自动推进的候选。')
  }
  if (waitingOwners.length) {
    if (isWaitingDigestWindow(now)) {
      lines.push(`【等老板拍板/验收 · 早晚汇总】共 ${waitingOwners.length} 项；现在处于汇总窗口，只可汇总提醒一次，不要逐项催、不要替老板决定：`)
      for (const t of waitingOwners.slice(0, 8)) {
        lines.push(`- ${t.id}｜${t.status === 'review' ? '待验收' : '等拍板'}｜${clip(t.title, 36)}｜看板下一步 ${clip(t.nextStep, 50) || '-'}｜最近活动 ${ago(now, taskRealLastActivity(t, ledger))}`)
      }
      if (waitingOwners.length > 8) lines.push(`（其余 ${waitingOwners.length - 8} 项略）`)
    } else {
      lines.push(`【等老板拍板/验收】共 ${waitingOwners.length} 项（当前不是早晚汇总时段，默认不要提醒、不要催；有新结果系统会另发）`)
    }
  }
  // 等用户本人动作的暂停不送入工人；外部条件类暂停保留。
  if (paused.length) lines.push(`暂停中（仅提醒存在明确恢复条件/外部阻塞的）：${paused.slice(0, 8).map((t) => `${clip(t.title, 24)}[${clip(t.resumeWhen || '未写恢复条件', 36)}]`).join('；')}${paused.length > 8 ? '…' : ''}`)
  if (discovery && discovery.ok !== false) {
    const d = discovery
    lines.push(`【今日会话变化】${d.today || 0} 个（新建 ${d.newCount || 0}/改名 ${d.renamedCount || 0}/消息活动 ${d.updatedCount || 0}/新完成 ${d.completedCount || 0}），未关联 ${(d.unlinked || []).length}，已核实不立卡 ${(d.noCardItems || []).length}`)
    for (const it of (d.changes || []).slice(0, 12)) {
      const tags = (it.flags || []).join('+')
      const link = it.linkedTaskId ? `已关联 ${it.linkedTaskId}(${it.linkedTaskStatus || ''})` : (it.noCard ? '已核实不立卡' : '未关联')
      lines.push(`- [${tags}]《${clip(it.title, 34)}》${clip(it.agent, 12)}/${clip(it.cwd, 38)}/${it.updatedAt ? new Date(it.updatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : ''}｜${link}${it.summary ? `｜${clip(it.summary, 70)}` : ''}`)
    }
  } else if (discovery && discovery.ok === false) {
    lines.push(`【今日会话变化】扫描失败/盲区：${clip(discovery.error || '未知错误', 80)}（不能当作没有变化）`)
  }
  const activeWatches = (Array.isArray(watches) ? watches : []).filter((w) => w && w.enabled !== false)
  if (activeWatches.length) {
    lines.push(`【关注项 ${activeWatches.length}】`)
    for (const w of activeWatches.slice(0, 10)) lines.push(`- ${clip(w.topic, 32)}｜条件 ${clip(w.condition, 42)}｜上次 ${w.lastResult ? clip(w.lastResult, 55) : '未查'}${w.worthDoing ? '｜标记值得做' : ''}｜查于 ${ago(now, w.lastCheckedAt || 0)}前`)
  }
  const hs = Array.isArray(habits) ? habits.filter((h) => h && h.status !== 'retired') : []
  if (hs.length) lines.push(`【长期习惯】${hs.slice(0, 12).map((h) => clip(h.statement, 60)).join('；')}`)
  if (healthBlock) lines.push(`【执行健康】${clip(String(healthBlock).replace(/^【[^】]*】\s*/, ''), 420)}`)
  if (lastNotice && lastNotice.title) lines.push(`【上次已向主会话提醒】${clip(lastNotice.title, 40)}${lastNotice.at ? `（${ago(now, lastNotice.at)}前）` : ''}${lastNotice.message ? `：${clip(lastNotice.message, 60)}` : ''}（若没有新证据/变化，不要仅重复同一提醒）`)
  return lines.join('\n')
}

export function buildPatrolWorkerPrompt({ triggerName = '心跳巡检', brief = '', now = Date.now() } = {}) {
  const at = new Date(now).toLocaleString('zh-CN', { hour12: false })
  return [
    '你是「大总管」的主动巡检判断器（轻量上下文，不能调用工具）。主会话拥有全部工具，会核实并推进任务、派活或向用户汇报。',
    '你的唯一任务：根据下列精简状态，主动发现现在是否值得唤醒主会话去**推动或提醒**某件具体的事。',
    '什么值得唤醒（有具体证据/对象才报）：仅简报【可自动推进候选】里的 auto 任务确实停滞、逾期、失败或下一步该推进/催办/验收有明确新证据；今日新会话有实质工作未立卡/未关联；关注项有值得跟进或超时；习惯显示该主动安排的事；或简报出现【等老板拍板/验收 · 早晚汇总】时段才汇总提醒一次。',
    '什么不要报：【用户/助手刚在处理 · 不提醒】是老板刚在会话回复或助手正在跑，用户会自己推进，不要提醒/推进；【等用户手动推进】【只观察】【看板待核实】都不是自动推进候选，不要报。等老板拍板/验收（waiting/review）默认不要报，只有简报明确出现【等老板拍板/验收 · 早晚汇总】段时才可汇总一次；有新结果系统会另发，不要重复催。判断是否停滞只能依据“最近活动/最新实况/老板最新消息”；如果实况比看板更新或“老板最新说”已出现，必须视为已推进/待回流，不得照旧看板下一步判停滞或说状态未同步。没有具体证据不要泛泛建议再检查；不要仅重复已提醒且没有新变化的事项；编造不存在的事实。',
    '宁缺毋滥，但确实该推动的不要漏；拿不准是否值得现在打扰时，只有能指出明确任务/会话/关注对象才报。',
    '',
    `巡检时间：${at}；触发：${triggerName}`,
    '',
    brief,
    '',
    '只输出一个 JSON 对象，不要 markdown、不要解释。无事：{"notify":false,"reason":"一句话"}；有事：{"notify":true,"title":"≤24字白话标题","message":"1-2句：哪件事、有什么证据值得现在提醒","nextStep":"建议下一步","priority":"normal|high","taskId":"对应的任务id（无具体任务可省略或空）","reasonType":"stalled|due|sync_conflict|discovery|watch|waiting_digest|proactive"}。taskId 必须来自简报里出现的 id，不要编造。',
  ].join('\n')
}

export function heartbeatBriefHash(brief = '') { return hash(brief) }
export function heartbeatNoticeHash(d) { return hash(`${d?.taskId || ''}|${d?.reasonType || ''}|${d?.title || ''}|${d?.message || ''}|${d?.nextStep || ''}`) }

export const PATROL_REASON_TYPES = ['stalled', 'due', 'sync_conflict', 'discovery', 'watch', 'waiting_digest', 'proactive']
function decisionMeta(j) {
  const taskId = typeof j?.taskId === 'string' ? clip(j.taskId.trim(), 80) : ''
  const reasonType = PATROL_REASON_TYPES.includes(j?.reasonType) ? j.reasonType : ''
  return { taskId, reasonType }
}

function fallbackDecision(parseMode = 'unparseable') {
  return {
    notify: true, fallback: true, parseMode, title: '轻量巡检判断需要核实',
    message: '轻量巡检判断器输出无法解析，改由大总管本轮亲自核实任务与今日变化。',
    nextStep: '先用工具核实任务/会话状态；有需推动或汇报的按常驻规则处理，确实无事可简短回「本轮无事」。',
    priority: 'normal', reason: '', taskId: '', reasonType: '',
  }
}

function tryParseJson(s) {
  let t = String(s || '').trim().replace(/^\uFEFF/, '')
  if (!t) return null
  for (const variant of [t, t.replace(/,\s*([}\]])/g, '$1')]) {
    try { return JSON.parse(variant) } catch { /* try next / fallback */ }
  }
  return null
}

// 从任意文本抽取配平的 {...} 对象（跳过字符串里的花括号），能处理思考/说明文字里夹带示例 JSON 的情况。
function balancedJsonObjects(text) {
  const s = String(text || '')
  const out = []
  let start = -1, depth = 0, inStr = false, esc = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}' && depth > 0) {
      depth -= 1
      if (depth === 0 && start >= 0) { out.push(s.slice(start, i + 1)); start = -1 }
    }
  }
  return out
}

function decisionFromObject(j, parseMode) {
  if (!j || typeof j.notify !== 'boolean') return null
  if (!j.notify) return { notify: false, fallback: false, parseMode, reason: clip(j.reason || '无具体需推进事项', 160), title: '', message: '', nextStep: '', taskId: '', reasonType: '' }
  const message = clip(j.message || '', 260)
  if (!message) return null
  return {
    notify: true, fallback: false, parseMode,
    title: clip(j.title || '主动巡检发现值得跟进', 30),
    message,
    nextStep: clip(j.nextStep || '先核实证据，能推进就推进；需要用户知道再简短汇报。', 200),
    priority: j.priority === 'high' ? 'high' : 'normal',
    reason: '',
    ...decisionMeta(j),
  }
}

export function parsePatrolDecision(text) {
  const raw = String(text ?? '').trim().replace(/^\uFEFF/, '')
  if (!raw) return fallbackDecision('empty')
  const candidates = []
  // 1) 先看 markdown 围栏里的内容，再看全文及其中所有配平 JSON 对象；优先最后一个可用的 notify 对象（最终答案通常在思考/示例之后）。
  for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push({ text: m[1].trim(), via: 'fenced' })
  candidates.push({ text: raw, via: 'raw' })
  for (const c of candidates) {
    const direct = tryParseJson(c.text)
    if (direct && typeof direct === 'object' && !Array.isArray(direct) && typeof direct.notify === 'boolean') {
      const d = decisionFromObject(direct, c.via === 'fenced' ? 'json-fenced' : 'json')
      if (d) return d
    }
  }
  let lastValid = null
  for (const objText of balancedJsonObjects(raw)) {
    const j = tryParseJson(objText)
    const d = decisionFromObject(j, 'json-embedded')
    if (d) lastValid = d
  }
  if (lastValid) return lastValid
  // 2) 输出被截断/缺右括号时兜底：只要 notify 字段明确且完整，就能救回判断（优先避免误报为“必须人工核实”）。
  const nm = raw.match(/["']?notify["']?\s*[:=]\s*(true|false)\b/i)
  if (nm) {
    const notify = nm[1].toLowerCase() === 'true'
    const pickStr = (key) => {
      const m = raw.match(new RegExp('["\']?' + key + '["\']?\\s*[:=]\\s*"((?:[^"\\\\]|\\\\.)*)"', 'i'))
      if (!m) return ''
      try { return JSON.parse('"' + m[1] + '"') } catch { return m[1] }
    }
    if (!notify) return { notify: false, fallback: false, parseMode: 'salvaged-boolean', reason: clip(pickStr('reason') || '无具体需推进事项', 160), title: '', message: '', nextStep: '', taskId: '', reasonType: '' }
    const message = clip(pickStr('message'), 260)
    if (message) {
      return {
        notify: true, fallback: false, parseMode: 'salvaged-object',
        title: clip(pickStr('title') || '主动巡检发现值得跟进', 30),
        message,
        nextStep: clip(pickStr('nextStep') || '先核实证据，能推进就推进；需要用户知道再简短汇报。', 200),
        priority: /"priority"\s*:\s*"high"/i.test(raw) ? 'high' : 'normal', reason: '',
        ...decisionMeta({ taskId: pickStr('taskId'), reasonType: pickStr('reasonType') }),
      }
    }
  }
  return fallbackDecision('unparseable')
}
