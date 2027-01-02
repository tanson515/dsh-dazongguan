// 大总管通用来源适配：通过 agent-mesh 只读观测层（contract v1）读取非本地来源的会话/消息/归档/提醒。
// DSH/opencode/Hermes 继续由大总管自己的本地读取器负责（原能力不变），这里跳过它们避免重复。
// 所有请求只读；任何失败只影响对应 agent/来源并由调用方列为盲区，绝不写入任何 agent 的数据。
import { meshFetch } from './mesh.js'

export const MESH_LOCAL_AGENT_TYPES = ['dsh', 'opencode', 'hermes']
const MSG_CACHE_MAX = 300
const messageCache = new Map()
const ARCHIVED_CACHE_TTL_MS = 30000
let archivedCache = { at: 0, keys: new Set() }

export function clearMeshObserveCaches() {
  messageCache.clear()
  archivedCache = { at: 0, keys: new Set() }
}

export function isMeshObserveEnabled() {
  return String(process.env.DZG_MESH_DISABLED || '') !== '1'
}

function clip(s, n = 200) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

function toMs(v) {
  if (v == null || v === '') return 0
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n > 1e12 ? Math.round(n) : Math.round(n * 1000)
}

function shortErr(e) {
  return clip(String(e?.message || e || '未知错误'), 160)
}

// 防御性可见文本清洗：即使某个 agent-mesh 适配器漏过滤，大总管也不会把内部提示/凭据写进任务卡。
function sanitizeMeshText(text) {
  let t = String(text ?? '')
  const tags = ['system-reminder', 'environment_details', 'task-notification', 'command-name', 'command-message', 'command-args', 'local-command-stdout', 'local-command-stderr']
  for (const tag of tags) {
    t = t.replace(new RegExp('<' + tag + '(?:\\s[^>]*)?>[\\s\\S]*?<\\/' + tag + '\\s*>', 'gi'), '')
    t = t.replace(new RegExp('<' + tag + '(?:\\s[^>]*)?\\/>', 'gi'), '')
    // 未闭合的内部标签（截断/异常）删除至末尾，避免内部内容漏进任务卡。
    t = t.replace(new RegExp('<' + tag + '(?:\\s[^>]*)?>[\\s\\S]*$', 'i'), '')
    t = t.replace(new RegExp('<\\/?' + tag + '(?:\\s[^>]*)?>', 'gi'), '')
  }
  t = t.replace(/<\/?user_query(?:\s[^>]*)?>/gi, '')
  t = t.replace(/\b(Bearer\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  t = t.replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g, '-----BEGIN $1-----[REDACTED]-----END $1-----')
  t = t.replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, '[REDACTED]')
  t = t.replace(/((?:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|token)\b)\s*["']?\s*[:=]\s*["']?)(?!\[REDACTED\])[^\s"'`,;)]{6,}/gi, '$1[REDACTED]')
  t = t.replace(/([?&](?:token|access_token|refresh_token|api_key|key|secret|password)=)(?!\[REDACTED\])[^&\s#]+/gi, '$1[REDACTED]')
  return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function queryString(params) {
  const parts = []
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') parts.push(`${k}=${encodeURIComponent(String(v))}`)
  return parts.length ? '?' + parts.join('&') : ''
}

function isLocalAgent(id, type) {
  const t = String(type || '').toLowerCase()
  const i = String(id || '').toLowerCase()
  return MESH_LOCAL_AGENT_TYPES.includes(t) || MESH_LOCAL_AGENT_TYPES.includes(i)
}

// 把 mesh 观测到的会话整理成大总管内部与 makeSession 同形的结构（见 lib/insight.js）。
function toSession(agentId, s, msgRes) {
  const id = String(s?.id || '').trim()
  const state = String(s?.state || '').toLowerCase()
  const updatedAt = toMs(s?.updatedAt) || toMs(s?.lastActivityAt) || toMs(s?.createdAt) || 0
  const createdAt = toMs(s?.createdAt) || updatedAt
  const msgs = Array.isArray(msgRes?.messages) ? msgRes.messages : []
  const userMsgs = []
  const assistantMsgs = []
  for (const m of msgs) {
    const text = typeof m?.text === 'string' ? sanitizeMeshText(m.text) : ''
    const role = String(m?.role || '')
    if (!text.trim()) continue
    if (role === 'user') userMsgs.push({ text: clip(text, 4000), ts: toMs(m?.timestamp) })
    else if (role === 'assistant') assistantMsgs.push({ text: clip(text, 4000), ts: toMs(m?.timestamp) })
  }
  const picked = userMsgs.length <= 2 ? userMsgs : [userMsgs[0], userMsgs[userMsgs.length - 1]]
  const userTexts = picked.map((m) => clip(m.text, 260))
  const lastUser = userMsgs[userMsgs.length - 1] || null
  const lastAssistant = assistantMsgs[assistantMsgs.length - 1] || null
  const waitingRaw = msgRes?.waiting && typeof msgRes.waiting === 'object' ? msgRes.waiting : null
  const waiting = waitingRaw && waitingRaw.known === true
    ? {
        known: true,
        pending: waitingRaw.pending === true,
        inputType: waitingRaw.inputType ?? null,
        ...(Array.isArray(waitingRaw.inputTypes) ? { inputTypes: waitingRaw.inputTypes.slice(0, 5) } : {}),
      }
    : { known: false, reason: clip(waitingRaw?.reason || (msgRes ? 'mesh 未提供等待状态' : '未读取消息'), 100) }
  // state → outcome/stateHint：沿用大总管现有口径（outcome 只放真实终态；stateHint 放过程状态/等待/未知）。
  let outcome = ''
  if (state === 'completed' || state === 'done') outcome = 'done'
  else if (state === 'failed' || state === 'error') outcome = 'failed'
  let stateHint = ''
  if (state === 'running' || state === 'working' || s?.running === true) stateHint = 'running'
  else if (state === 'waiting') stateHint = 'waiting'
  else if (outcome === 'done') stateHint = 'done'
  else if (outcome === 'failed') stateHint = 'failed'
  else if (state === 'idle') stateHint = 'idle'
  // 后端明确告知正在等待批准/提问时，即使列表状态未给 waiting，也标成等待（不代老板回答/授权）。
  if (waiting.known && waiting.pending) stateHint = 'waiting'
  const total = Number(msgRes?.total)
  const eventCount = Number.isFinite(total) && total >= msgs.length ? total : msgs.length
  return {
    key: `${agentId}:${id}`,
    agent: agentId,
    id,
    title: clip(sanitizeMeshText(s?.title || '') || '(未命名会话)', 120),
    cwd: sanitizeMeshText(String(s?.cwd || '')),
    role: '', parentId: '', isSub: false,
    createdAt, updatedAt,
    userCount: userMsgs.length,
    assistantCount: assistantMsgs.length,
    eventCount,
    outcome, turnEndKind: '', lastTurnEndAt: 0,
    userTexts,
    lastAssistant: clip(lastAssistant?.text || '', 300),
    stateHint,
    lastUserAt: lastUser?.ts || 0,
    lastAssistantAt: lastAssistant?.ts || 0,
    lastUserText: clip(lastUser?.text || '', 300),
    lastAssistantText: clip(lastAssistant?.text || '', 300),
    mesh: true,
    meshState: state || 'unknown',
    meshWaiting: waiting,
    meshTranscriptSupported: Boolean(msgRes && msgRes.supported !== false),
    meshTruncated: msgRes?.truncated === true,
  }
}

// 读取可见消息（兼容旧 mesh 无该路由：失败按不支持处理，不把会话丢掉）。
async function readSessionMessages(agentId, sessionId, s) {
  const id = String(s?.id || '')
  const state = String(s?.state || '')
  const updatedAt = toMs(s?.updatedAt) || toMs(s?.lastActivityAt)
  const cacheKey = `${agentId}:${id}:${state}:${updatedAt}:${s?.running === true ? 1 : 0}`
  const terminal = ['completed', 'failed', 'idle', 'done', 'error'].includes(state) || s?.running !== true
  if (terminal) {
    const hit = messageCache.get(cacheKey)
    if (hit) return hit
  }
  try {
    const res = await meshFetch(`/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(id)}/messages?limit=200`, { timeoutMs: 8000 })
    if (res && res.supported === false) return { supported: false, messages: [], total: 0, truncated: false, waiting: { known: false, reason: clip(res.reason || '该助手不支持读取可见消息', 100) } }
    const parsed = {
      supported: true,
      messages: Array.isArray(res?.messages) ? res.messages : [],
      total: Number(res?.total) || (Array.isArray(res?.messages) ? res.messages.length : 0),
      truncated: res?.truncated === true,
      waiting: res?.waiting && typeof res.waiting === 'object' ? res.waiting : { known: false, reason: 'mesh 未返回等待状态' },
    }
    if (terminal) {
      messageCache.set(cacheKey, parsed)
      if (messageCache.size > MSG_CACHE_MAX) {
        const first = messageCache.keys().next().value
        if (first !== undefined) messageCache.delete(first)
      }
    }
    return parsed
  } catch (e) {
    return { supported: false, messages: [], total: 0, truncated: false, waiting: { known: false, reason: '读取失败：' + shortErr(e) }, error: shortErr(e) }
  }
}

// 通用观测主入口：返回 { sessions, sources, errors, warnings, unavailable, disabled }。
export async function readMeshObservations({ days = 7, now = Date.now(), since = 0, limit = 200, agentFilter = null, sessionIdsByAgent = null } = {}) {
  if (!isMeshObserveEnabled()) return { disabled: true, sessions: [], sources: [], errors: {}, warnings: {}, unavailable: '' }
  let agentsDoc
  try {
    agentsDoc = await meshFetch('/agents', { timeoutMs: 5000 })
  } catch (e) {
    const unavailable = shortErr(e)
    return { disabled: false, sessions: [], sources: [], errors: { mesh: unavailable }, warnings: {}, unavailable }
  }
  const agents = Array.isArray(agentsDoc?.agents) ? agentsDoc.agents : []
  const sessions = []
  const sources = []
  const errors = {}
  const warnings = {}
  const seen = new Set()
  const cut = Math.max(now - days * 86400000, Number(since) || 0)
  const lim = Math.max(1, Math.min(200, Number(limit) || 200))
  for (const a of agents) {
    const id = String(a?.id || '').trim()
    const type = String(a?.type || id)
    if (!id || seen.has(id) || isLocalAgent(id, type)) continue
    seen.add(id)
    if (agentFilter && !agentFilter.has(id)) continue
    const sessionsCap = a?.capabilities?.sessions
    if (sessionsCap && sessionsCap.supported === false) {
      const reason = clip(sessionsCap.reason || '该助手不支持会话列表', 140)
      errors[id] = reason
      sources.push({ agent: id, path: 'agent-mesh', ok: false, exists: true, read: 0, error: reason })
      continue
    }
    let listed
    try {
      const qs = queryString({ limit: lim, updatedAfter: since > 0 ? since : '', includeArchived: 'false' })
      listed = await meshFetch(`/agents/${encodeURIComponent(id)}/sessions${qs}`, { timeoutMs: 6000 })
    } catch (e) {
      const reason = shortErr(e)
      errors[id] = reason
      sources.push({ agent: id, path: 'agent-mesh', ok: false, exists: true, read: 0, error: reason })
      continue
    }
    if (!listed || listed.supported === false) {
      const reason = clip(listed?.note || listed?.reason || '该助手不支持会话列表', 140)
      errors[id] = reason
      sources.push({ agent: id, path: 'agent-mesh', ok: false, exists: true, read: 0, error: reason })
      continue
    }
    const transcriptCap = a?.capabilities?.transcript
    const transcriptKnownUnsupported = transcriptCap && transcriptCap.supported === false
    let count = 0
    for (const s of Array.isArray(listed.sessions) ? listed.sessions : []) {
      const sid = String(s?.id || '').trim()
      if (!sid) continue
      if (sessionIdsByAgent) {
        const wanted = sessionIdsByAgent.get(id)
        if (!wanted || !wanted.has(sid)) continue
      }
      if (s.archived === true || s.deleted === true || s.state === 'archived' || s.state === 'deleted') continue
      const updatedAt = toMs(s?.updatedAt) || toMs(s?.lastActivityAt) || toMs(s?.createdAt) || 0
      if (!updatedAt || updatedAt < cut) continue
      let msgRes = { supported: false, messages: [], total: 0, truncated: false, waiting: { known: false, reason: transcriptKnownUnsupported ? clip(transcriptCap.reason || '该助手不支持读取可见消息', 100) : '未读取消息' } }
      if (!transcriptKnownUnsupported) {
        msgRes = await readSessionMessages(id, sid, s)
        if (msgRes.error && !warnings[id]) warnings[id] = '消息读取失败：' + msgRes.error
      }
      sessions.push(toSession(id, s, msgRes))
      count += 1
    }
    sources.push({ agent: id, path: 'agent-mesh', ok: true, exists: true, read: count })
  }
  return { disabled: false, sessions, sources, errors, warnings, unavailable: '' }
}

// 显式绑定任务刷新（每个 tick）：仅刷新仍有活跃任务显式绑定的非本地助手会话，不受 10 分钟实时窗口限制；
// 这样长期运行/等待中的任务在完成后也能更新实况，同时不扫描无关会话。
export async function readMeshBoundSessions({ tasks = [], now = Date.now(), days = 30 } = {}) {
  if (!isMeshObserveEnabled()) return { sessions: [], errors: {} }
  const bound = new Map()
  const add = (agentId, sid) => {
    const a = String(agentId || '').trim()
    const s = String(sid || '').trim()
    if (!a || !s || isLocalAgent(a, a)) return
    if (!bound.has(a)) bound.set(a, new Set())
    bound.get(a).add(s)
  }
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || typeof t !== 'object' || t.archived || t.status === 'done') continue
    let rawAgent = String(t.agent || t.linkedAgent || '').trim()
    rawAgent = rawAgent.split(/[·,，\s/]+/).filter(Boolean)[0] || ''
    const ids = [t.sessionId, ...(Array.isArray(t.sessionIds) ? t.sessionIds : [])].map((x) => String(x || '').trim()).filter(Boolean)
    if (rawAgent) for (const sid of ids) add(rawAgent, sid)
    for (const raw of Array.isArray(t.sessionKeys) ? t.sessionKeys : []) {
      const s = String(raw || '').trim()
      const i = s.indexOf(':')
      if (i > 0) add(s.slice(0, i), s.slice(i + 1))
    }
  }
  if (!bound.size) return { sessions: [], errors: {} }
  try {
    const res = await readMeshObservations({ days, now, since: 0, agentFilter: new Set(bound.keys()), sessionIdsByAgent: bound })
    return { sessions: res.sessions || [], errors: res.errors || {}, unavailable: res.unavailable || '', disabled: !!res.disabled }
  } catch (e) {
    return { sessions: [], errors: { mesh: shortErr(e) } }
  }
}

// 归档/删除会话 key（仅用于按归档收尾已有显式绑定的任务；不支持归档概念的助手跳过，不伪造状态）。
export async function readMeshArchivedKeys() {
  const keys = new Set()
  if (!isMeshObserveEnabled()) return keys
  if (archivedCache.at && Date.now() - archivedCache.at < ARCHIVED_CACHE_TTL_MS) return new Set(archivedCache.keys)
  let agentsDoc
  try { agentsDoc = await meshFetch('/agents', { timeoutMs: 4000 }) } catch { archivedCache = { at: Date.now(), keys: new Set() }; return keys }
  for (const a of Array.isArray(agentsDoc?.agents) ? agentsDoc.agents : []) {
    const id = String(a?.id || '').trim()
    const type = String(a?.type || id)
    if (!id || isLocalAgent(id, type)) continue
    if (a?.capabilities?.archive && a.capabilities.archive.supported === false) continue
    try {
      const res = await meshFetch(`/agents/${encodeURIComponent(id)}/sessions${queryString({ limit: 200, includeArchived: 'true', includeDeleted: 'true' })}`, { timeoutMs: 5000 })
      if (!res || res.supported === false) continue
      for (const s of Array.isArray(res.sessions) ? res.sessions : []) {
        const sid = String(s?.id || '').trim()
        if (!sid) continue
        if (s.archived === true || s.deleted === true || s.state === 'archived' || s.state === 'deleted') keys.add(`${id}:${sid}`)
      }
    } catch { /* 单个适配器失败不影响其他来源 */ }
  }
  archivedCache = { at: Date.now(), keys: new Set(keys) }
  return keys
}

// 只读定时提醒（经 agent-mesh 统一观测；不改、不建、不停、不删，不混入 DSH 日程/关注）。
export async function readMeshReminders() {
  if (!isMeshObserveEnabled()) return { disabled: true, ok: true, items: [], errors: [] }
  let agentsDoc
  try { agentsDoc = await meshFetch('/agents', { timeoutMs: 4000 }) } catch (e) { return { disabled: false, ok: false, items: [], errors: [shortErr(e)], error: shortErr(e) } }
  const agents = Array.isArray(agentsDoc?.agents) ? agentsDoc.agents : []
  const nonLocal = agents.filter((a) => a?.id && !isLocalAgent(String(a.id).trim(), String(a.type || a.id)))
  if (!nonLocal.length) return { disabled: false, ok: true, items: [], errors: [] }
  const items = []
  const errors = []
  let sawCapabilities = false
  for (const a of nonLocal) {
    const id = String(a?.id || '').trim()
    if (!id) continue
    if (a?.capabilities) sawCapabilities = true
    if (a?.capabilities?.reminders?.supported !== true) continue
    try {
      const res = await meshFetch(`/agents/${encodeURIComponent(id)}/reminders`, { timeoutMs: 4000 })
      if (!res || res.supported !== true) continue
      for (const it of Array.isArray(res.reminders) ? res.reminders : []) items.push({ ...it, agentId: id, name: clip(sanitizeMeshText(it?.name || '') || '(未命名提醒)', 80), status: String(it?.status || 'ACTIVE') })
    } catch (e) { errors.push(`${id}: ${shortErr(e)}`) }
  }
  if (!sawCapabilities && nonLocal.length) {
    const error = 'agent-mesh 尚未提供通用观测能力声明（需更新网关）'
    return { disabled: false, ok: false, items: [], errors: [error], error }
  }
  const error = errors.length ? errors.join('；') : ''
  return { disabled: false, ok: errors.length === 0, items, errors, ...(error ? { error } : {}) }
}

function fmtWhen(ms) {
  if (!ms) return '未知'
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return '未知' }
}

export function formatMeshReminderLines(r) {
  if (!r || r.disabled) return []
  if (!r.ok && !r.items.length) return [`助手定时提醒（只读，经 agent-mesh）：读取不可用（${clip(r.error || r.errors?.join('；') || '未知原因', 100)}）`]
  if (!r.items.length) return ['助手定时提醒（只读，经 agent-mesh）：无启用中的提醒']
  return [
    `助手定时提醒（只读，经 agent-mesh；不改动、不混入 DSH 日程）：${r.items.length} 条启用中`,
    ...r.items.map((it) => `- ${it.name}｜启用中｜下次 ${fmtWhen(toMs(it.nextRunAt))}`),
  ]
}

export function formatMeshReminderSummary(r) {
  if (!r || r.disabled) return ''
  if (!r.ok && !r.items.length) return `助手定时提醒读取不可用（${clip(r.error || r.errors?.join('；') || '未知原因', 80)}）`
  if (!r.items.length) return '助手定时提醒（只读）0 条启用中'
  return `助手定时提醒（只读）${r.items.length} 条启用中：${r.items.map((it) => `${it.name}（启用中，下次 ${fmtWhen(toMs(it.nextRunAt))}）`).join('、')}`
}
