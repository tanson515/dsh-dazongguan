// 白天增量进展核对（E6 子项 progress）：把会话新变化同步成任务的“最新实况”，并在证据明确时推进看板目标层。
// 约束：无变化零 LLM；冷却节流；不改用户习惯/助手一览；不自动标 done；老板新消息可让 review/paused 回 doing；pinnedFields 明确锁定时不覆盖。
import { createHash } from 'node:crypto'
import {
  collectInsightSessions, sessionFingerprint, summarizeSessions, groupKeyOf, summarySemanticFingerprint, sessionUserSignal, readArchivedSessionKeys, readWorkbuddySessions,
} from './insight.js'
import { WORKBUDDY_AGENT } from './workbuddy.js'
import { taskAdvancePolicy } from './heartbeat.js'
import { isTaskClosedByArchivedSession, reconcileArchivedSessionTasks } from './archived-sessions.js'

export const PROGRESS_COOLDOWN_MS = 10 * 60 * 1000
export const PROGRESS_MAX_SESSIONS = 8
export const PROGRESS_STALE_SESSION_MS = 24 * 60 * 60 * 1000
export const PROGRESS_RUNNING_DEBOUNCE_MS = 10 * 60 * 1000
export const PROGRESS_PINNABLE_FIELDS = ['status', 'nextStep']
export const LIVE_EVIDENCE_INTERVAL_MS = 60 * 1000
export const LIVE_EVIDENCE_LOOKBACK_MS = 10 * 60 * 1000

// 阻塞（歧义或 pinnedFields.status）期间待重放的老板新消息：持久化在任务上，解除阻塞后即使会话已超出 10 分钟回看也能自动恢复。
export const PENDING_OWNER_FIELDS = ['pendingOwnerSig', 'pendingOwnerAt', 'pendingOwnerSessionKey', 'pendingOwnerText', 'pendingOwnerNextStep']
export function clearPendingOwnerFields(task) {
  for (const k of PENDING_OWNER_FIELDS) delete task[k]
}

// 人工改卡/策略变更/陈旧清理：作废 pending 但把其指纹记为已消费，避免带会话证据的下一 tick 把同一条旧消息当新消息重开。
export function consumePendingOwner(task) {
  const sig = String(task?.pendingOwnerSig || '')
  if (sig) {
    const key = String(task.pendingOwnerSessionKey || task.sessionId || (Array.isArray(task.sessionKeys) ? task.sessionKeys[0] : '') || '')
    if (key) task.liveUserSigs = { ...(task.liveUserSigs && typeof task.liveUserSigs === 'object' ? task.liveUserSigs : {}), [key]: sig }
    task.liveUserSig = sig; task.observedUserSig = sig
  }
  if (task) clearPendingOwnerFields(task)
}
export function pendingOwnerClearPatch() {
  return Object.fromEntries(PENDING_OWNER_FIELDS.map((k) => [k, undefined]))
}

// 摘要/实时共享的按会话指纹判定：已知会话以 map 差异为准；无 map 时单会话兼容标量，多会话只保留一个锚点做标量回退，
// 其余依赖真实用户消息时间戳，避免“最新会话切换”或标量属于别的会话时误判，同时兼容 opencode/Hermes 无时间戳的锚点。
function detectOwnerKey({ keys = [], sigByKey = {}, stampByKey = {}, updatedAtByKey = {}, prevMap = {}, prevScalar = '', anchorKey = '', lastBoardTouch = 0, baseline = 0 } = {}) {
  const prev = String(prevScalar || '')
  const scalarMatches = new Set(keys.filter((k) => prev && sigByKey[k] && sigByKey[k] === prev))
  for (const k of keys) {
    const sig = String(sigByKey[k] || '')
    if (!sig) continue
    const prior = String(prevMap && typeof prevMap === 'object' ? (prevMap[k] || '') : '')
    const stamp = Number(stampByKey[k]) || 0
    let isNew = false
    if (prior) {
      isNew = prior !== sig
      // 无用户消息时间戳且 map 有旧指纹时无法确认是真实新消息还是人工改卡前的旧消息，保守不自动重开。
      if (isNew && !stamp) isNew = false
    }
    else if (keys.length === 1 && prev) isNew = prev !== sig
    else if (prev && sig === prev) isNew = false
    else if (prev && scalarMatches.size === 0 && k === anchorKey) isNew = prev !== sig
    else isNew = stamp > 0 && stamp > baseline
    // 人工改卡/摘要更新看板后，旧时间戳消息不能仅凭 map 旧值再次触发恢复。
    if (isNew && stamp > 0 && stamp <= lastBoardTouch) isNew = false
    // 无用户消息时间戳的来源（旧 opencode/Hermes 缓存等）：会话整体更新时间都不晚于看板变更时，不可能是新消息。
    if (isNew && !stamp) {
      const up = Number(updatedAtByKey[k]) || 0
      if (up > 0 && up <= lastBoardTouch) isNew = false
    }
    if (isNew) return k
  }
  return ''
}

// 摘要非 auto 分支/歧义广播：丢弃 pending 时把其指纹保留进 map/scalar（不覆盖本次证据已更新的同会话）。
function discardPendingKeepingEvidence(task, evidenceSigMap = {}, observedSig = '') {
  const sig = String(task?.pendingOwnerSig || '')
  if (!sig) return
  const key = String(task.pendingOwnerSessionKey || task.sessionId || (Array.isArray(task.sessionKeys) ? task.sessionKeys[0] : '') || '')
  const map = { ...(task.liveUserSigs && typeof task.liveUserSigs === 'object' ? task.liveUserSigs : {}) }
  if (key && !Object.prototype.hasOwnProperty.call(evidenceSigMap, key)) map[key] = sig
  task.liveUserSigs = map
  if (!observedSig) {
    if (!task.observedUserSig) task.observedUserSig = sig
    if (!task.liveUserSig) task.liveUserSig = sig
  }
  clearPendingOwnerFields(task)
}

function taskLinkSets(task) {
  const keys = new Set((Array.isArray(task?.sessionKeys) ? task.sessionKeys : []).map(String).filter(Boolean))
  const ids = new Set()
  for (const x of [task?.sessionId, ...(Array.isArray(task?.sessionIds) ? task.sessionIds : [])]) {
    const s = String(x || '').trim()
    if (s) ids.add(s)
  }
  for (const k of keys) { const s = String(k); const i = s.indexOf(':'); ids.add(i >= 0 ? s.slice(i + 1) : s) }
  return { keys, ids }
}

// 按当前任务关联关系判定共享会话歧义（跨 sessionKeys 与 sessionId/sessionIds 归一；不含归档/done）。
function sharedSessionKeyForTask(task, list) {
  const mine = taskLinkSets(task)
  for (const other of list) {
    if (!other || other === task || other.archived || other.status === 'done') continue
    const o = taskLinkSets(other)
    for (const k of mine.keys) if (o.keys.has(k)) return k
    for (const id of mine.ids) {
      if (o.ids.has(id)) {
        for (const k of mine.keys) if (k.endsWith(':' + id)) return k
        for (const k of o.keys) if (k.endsWith(':' + id)) return k
        return id
      }
    }
  }
  return ''
}

function conflictCoreEqual(a, b) {
  if (!a || !b) return a === b
  const af = Array.isArray(a.fields) ? a.fields : []
  const bf = Array.isArray(b.fields) ? b.fields : []
  return af.length === bf.length && af.every((f, i) => f === bf[i])
    && !!a.ambiguous === !!b.ambiguous && String(a.sessionKey || '') === String(b.sessionKey || '')
    && String(a.observedNextStep || '') === String(b.observedNextStep || '')
}

function buildConflict(prev, { addFields = [], clearFields = [], ambiguous = null, sessionKey = '', observedNextStep = '', now = Date.now() } = {}) {
  const fields = new Set(Array.isArray(prev?.fields) ? prev.fields : [])
  for (const f of clearFields) fields.delete(f)
  for (const f of addFields) fields.add(f)
  let next
  if (ambiguous === true) {
    next = {
      fields: [...new Set([...fields, 'status', 'nextStep'])], ambiguous: true,
      sessionKey: sessionKey || prev?.sessionKey || '', observedNextStep: observedNextStep || prev?.observedNextStep || '', at: now,
    }
  } else if (prev?.ambiguous && ambiguous !== false) {
    next = prev
  } else if (fields.size) {
    next = { fields: [...fields], observedNextStep: observedNextStep || prev?.observedNextStep || '', at: now }
  } else next = ''
  if (conflictCoreEqual(prev, next)) return prev
  return next
}

export function isDshSessionRunning(s) {
  // DSH 日志 outcome 为空 = 新 turn 已开始但还没 turn/end（正在运行）；done/failed/其它终态不算运行。
  return s?.agent === 'dsh' && !s?.outcome
}

// 运行中的 DSH 会话只有助手工具输出/中间文本变化时，最多每 10 分钟重摘要一次；新用户消息或回合结束立即摘要。
export function shouldDeferProgressSummary(s, prev, now = Date.now(), debounceMs = PROGRESS_RUNNING_DEBOUNCE_MS) {
  if (!prev || prev.doing === undefined) return false
  if (!isDshSessionRunning(s)) return false
  if (!prev.summarizedAt || !prev.userSig) return false
  if (prev.semFp && prev.semFp === summarySemanticFingerprint(s)) return false
  if (prev.userSig !== sessionUserSignal(s)) return false
  return now - Number(prev.summarizedAt) < debounceMs
}

function clip(s, n = 200) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}
function sha(s, n = 10) {
  return createHash('sha1').update(String(s)).digest('hex').slice(0, n)
}

// 摘要/工作项状态 → 任务看板状态。自动核对只把“已完成”置为待确认/验收（review），永不自动 done。
export function mapItemStatusToTaskStatus(itemStatus) {
  if (itemStatus === 'done') return 'review'
  if (itemStatus === 'waiting') return 'waiting'
  return 'doing'
}

function stateOf(key, meta, cache) {
  if (!meta) return ''
  const s = (cache || {})[key]?.state
  return ['continue', 'waiting', 'done'].includes(s) ? s : ''
}
function aggregateState(states) {
  if (states.includes('continue')) return 'continue'
  if (states.includes('waiting')) return 'waiting'
  if (states.length) return 'done'
  return ''
}

function metaOf(s) {
  return { key: s.key, agent: s.agent, id: s.id, title: s.title || '', cwd: s.cwd || '', updatedAt: s.updatedAt, createdAt: s.createdAt, role: s.role || '', isSub: !!s.isSub, userCount: s.userCount || 0, lastUserAt: Number(s.lastUserAt) || 0, lastAssistantAt: Number(s.lastAssistantAt) || 0 }
}

// 轻量归并：把本轮已摘要会话写回 ledger.items（不改 habits/roster/lastScanAt/resultsSeen）。
// 归属规则（修 2026-12-29 漏读根因）：不再按 agent+cwd 把同目录所有会话并进旧工作项。
//   1) sessionOwner / item.sessionKeys 已有绑定 → 用该工作项；
//   2) 任务显式带了 sessionId/sessionIds/sessionKeys → 绑定到该任务（没有工作项就新建一个挂到该任务）；
//   3) 旧数据：无 sessionKeys 的工作项，只有当它对应任务仍未完成/暂停时，才允许用“同目录最近变化的一个会话”做一次性兼容绑定（之后写入 sessionKeys/sessionOwner 固定，不再扩大）；
//   4) 其余新会话不并入旧项、不覆盖旧任务，进入 unlinked（交给今日会话发现，由大总管决定立卡/关联）。
export function mergeProgressItems(ledger, sessions, cache, now = Date.now(), opts = {}) {
  const tasks = Array.isArray(opts.tasks) ? opts.tasks : []
  const base = ledger && typeof ledger === 'object' ? ledger : {}
  const items = (base.items || []).map((it) => ({ ...it, groups: Array.isArray(it.groups) ? [...it.groups] : [], samples: Array.isArray(it.samples) ? [...it.samples] : [], nextSteps: Array.isArray(it.nextSteps) ? [...it.nextSteps] : [], agents: Array.isArray(it.agents) ? [...it.agents] : [], roles: Array.isArray(it.roles) ? [...it.roles] : [], sessionKeys: Array.isArray(it.sessionKeys) ? [...it.sessionKeys] : [] }))
  const meta = { ...(base.sessionMeta || {}) }
  const owner = { ...(base.sessionOwner && typeof base.sessionOwner === 'object' ? base.sessionOwner : {}) }
  const touched = new Set()
  const createdIds = []
  const boundTaskIds = {}
  const unlinked = []
  const ok = (sessions || []).filter((s) => s && s.key && cache?.[s.key] && (!cache[s.key].fp || cache[s.key].fp === sessionFingerprint(s)))
  const taskOfItem = (it) => tasks.find((t) => t && t.insightId === it.id)
  const titleKey = (x) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase()
  const usableTitle = (x) => { const k = titleKey(x); return k.length >= 4 && !k.includes('未命名') }
  const titleCore = (x) => titleKey(x).replace(/[（(【\[].*?[）)】\]]/g, '').replace(/[\s，。；：、,.!?:：！？"'“”‘’「」『』《》—\-_/\\]+/g, '')
  const sameTitle = (a, b) => {
    if (!usableTitle(a) || !usableTitle(b)) return false
    const x = titleCore(a), y = titleCore(b)
    if (!x || !y) return false
    if (x === y) return true
    const short = Math.min(x.length, y.length)
    return short >= 6 && (x.includes(y) || y.includes(x))
  }
  const titleActive = (t) => t && !t.archived && t.status !== 'done' && t.status !== 'paused'
  // paused 任务仍要接收摘要实况（老板新消息可恢复 doing）；只有 archived/done 是冻结历史。paused 是否保持暂停/下一步由 applyProgressToTasks 判断。
  const taskFrozen = (it) => { const t = taskOfItem(it); return !!t && (t.archived === true || t.status === 'done') }
  const eligibleItem = (it) => !!it && !it.legacy && !it.frozen && !taskFrozen(it)
  const linkedTask = (s) => {
    // 显式关联允许 paused（老板在暂停任务会话里继续时由进展回流恢复）；done/archived 永远不再吞新活动。
    // 多任务共享同一会话时优先活跃任务，避免 paused 任务排在前面吞掉活跃任务的进展。
    const explicitMatches = tasks.filter((t) => t && !t.archived && t.status !== 'done' && (
      t.sessionId === s.id || (Array.isArray(t.sessionIds) && t.sessionIds.includes(s.id)) || (Array.isArray(t.sessionKeys) && t.sessionKeys.includes(s.key))
    ))
    const activeExplicit = explicitMatches.find((t) => ['todo', 'doing', 'waiting', 'review'].includes(t.status))
    if (activeExplicit) return activeExplicit
    const pausedExplicit = explicitMatches.find((t) => t.status === 'paused')
    if (pausedExplicit) return pausedExplicit
    // 旧版本自动/手工补的卡没有 sessionId：标题与当前会话标题一致时视为已关联（避免重复建卡，并让后续进展持续更新）。
    // 但只认尚未完成/暂停的任务；已 done/paused 的同名旧任务不能再吞掉新会话（还没立卡就报 unlinked，由发现层交大总管处理）。
    return tasks.find((t) => titleActive(t) && sameTitle(s.title, t.title)) || null
  }
  const markBound = (it, s) => {
    if (!it.sessionKeys.includes(s.key)) it.sessionKeys.push(s.key)
    if (!Array.isArray(it.sessionIds)) it.sessionIds = []
    if (s.id && !it.sessionIds.includes(s.id)) it.sessionIds.push(s.id)
    owner[s.key] = it.id
  }
  for (const s of ok) {
    meta[s.key] = metaOf(s)
    const c = cache[s.key]
    const gk = groupKeyOf(s)
    let it = null
    if (owner[s.key]) { const o = items.find((x) => x.id === owner[s.key]); if (eligibleItem(o)) it = o }
    if (!it) {
      const o = items.find((x) => Array.isArray(x.sessionKeys) && x.sessionKeys.includes(s.key))
      if (eligibleItem(o)) { it = o; owner[s.key] = it.id }
    }
    if (!it) {
      const lt = linkedTask(s)
      if (lt) {
        const existingLinked = lt.insightId ? items.find((x) => x.id === lt.insightId) || null : null
        if (existingLinked) {
          if (eligibleItem(existingLinked)) {
            it = existingLinked
            boundTaskIds[it.id] = lt.id
            markBound(it, s)
          }
        } else {
          let id = 'wi:sess-' + sha(s.key + '|' + (lt.id || s.title || ''), 10)
          let n = 1
          while (items.some((x) => x.id === id)) { id = 'wi:sess-' + sha(s.key + '|' + (lt.id || s.title || '') + '|' + n, 10); n += 1 }
          it = { id, title: clip(lt.title || s.title || c.doing || '未命名工作', 80), summary: clip(c.result || c.doing || '', 400), status: 'continue', archiveReady: false, suggestion: clip(c.nextStep || '', 200), agents: [], roles: [], sessionCount: 1, recentAt: 0, groups: [gk], samples: [], nextSteps: [], sessionKeys: [], sessionIds: [] }
          items.push(it); createdIds.push(id)
          boundTaskIds[it.id] = lt.id
          markBound(it, s)
        }
      }
    }
    // v2 起不再做“同目录单候选旧项”兼容绑定：没有显式会话归属（sessionOwner/sessionKeys/任务 sessionId/sessionIds/sessionKeys）的旧项一律不吸收新会话。
    if (!it) { unlinked.push({ key: s.key, id: s.id, agent: s.agent, title: s.title || '', cwd: s.cwd || '', updatedAt: Number(s.updatedAt) || 0 }); continue }
    if (!boundTaskIds[it.id]) {
      // 崩溃/历史恢复：即使 item 已存在，也把仍匹配的活跃任务 id 交给 apply 复用，防止再次重复建卡。
      const direct = tasks.find((t) => t && !t.archived && t.insightId === it.id)
      const lt2 = direct || linkedTask(s)
      if (lt2) boundTaskIds[it.id] = lt2.id
    }
    touched.add(it.id)
    if (s.agent && !it.agents.includes(s.agent)) it.agents.push(s.agent)
    if (s.role && !it.roles.includes(s.role) && it.roles.length < 6) it.roles.push(s.role)
    if (c.doing) {
      const v = clip(c.doing, 200)
      if (!it.samples.includes(v)) it.samples = [...it.samples, v].slice(-4)
    }
    if (c.nextStep) {
      const v = clip(c.nextStep, 200)
      it.nextSteps = [v, ...(it.nextSteps || []).filter((x) => x !== v)].slice(0, 3)
    }
    it.recentAt = Math.max(Number(it.recentAt) || 0, Number(s.updatedAt) || 0)
  }
  // 只按工作项自己显式绑定的会话聚合状态；未绑定的同目录会话绝不参与（防止一个新会话被别的旧会话/旧任务状态带偏）。
  for (const it of items) {
    if (!touched.has(it.id)) continue
    const keys = Array.isArray(it.sessionKeys) ? it.sessionKeys : []
    const members = keys.map((k) => meta[k]).filter(Boolean)
    it.sessionCount = Math.max(1, members.length)
    const latestAt = Math.max(Number(it.recentAt) || 0, ...members.map((m) => Number(m.updatedAt) || 0))
    it.recentAt = latestAt
    const activeMembers = members.filter((m) => (Number(m.updatedAt) || 0) >= latestAt - PROGRESS_STALE_SESSION_MS)
    const st = aggregateState(activeMembers.map((m) => stateOf(m.key, meta[m.key], cache)).filter(Boolean))
    if (st) { it.status = st; it.archiveReady = st === 'done' }
  }
  const nextCache = { ...(base.sessions || {}), ...cache }
  return { ledger: { ...base, items, sessions: nextCache, sessionMeta: meta, sessionOwner: owner }, touchedIds: [...touched], createdIds, unlinked, boundTaskIds }
}

// 把本轮变化的 items 同步到任务实况层与看板目标层（绝不自动 done；不覆盖 pinnedFields）。
// 现行规则：先写实况（所有活跃/暂停/待验收任务）；老板在关联会话有新消息时 review/paused 自动回 doing；
// 摘要证据明确时同步 nextStep 与 doing/waiting/review；done/archived 不自动改写。
export function applyProgressToTasks(tasks, items, { touchedIds, now = Date.now(), taskBindings = null, evidence = null, ambiguousSessions = null, settings = null } = {}) {
  const list = (tasks || []).map((t) => ({ ...t }))
  const touched = new Set(Array.isArray(touchedIds) ? touchedIds : (items || []).map((x) => x.id))
  const byId = new Map((items || []).map((it) => [it.id, it]))
  const taskMatchesItem = (t, it) => {
    if (t.insightId === it.id) return true
    const sk = Array.isArray(it.sessionKeys) ? it.sessionKeys : []
    const ids = Array.isArray(it.sessionIds) ? it.sessionIds : []
    if (sk.length && Array.isArray(t.sessionKeys) && t.sessionKeys.some((k) => sk.includes(k))) return true
    if (ids.length && t.sessionId && ids.includes(t.sessionId)) return true
    if (ids.length && Array.isArray(t.sessionIds) && t.sessionIds.some((x) => ids.includes(x))) return true
    return false
  }
  const live = (t) => !!t && !t.archived && t.status !== 'done' && !isTaskClosedByArchivedSession(t)
  const bindingOf = (it) => (taskBindings && typeof taskBindings === 'object' ? taskBindings[it.id] : '')
  const pickExisting = (it) => {
    // 1) 本轮显式绑定的活跃任务优先；旧 done 任务绝不能因 sessionKeys 排在前面就吞掉本轮进展。
    const boundId = bindingOf(it)
    if (boundId) { const b = list.find((t) => t.id === boundId); if (b && live(b)) return b }
    const direct = list.find((t) => t.insightId === it.id)
    if (direct) return direct
    const matches = list.filter((t) => live(t) && taskMatchesItem(t, it))
    const active = matches.find((t) => ['todo', 'doing', 'waiting', 'review'].includes(t.status))
    if (active) return active
    return matches.find((t) => t.status === 'paused') || null
  }
  let changed = 0
  let created = 0
  let updated = 0
  let linksChanged = 0
  const autoLog = []
  const ambiguousSet = ambiguousSessions instanceof Set ? ambiguousSessions : new Set(Array.isArray(ambiguousSessions) ? ambiguousSessions : [])
  for (const id of touched) {
    const it = byId.get(id)
    if (!it) continue
    const target = mapItemStatusToTaskStatus(it.status)
    const nextStep = clip((it.nextSteps && it.nextSteps[0]) || it.suggestion || '', 180)
    const agent = [(it.agents || []).join('/'), (it.roles && it.roles.length) ? it.roles.slice(0, 3).join('/') : ''].filter(Boolean).join(' · ')
    const existing = pickExisting(it)
    if (!existing) {
      const taskId = 'task-insight-' + String(it.id || '').replace(/^wi:/, '')
      if (list.some((t) => t.id === taskId)) continue
      const status = target
      const observedAt = Number(it.recentAt) || now
      const observedResult = clip((it.samples && it.samples[it.samples.length - 1]) || it.summary || '', 240)
      const newEvList = (Array.isArray(it.sessionKeys) ? it.sessionKeys : []).map((k) => evidence && evidence[k]).filter(Boolean)
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      const newEv = newEvList[0] || null
      const newSigMap = {}
      for (const k of (Array.isArray(it.sessionKeys) ? it.sessionKeys : [])) {
        const sig = String(evidence?.[k]?.userSig || '')
        if (sig) newSigMap[k] = sig
      }
      const task = {
        id: taskId, title: it.title || '未命名任务', status, nextStep, due: '', agent,
        notes: clip(it.summary || '', 400), insightTitle: it.title || '', insightAgent: agent,
        source: 'insight', insightId: it.id, createdAt: now, updatedAt: now, statusChangedAt: now,
        sessionId: (it.sessionIds && it.sessionIds.length === 1) ? it.sessionIds[0] : '',
        sessionIds: Array.isArray(it.sessionIds) ? [...it.sessionIds] : [],
        sessionKeys: Array.isArray(it.sessionKeys) ? [...it.sessionKeys] : [],
        progressNote: clip(observedResult || it.summary || '', 240), progressAt: observedAt,
        observedAt: Math.max(observedAt, Number(newEv?.updatedAt) || 0), observedState: it.status || 'continue', observedResult, observedNextStep: nextStep,
        observedUserSig: String(newEv?.userSig || ''), liveUserSig: String(newEv?.userSig || ''), liveAt: Math.max(observedAt, Number(newEv?.updatedAt) || 0),
        ...(Object.keys(newSigMap).length ? { liveUserSigs: newSigMap } : {}),
        latestUserAt: Number(newEv?.lastUserAt) || 0, latestUserText: clip(newEv?.lastUserText || '', 160),
        latestAssistantAt: Number(newEv?.lastAssistantAt) || 0, latestAssistantText: clip(newEv?.lastAssistantText || '', 200),
        latestActivityAt: Math.max(observedAt, Number(newEv?.updatedAt) || 0),
        autoProgress: { status, nextStep: nextStep || '', at: now },
      }
      list.push(task)
      changed += 1; created += 1; updated += 1
      continue
    }
    // 关联元数据（sessionKeys/sessionIds）写回任务；即使本轮只补上关联，也必须 saveTasks，不能因 changed=0 丢绑定。
    let linkedDirty = false
    const sk = Array.isArray(it.sessionKeys) ? it.sessionKeys : []
    if (sk.length) {
      const cur = Array.isArray(existing.sessionKeys) ? existing.sessionKeys : []
      if (sk.some((k) => !cur.includes(k))) { existing.sessionKeys = [...new Set([...cur, ...sk])]; linkedDirty = true }
    }
    const sids = Array.isArray(it.sessionIds) ? it.sessionIds : []
    if (sids.length) {
      const curIds = Array.isArray(existing.sessionIds) ? existing.sessionIds : []
      if (sids.some((x) => !curIds.includes(x))) { existing.sessionIds = [...new Set([...curIds, ...sids])]; linkedDirty = true }
      if (!existing.sessionId && sids.length === 1) { existing.sessionId = sids[0]; linkedDirty = true }
    }
    if (linkedDirty) linksChanged += 1
    // archived/done 为历史记录：不自动追加实况或改状态（旧完成卡不会被会话活动复活）。
    if (existing.archived || existing.status === 'done' || isTaskClosedByArchivedSession(existing)) continue
    const ambKey = sk.find((k) => ambiguousSet.has(k)) || ''

    const evPairs = sk.map((k) => ({ key: k, ev: evidence && evidence[k] })).filter((x) => x.ev)
      .sort((a, b) => (Number(b.ev.updatedAt) || 0) - (Number(a.ev.updatedAt) || 0))
    const evList = evPairs.map((x) => x.ev)
    const ev = evList[0] || null
    const evKey = evPairs[0]?.key || ''
    const observedAt = Math.max(Number(ev?.updatedAt) || 0, Number(it.recentAt) || 0)
    const observedState = ['continue', 'waiting', 'done'].includes(ev?.state)
      ? ev.state
      : (['continue', 'waiting', 'done'].includes(it.status) ? it.status : 'continue')
    const sampled = (it.samples && it.samples.length ? it.samples[it.samples.length - 1] : '') || it.summary || ''
    // 正在推进时优先展示当前 doing；已完成/验收时优先展示 result（避免旧 result 冒充当前进展）。
    const observedResult = clip(ev ? (ev.state === 'done' ? (ev.result || ev.doing || sampled) : (ev.doing || ev.result || sampled)) || '' : sampled, 240)
    const evidenceSigMap = {}
    for (const { key, ev: xe } of evPairs) { const sig = String(xe.userSig || ''); if (sig) evidenceSigMap[key] = sig }
    const observedNextStep = clip(ev?.nextStep || (it.nextSteps && it.nextSteps[0]) || '', 200)
    const prevUserSig = String(existing.observedUserSig || existing.liveUserSig || '')
    const lastBoardTouch = Math.max(Number(existing.statusChangedAt) || 0, Number(existing.updatedAt) || 0)
    const ownerBaseline = Math.max(lastBoardTouch, Number(existing.latestUserAt) || 0, Number(existing.pendingOwnerAt) || 0)
    const anchorKey = evPairs.find((x) => existing.sessionId && (x.key === existing.sessionId || x.key.endsWith(':' + existing.sessionId)))?.key
      || (sk.includes(existing.sessionKeys?.[0]) ? existing.sessionKeys[0] : sk[0]) || ''
    const ownerKey = detectOwnerKey({
      keys: evPairs.map((x) => x.key), sigByKey: evidenceSigMap,
      stampByKey: Object.fromEntries(evPairs.map((x) => [x.key, Number(x.ev.lastUserAt) || 0])),
      updatedAtByKey: Object.fromEntries(evPairs.map((x) => [x.key, Number(x.ev.updatedAt) || 0])),
      prevMap: existing.liveUserSigs, prevScalar: prevUserSig, anchorKey, lastBoardTouch, baseline: ownerBaseline,
    })
    const ownerNew = !!ownerKey
    const ownerEv = ownerKey ? evidence[ownerKey] : null
    const userEv = evPairs.reduce((best, x) => (Number(x.ev.lastUserAt) || 0) > (Number(best?.ev?.lastUserAt) || 0) ? x : best, null)?.ev || ev
    const assistantEv = evPairs.reduce((best, x) => (Number(x.ev.lastAssistantAt) || 0) > (Number(best?.ev?.lastAssistantAt) || 0) ? x : best, null)?.ev || ev
    const latestUserAt = Number(userEv?.lastUserAt) || 0
    const latestUserText = clip(userEv?.lastUserText || '', 160)
    const latestAssistantAt = Number(assistantEv?.lastAssistantAt) || 0
    const latestAssistantText = clip(assistantEv?.lastAssistantText || '', 200)
    const observedUserSig = String(ownerEv?.userSig || ev?.userSig || '')
    const canAutoBoard = taskAdvancePolicy(existing, settings) === 'auto'
    // 需要老板新消息触发 wait/review/paused→doing，但被歧义或 status 锁定挡住时，暂不消费用户指纹；解除阻塞后同一条消息仍能恢复。
    const wouldReopenOwner = canAutoBoard && ownerNew && ['waiting', 'review', 'paused'].includes(existing.status)
    const statusPinned = Array.isArray(existing.pinnedFields) && existing.pinnedFields.includes('status')
    const holdSig = wouldReopenOwner && (!!ambKey || statusPinned)
    const pendingSessionKey = ownerKey || evKey || ambKey || sk[0] || existing.sessionId || ''
    if (holdSig) {
      // 持久化待重放老板消息；解除歧义/解锁后由实时 tick 自动重放，不依赖 10 分钟会话回看。
      existing.pendingOwnerSig = observedUserSig
      existing.pendingOwnerAt = now
      existing.pendingOwnerSessionKey = pendingSessionKey
      const pendingText = clip(ownerEv?.lastUserText || latestUserText || '', 160)
      if (pendingText) existing.pendingOwnerText = pendingText
      if (observedNextStep || ownerEv?.nextStep) existing.pendingOwnerNextStep = ownerEv?.nextStep || observedNextStep
    }
    const beforeObs = JSON.stringify([
      existing.observedAt, existing.observedState, existing.observedResult, existing.observedNextStep, existing.observedUserSig,
      existing.latestUserAt, existing.latestUserText, existing.latestAssistantAt, existing.latestAssistantText, existing.progressNote, existing.progressAt,
    ])
    existing.observedAt = Math.max(Number(existing.observedAt) || 0, observedAt)
    if (observedState) existing.observedState = observedState
    if (observedResult) existing.observedResult = observedResult
    if (observedNextStep) existing.observedNextStep = observedNextStep
    if (observedUserSig && !holdSig) {
      existing.observedUserSig = observedUserSig; existing.liveUserSig = observedUserSig
    }
    if (Object.keys(evidenceSigMap).length) {
      const nextMap = { ...(existing.liveUserSigs && typeof existing.liveUserSigs === 'object' ? existing.liveUserSigs : {}) }
      for (const [k, sig] of Object.entries(evidenceSigMap)) if (!holdSig || k !== ownerKey) nextMap[k] = sig
      existing.liveUserSigs = nextMap
    }
    if (observedAt) existing.liveAt = Math.max(Number(existing.liveAt) || 0, observedAt)
    if (latestUserAt && latestUserAt >= (Number(existing.latestUserAt) || 0)) {
      existing.latestUserAt = latestUserAt
      if (latestUserText) existing.latestUserText = latestUserText
    }
    if (latestAssistantAt && latestAssistantAt >= (Number(existing.latestAssistantAt) || 0)) {
      existing.latestAssistantAt = latestAssistantAt
      if (latestAssistantText) existing.latestAssistantText = latestAssistantText
    }
    if (observedResult) {
      existing.progressNote = observedResult
      existing.progressAt = observedAt || now
    }
    const afterObs = JSON.stringify([
      existing.observedAt, existing.observedState, existing.observedResult, existing.observedNextStep, existing.observedUserSig,
      existing.latestUserAt, existing.latestUserText, existing.latestAssistantAt, existing.latestAssistantText, existing.progressNote, existing.progressAt,
    ])
    const obsChanged = beforeObs !== afterObs

    // 同一会话绑定多个未完成任务：实况事实归所有关联任务共享，但“这一轮老板消息/进展究竟属于哪个任务”无法可靠判定。
    // 因此只更新实况并标记待核实，绝不猜测性地改任何任务的 status/nextStep。
    if (ambKey) {
      if (!canAutoBoard) discardPendingKeepingEvidence(existing, evidenceSigMap, observedUserSig)
      const prevConflict = JSON.stringify(existing.syncConflict || null)
      const ambConflict = { fields: ['status', 'nextStep'], ambiguous: true, sessionKey: ambKey, observedNextStep: observedNextStep || existing.observedNextStep || '', at: now }
      existing.syncConflict = ambConflict
      const conflictChanged = prevConflict !== JSON.stringify(ambConflict)
      existing.latestActivityAt = Math.max(
        Number(existing.updatedAt) || 0, Number(existing.observedAt) || 0, Number(existing.latestUserAt) || 0,
        Number(existing.latestAssistantAt) || 0, Number(existing.progressAt) || 0,
      )
      if (obsChanged || conflictChanged) { changed += 1; updated += 1 }
      autoLog.push({ taskId: existing.id, title: existing.title || '', fromStatus: existing.status, toStatus: existing.status, nextStepChanged: false, ownerNew: !!ownerNew, observedState, observedAt, conflict: '', ambiguous: true })
      for (const other of list) {
        if (other === existing || other.archived || other.status === 'done') continue
        const linkedToItem = (Array.isArray(other.sessionKeys) && other.sessionKeys.some((k) => sk.includes(k)))
          || (other.sessionId && sids.includes(other.sessionId))
          || (Array.isArray(other.sessionIds) && other.sessionIds.some((id) => sids.includes(id)))
        if (!linkedToItem) continue
        const before = JSON.stringify([other.sessionKeys, other.sessionIds, other.sessionId, other.observedAt, other.observedState, other.observedResult, other.observedNextStep, other.observedUserSig, other.liveUserSig, other.liveAt, other.latestUserAt, other.latestUserText, other.latestAssistantAt, other.latestAssistantText, other.progressNote, other.progressAt, other.syncConflict])
        let otherLinkedDirty = false
        if (sk.length) {
          const cur = Array.isArray(other.sessionKeys) ? other.sessionKeys : []
          if (sk.some((k) => !cur.includes(k))) { other.sessionKeys = [...new Set([...cur, ...sk])]; otherLinkedDirty = true }
        }
        if (sids.length) {
          const curIds = Array.isArray(other.sessionIds) ? other.sessionIds : []
          if (sids.some((id) => !curIds.includes(id))) { other.sessionIds = [...new Set([...curIds, ...sids])]; otherLinkedDirty = true }
          if (!other.sessionId && sids.length === 1) { other.sessionId = sids[0]; otherLinkedDirty = true }
        }
        if (otherLinkedDirty) linksChanged += 1
        if (observedAt >= (Number(other.observedAt) || 0)) {
          for (const f of ['observedState', 'observedResult', 'observedNextStep', 'progressNote', 'progressAt']) {
            if (existing[f] !== undefined) other[f] = existing[f]
          }
          const otherAuto = taskAdvancePolicy(other, settings) === 'auto'
          if (!otherAuto) discardPendingKeepingEvidence(other, evidenceSigMap, observedUserSig)
          const otherHold = !!observedUserSig && otherAuto && ['waiting', 'review', 'paused'].includes(other.status) && String(other.observedUserSig || '') !== observedUserSig
          if (observedUserSig && !otherHold) {
            other.observedUserSig = observedUserSig; other.liveUserSig = observedUserSig
          }
          if (Object.keys(evidenceSigMap).length) {
            const nextOtherMap = { ...(other.liveUserSigs && typeof other.liveUserSigs === 'object' ? other.liveUserSigs : {}) }
            for (const [k, sig] of Object.entries(evidenceSigMap)) if (!otherHold || k !== ownerKey) nextOtherMap[k] = sig
            other.liveUserSigs = nextOtherMap
          }
          if (observedUserSig && otherHold) {
            other.pendingOwnerSig = observedUserSig
            other.pendingOwnerAt = now
            other.pendingOwnerSessionKey = pendingSessionKey
            const otherPendingText = clip(ownerEv?.lastUserText || latestUserText || '', 160)
            if (otherPendingText) other.pendingOwnerText = otherPendingText
            if (observedNextStep || ownerEv?.nextStep) other.pendingOwnerNextStep = ownerEv?.nextStep || observedNextStep
          }
          other.observedAt = Math.max(Number(other.observedAt) || 0, Number(existing.observedAt) || 0)
          if (existing.liveAt) other.liveAt = Math.max(Number(other.liveAt) || 0, Number(existing.liveAt) || 0)
        }
        if (latestUserAt && latestUserAt >= (Number(other.latestUserAt) || 0)) {
          other.latestUserAt = latestUserAt
          if (latestUserText) other.latestUserText = latestUserText
        }
        if (latestAssistantAt && latestAssistantAt >= (Number(other.latestAssistantAt) || 0)) {
          other.latestAssistantAt = latestAssistantAt
          if (latestAssistantText) other.latestAssistantText = latestAssistantText
        }
        other.syncConflict = ambConflict
        other.latestActivityAt = Math.max(
          Number(other.updatedAt) || 0, Number(other.observedAt) || 0, Number(other.latestUserAt) || 0,
          Number(other.latestAssistantAt) || 0, Number(other.progressAt) || 0,
        )
        const after = JSON.stringify([other.sessionKeys, other.sessionIds, other.sessionId, other.observedAt, other.observedState, other.observedResult, other.observedNextStep, other.observedUserSig, other.liveUserSig, other.liveAt, other.latestUserAt, other.latestUserText, other.latestAssistantAt, other.latestAssistantText, other.progressNote, other.progressAt, other.syncConflict])
        if (before !== after) {
          changed += 1; updated += 1
          autoLog.push({ taskId: other.id, title: other.title || '', fromStatus: other.status, toStatus: other.status, nextStepChanged: false, ownerNew: false, observedState, observedAt, conflict: '', ambiguous: true })
        }
      }
      continue
    }

    // manual/observe：只更新实况与用户/助手事实，不自动改状态/正式下一步、不写 pending；歧义解除时清合成歧义冲突。
    if (!canAutoBoard) {
      const prevConflict = JSON.stringify(existing.syncConflict || null)
      if (existing.syncConflict?.ambiguous) existing.syncConflict = ''
      const conflictChanged = prevConflict !== JSON.stringify(existing.syncConflict || null)
      const hadPending = !!existing.pendingOwnerSig
      discardPendingKeepingEvidence(existing, evidenceSigMap, observedUserSig)
      existing.latestActivityAt = Math.max(
        Number(existing.updatedAt) || 0, Number(existing.observedAt) || 0, Number(existing.latestUserAt) || 0,
        Number(existing.latestAssistantAt) || 0, Number(existing.progressAt) || 0,
      )
      if (obsChanged || conflictChanged || hadPending) { changed += 1; updated += 1 }
      continue
    }

    // 看板目标层：未锁定字段可按证据推进；绝不自动 done。
    const pinned = new Set((Array.isArray(existing.pinnedFields) ? existing.pinnedFields : []).filter((f) => PROGRESS_PINNABLE_FIELDS.includes(f)))
    let candidateStatus = existing.status
    if (ownerNew && ['waiting', 'review', 'paused'].includes(existing.status)) candidateStatus = 'doing'
    else if (existing.status !== 'review' && existing.status !== 'paused') {
      if (observedState === 'done') candidateStatus = 'review'
      else if (observedState === 'waiting' && ['doing', 'todo'].includes(existing.status)) candidateStatus = 'waiting'
      else if (observedState === 'continue' && ['todo', 'waiting'].includes(existing.status)) candidateStatus = 'doing'
    }
    const nextStepForEvidence = observedNextStep || (ownerNew && latestUserText ? clip('跟进老板最新要求：' + latestUserText, 200) : '')
    const prevStatus = existing.status
    const prevNext = existing.nextStep || ''
    let boardChanged = false
    const conflicts = []
    if (candidateStatus && candidateStatus !== existing.status) {
      if (pinned.has('status')) conflicts.push('status')
      else { existing.status = candidateStatus; existing.statusChangedAt = now; boardChanged = true }
    }
    // review/paused 没有真正进入新状态（无新老板消息，或被 pin 挡住）：保持正式下一步，只更新实况；进入 doing 后才同步下一步。
    // 任何任务状态转换被 pin 挡住时也不写正式下一步，避免在等待老板重放期间改写计划。
    const mayUpdateNext = conflicts.includes('status')
      ? false
      : (['review', 'paused'].includes(prevStatus) ? existing.status !== prevStatus : true)
    if (mayUpdateNext && nextStepForEvidence && nextStepForEvidence !== (existing.nextStep || '')) {
      if (pinned.has('nextStep')) conflicts.push('nextStep')
      else { existing.nextStep = nextStepForEvidence; boardChanged = true }
    }
    const prevConflict = JSON.stringify(existing.syncConflict || null)
    existing.syncConflict = conflicts.length ? { fields: conflicts, observedNextStep: nextStepForEvidence || existing.observedNextStep || '', at: now } : ''
    const conflictChanged = prevConflict !== JSON.stringify(existing.syncConflict || null)
    if (ownerNew && !holdSig) clearPendingOwnerFields(existing)
    if (boardChanged) existing.updatedAt = now
    if (boardChanged || !existing.autoProgress) existing.autoProgress = { status: existing.status, nextStep: existing.nextStep || '', at: now }
    existing.latestActivityAt = Math.max(
      Number(existing.updatedAt) || 0, Number(existing.observedAt) || 0, Number(existing.latestUserAt) || 0,
      Number(existing.latestAssistantAt) || 0, Number(existing.progressAt) || 0,
    )
    if (boardChanged || obsChanged || conflictChanged) { changed += 1; updated += 1 }
    if (boardChanged || ownerNew || conflicts.length) {
      autoLog.push({
        taskId: existing.id, title: existing.title || '', fromStatus: prevStatus, toStatus: existing.status,
        nextStepChanged: prevNext !== (existing.nextStep || ''), ownerNew: !!ownerNew,
        observedState, observedAt, conflict: conflicts.join(','),
      })
    }
  }
  return { tasks: list, changed, updated, created, linksChanged, autoLog }
}


// 实时实况层：只根据会话日志事实更新任务（无 LLM、不受摘要 10 分钟冷却影响）。
export function liveTurnStateOfSession(s) {
  const agent = String(s?.agent || '')
  const outcome = String(s?.outcome || s?.stateHint || '')
  if (agent === 'workbuddy-desktop') {
    if (outcome === 'done' || outcome === 'completed') return 'ended'
    if (outcome === 'failed' || outcome === 'error') return 'failed'
    if (outcome === 'running' || outcome === 'working' || outcome === 'active' || outcome === 'pending') return 'running'
    return 'unknown'
  }
  if (agent === 'dsh') {
    if (!s?.outcome) return 'running'
    if (s.outcome === 'failed' || s.outcome === 'error') return 'failed'
    return 'ended' // 任意终止（done/aborted/max-tokens/blocked 等）统一归一为 ended
  }
  if (outcome === 'done' || outcome === 'completed') return 'ended'
  if (outcome === 'failed' || outcome === 'error') return 'failed'
  return 'unknown'
}

// 纯函数：把最近变化的会话事实（用户/助手最新消息、活动时间、回合状态）写入显式关联任务。
// owner 新消息在归属无歧义时立即恢复 waiting/review/paused→doing（不等摘要）；多活跃任务共享会话时只广播实况并标歧义待核实。
// 多关联会话：检查任务匹配到的全部会话是否与其他活跃任务共享；事实按时间取最新，避免最新会话掩盖另一会话的歧义。
function setTaskConflict(task, opts) {
  const next = buildConflict(task.syncConflict, opts)
  if (next === task.syncConflict) return false
  task.syncConflict = next
  return true
}

// 阻塞解除自动重评：不依赖会话是否有新活动；按当前任务关联重算共享歧义，并重放阻塞期间保留的老板消息。
function reEvaluateBlockedTasks(tasks, now, settings = null) {
  let changed = 0; let ownerEvents = 0
  const autoLog = []
  for (const t of tasks) {
    if (!t) continue
    if (t.archived || t.status === 'done' || isTaskClosedByArchivedSession(t)) {
      const beforeDone = JSON.stringify(t)
      if (t.pendingOwnerSig) clearPendingOwnerFields(t)
      if (JSON.stringify(t) !== beforeDone) changed += 1
      continue
    }
    const before = JSON.stringify(t)
    const prevStatus = t.status
    const prevConflict = t.syncConflict && typeof t.syncConflict === 'object' ? t.syncConflict : null
    const sharedKey = sharedSessionKeyForTask(t, tasks)
    let conflictChanged = false; let boardChanged = false; let pendingReplay = false
    if (sharedKey) {
      if (setTaskConflict(t, { ambiguous: true, sessionKey: sharedKey, observedNextStep: t.pendingOwnerNextStep || prevConflict?.observedNextStep || t.observedNextStep || '', now })) conflictChanged = true
    } else if (prevConflict?.ambiguous) {
      if (setTaskConflict(t, { ambiguous: false, clearFields: ['status', 'nextStep'], now })) conflictChanged = true
    }
    const statusPinned = Array.isArray(t.pinnedFields) && t.pinnedFields.includes('status')
    const nextPinned = Array.isArray(t.pinnedFields) && t.pinnedFields.includes('nextStep')
    const canAutoBoard = taskAdvancePolicy(t, settings) === 'auto'
    const pendingSig = String(t.pendingOwnerSig || '')
    const inWaitingPool = ['waiting', 'review', 'paused'].includes(t.status)
    const pendingAt = Number(t.pendingOwnerAt) || 0
    const boardTouchedAt = Math.max(Number(t.statusChangedAt) || 0, Number(t.updatedAt) || 0)
    // 人工改卡/暂停会把 updatedAt/statusChangedAt 推进到 pending 之后：陈旧 pending 直接丢弃，绝不覆盖人工决定。
    const pendingStale = !!pendingSig && pendingAt > 0 && pendingAt < boardTouchedAt
    if (pendingSig && (!canAutoBoard || pendingStale)) {
      // manual/observe 不自动重放；陈旧 pending 也丢弃。都先把指纹记为已消费，避免带会话证据的 live tick 再次误重开。
      consumePendingOwner(t)
      if (!statusPinned && t.syncConflict && !t.syncConflict.ambiguous) setTaskConflict(t, { clearFields: ['status'], now })
    } else if (pendingSig && inWaitingPool) {
      if (sharedKey) {
        // 仍共享：保持歧义冲突与 pending，等待后续重评。
      } else if (statusPinned) {
        if (setTaskConflict(t, { addFields: ['status'], observedNextStep: t.pendingOwnerNextStep || t.observedNextStep || '', now })) conflictChanged = true
      } else {
        // 解除阻塞：执行 waiting/review/paused→doing，消费保留的老板消息与下一步。
        const candidate = String(t.pendingOwnerNextStep || (t.pendingOwnerText ? clip('跟进老板最新要求：' + t.pendingOwnerText, 200) : ''))
        t.status = 'doing'; t.statusChangedAt = now; t.updatedAt = now; boardChanged = true
        const clearFields = ['status']
        if (candidate && candidate !== (t.nextStep || '')) {
          if (nextPinned) {
            if (setTaskConflict(t, { clearFields, addFields: ['nextStep'], observedNextStep: candidate, now })) conflictChanged = true
          } else {
            t.nextStep = candidate; clearFields.push('nextStep')
            if (setTaskConflict(t, { clearFields, observedNextStep: candidate, now })) conflictChanged = true
          }
        } else if (setTaskConflict(t, { clearFields, observedNextStep: candidate || t.observedNextStep || '', now })) conflictChanged = true
        t.liveUserSig = pendingSig; t.observedUserSig = pendingSig
        if (t.pendingOwnerSessionKey) t.liveUserSigs = { ...(t.liveUserSigs && typeof t.liveUserSigs === 'object' ? t.liveUserSigs : {}), [t.pendingOwnerSessionKey]: pendingSig }
        clearPendingOwnerFields(t)
        pendingReplay = true; ownerEvents += 1
      }
    } else if (pendingSig) {
      consumePendingOwner(t)
    }
    const after = JSON.stringify(t)
    if (before !== after) changed += 1
    if (pendingReplay || boardChanged || conflictChanged) {
      autoLog.push({
        taskId: t.id, title: t.title || '', ownerNew: pendingReplay, assistantUpdated: false,
        statusChanged: prevStatus !== t.status, fromStatus: prevStatus, toStatus: t.status, ambiguous: !!sharedKey,
        conflict: t.syncConflict && !t.syncConflict.ambiguous ? (t.syncConflict.fields || []).join(',') : (t.syncConflict?.ambiguous ? 'ambiguous' : ''),
        pendingReplay, conflictChanged, liveAt: Number(t.liveAt) || 0, liveTurnState: t.liveTurnState || 'unknown',
      })
    }
  }
  return { changed, ownerEvents, autoLog }
}

// 纯函数：把最近变化的会话事实（用户/助手最新消息、活动时间、回合状态）写入显式关联任务。
// owner 新消息在归属无歧义时立即恢复 waiting/review/paused→doing（不等摘要）；多活跃任务共享会话时只广播实况并标歧义待核实。
// 多关联会话：检查任务匹配到的全部会话是否与其他活跃任务共享，并按会话分别记录已应用的用户指纹（避免最新会话切换被误判为新消息）。
export function applyLiveEvidenceToTasks(tasks, sessions, now = Date.now(), settings = null) {
  const list = (tasks || []).map((t) => ({ ...t }))
  const sessList = (Array.isArray(sessions) ? sessions : []).filter(Boolean)
  const re = reEvaluateBlockedTasks(list, now, settings)
  let changed = re.changed; let linksChanged = 0; let ownerEvents = re.ownerEvents
  const autoLog = [...re.autoLog]
  if (!sessList.length) return { tasks: list, changed, linksChanged, ownerEvents, autoLog }
  const byId = new Map(); const byKey = new Map()
  for (const s of sessList) {
    if (s.id) {
      const id = String(s.id)
      if (!byId.has(id)) byId.set(id, [])
      byId.get(id).push(s)
    }
    if (s.key) byKey.set(s.key, s)
  }
  for (const t of list) {
    if (!t || t.archived || t.status === 'done' || isTaskClosedByArchivedSession(t)) continue
    const keys = Array.isArray(t.sessionKeys) ? t.sessionKeys : []
    const sids = [t.sessionId, ...(Array.isArray(t.sessionIds) ? t.sessionIds : [])].map((x) => String(x || '').trim()).filter(Boolean)
    const matched = new Map()
    // 先按显式 sessionKeys（agent:id）匹配：避免不同来源恰好同 id 时把另一个来源的会话混入同一任务。
    for (const k of keys) { const s = byKey.get(k); if (s) matched.set(s.key || k, s) }
    const keyedIds = new Set([...matched.values()].map((sx) => sx.id).filter(Boolean).map(String))
    const taskAgent = String(t.agent || '').trim().split(/[\s·,/]+/)[0] || ''
    for (const id of sids) {
      if (keyedIds.has(id)) continue
      const cands = byId.get(id) || []
      if (!cands.length) continue
      const s = (taskAgent && cands.find((sx) => String(sx.agent || '') === taskAgent)) || cands[cands.length - 1]
      matched.set(s.key || ('id:' + id), s)
    }
    const linked = [...matched.values()].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    if (!linked.length) continue
    const s = linked[0]
    // 是否存在某个匹配会话被多个未完成任务共享（检查所有匹配会话，而不只看最新一个）。
    const linkedTasksFor = (sx) => list.filter((o) => o && !o.archived && o.status !== 'done' && (
      (sx.id && (o.sessionId === sx.id || (Array.isArray(o.sessionIds) && o.sessionIds.includes(sx.id))))
      || (sx.key && Array.isArray(o.sessionKeys) && o.sessionKeys.includes(sx.key))
    ))
    const shared = linked.find((sx) => linkedTasksFor(sx).length > 1) || null
    const ambiguous = !!shared
    const ambSessionKey = shared?.key || s.key || ''
    const canAutoBoard = taskAdvancePolicy(t, settings) === 'auto'
    const lastBoardTouch = Math.max(Number(t.statusChangedAt) || 0, Number(t.updatedAt) || 0)
    const entries = linked.map((sx) => ({ sx, key: sx.key || sx.id, sig: sessionUserSignal(sx), stamp: Number(sx.lastUserAt) || 0 }))
    const sigMap = { ...(t.liveUserSigs && typeof t.liveUserSigs === 'object' ? t.liveUserSigs : {}) }
    const prevLegacy = String(t.liveUserSig || t.observedUserSig || '')
    const ownerBaseline = Math.max(lastBoardTouch, Number(t.latestUserAt) || 0, Number(t.pendingOwnerAt) || 0)
    const pendingSigNow = String(t.pendingOwnerSig || '')
    const pendingKeyNow = String(t.pendingOwnerSessionKey || '')
    const anchorKey = entries.find((e) => t.sessionId && e.sx.id === t.sessionId)?.key
      || (Array.isArray(t.sessionKeys) && entries.find((e) => e.key === t.sessionKeys[0])?.key) || entries[0].key
    const ownerKey = detectOwnerKey({
      keys: entries.map((e) => e.key), sigByKey: Object.fromEntries(entries.map((e) => [e.key, e.sig])),
      stampByKey: Object.fromEntries(entries.map((e) => [e.key, e.stamp])),
      updatedAtByKey: Object.fromEntries(entries.map((e) => [e.key, Number(e.sx.updatedAt) || 0])),
      prevMap: sigMap, prevScalar: prevLegacy,
      anchorKey, lastBoardTouch, baseline: ownerBaseline,
    })
    // 已持久化在 pendingOwnerSig 的同一阻塞消息不再重复视为新消息（避免每 tick 重复审计）。
    const ownerEntryRaw = ownerKey ? (entries.find((e) => e.key === ownerKey) || null) : null
    const ownerPendingSuppressed = !!(ownerEntryRaw && pendingSigNow && ownerEntryRaw.sig === pendingSigNow && (!pendingKeyNow || pendingKeyNow === ownerEntryRaw.key))
    const ownerEntry = ownerPendingSuppressed ? null : ownerEntryRaw
    const ownerNew = !!ownerEntry
    const currentSig = ownerEntry ? ownerEntry.sig : sessionUserSignal(s)
    const prevLatestUserAt = Number(t.latestUserAt) || 0; const prevLatestUserText = t.latestUserText || ''
    const prevLatestAssistantAt = Number(t.latestAssistantAt) || 0; const prevLatestAssistantText = t.latestAssistantText || ''
    // 跨所有匹配会话合并事实：时间戳取最大；非 DSH 无时间戳则用最新会话文本。
    let latestUserAt = 0; let latestUserText = ''
    for (const sx of linked) if (Number(sx.lastUserAt) > latestUserAt) { latestUserAt = Number(sx.lastUserAt); latestUserText = clip(sx.lastUserText || '', 160) }
    if (!latestUserAt) latestUserText = clip(s.lastUserText || '', 160)
    let latestAssistantAt = 0; let latestAssistantText = ''
    for (const sx of linked) if (Number(sx.lastAssistantAt) > latestAssistantAt) { latestAssistantAt = Number(sx.lastAssistantAt); latestAssistantText = clip(sx.lastAssistantText || '', 200) }
    if (!latestAssistantAt) latestAssistantText = clip(s.lastAssistantText || '', 200)
    const liveAt = Math.max(...linked.map((sx) => Number(sx.updatedAt) || 0))
    const before = JSON.stringify(t)
    let linkDirty = false
    for (const sx of linked) {
      if (sx.id) {
        const curIds = Array.isArray(t.sessionIds) ? t.sessionIds : []
        if (!curIds.includes(sx.id)) { t.sessionIds = [...(Array.isArray(t.sessionIds) ? t.sessionIds : []), sx.id]; linkDirty = true }
        if (!t.sessionId) { t.sessionId = sx.id; linkDirty = true }
      }
      if (sx.key && !(Array.isArray(t.sessionKeys) && t.sessionKeys.includes(sx.key))) {
        t.sessionKeys = [...new Set([...(Array.isArray(t.sessionKeys) ? t.sessionKeys : []), sx.key])]; linkDirty = true
      }
    }
    if (linkDirty) linksChanged += 1
    t.liveAt = Math.max(Number(t.liveAt) || 0, liveAt)
    t.liveTurnState = liveTurnStateOfSession(s)
    if (latestUserAt && latestUserAt >= prevLatestUserAt) {
      t.latestUserAt = latestUserAt
      if (latestUserText) t.latestUserText = latestUserText
    } else if (!latestUserAt && latestUserText && (ownerNew || !prevLatestUserText)) {
      t.latestUserText = latestUserText
    }
    if (latestAssistantAt && latestAssistantAt >= prevLatestAssistantAt) {
      t.latestAssistantAt = latestAssistantAt
      if (latestAssistantText) t.latestAssistantText = latestAssistantText
    } else if (!latestAssistantAt && latestAssistantText) {
      t.latestAssistantText = latestAssistantText
    }
    t.latestActivityAt = Math.max(Number(t.latestActivityAt) || 0, Number(t.liveAt) || 0, Number(t.latestUserAt) || 0, Number(t.latestAssistantAt) || 0, Number(t.updatedAt) || 0, Number(t.observedAt) || 0)
    const assistantUpdated = (!!latestAssistantAt && latestAssistantAt !== prevLatestAssistantAt)
      || (!latestAssistantAt && !!latestAssistantText && latestAssistantText !== prevLatestAssistantText)
    const pinned = new Set((Array.isArray(t.pinnedFields) ? t.pinnedFields : []).filter((f) => PROGRESS_PINNABLE_FIELDS.includes(f)))
    const prevStatus = t.status
    const wouldReopenOwner = canAutoBoard && ownerNew && ['waiting', 'review', 'paused'].includes(t.status)
    let boardChanged = false; let conflictChanged = false; let ownerEvent = false
    let consumeSig = true
    const rememberPending = (ent) => {
      const prevPendingSig = String(t.pendingOwnerSig || '')
      t.pendingOwnerSig = ent.sig
      t.pendingOwnerAt = now
      t.pendingOwnerSessionKey = ent.key
      if (ent.sx.lastUserText) t.pendingOwnerText = clip(ent.sx.lastUserText || '', 160)
      if (prevPendingSig !== ent.sig || !t.pendingOwnerNextStep) t.pendingOwnerNextStep = t.observedNextStep || ''
    }
    if (ambiguous) {
      // 歧义时不猜归属；若老板新消息本应触发状态恢复却被歧义挡住，不消费指纹并持久化待重放消息。
      if (wouldReopenOwner) { consumeSig = false; rememberPending(ownerEntry || entries[0]) }
      if (setTaskConflict(t, { ambiguous: true, sessionKey: ambSessionKey, observedNextStep: t.pendingOwnerNextStep || t.observedNextStep || '', now })) conflictChanged = true
    } else {
      if (t.syncConflict?.ambiguous && setTaskConflict(t, { ambiguous: false, clearFields: ['status', 'nextStep'], now })) conflictChanged = true
      if (wouldReopenOwner) {
        ownerEvent = true
        if (pinned.has('status')) {
          // status 锁定挡下恢复：保留旧指纹并持久化 pending，解锁后同一条老板消息仍触发恢复。
          consumeSig = false
          rememberPending(ownerEntry || entries[0])
          if (setTaskConflict(t, { addFields: ['status'], observedNextStep: t.pendingOwnerNextStep || t.observedNextStep || '', now })) conflictChanged = true
        } else {
          t.status = 'doing'; t.statusChangedAt = now; t.updatedAt = now; boardChanged = true
          clearPendingOwnerFields(t)
          if (setTaskConflict(t, { clearFields: ['status'], observedNextStep: ownerEntry?.sx?.lastUserText || t.observedNextStep || '', now })) conflictChanged = true
        }
      }
    }
    // 更新按会话的已应用指纹表：被阻塞的 owner 会话保留旧指纹（或保持未记录），其它会话正常记录；消费后更新并同步 scalar。
    const ownerConsumed = ownerEntry ? consumeSig && (!wouldReopenOwner || !ambiguous && !pinned.has('status')) : false
    const pendingBlockedKey = String(t.pendingOwnerSig || '') ? (entries.find((e) => e.sig === String(t.pendingOwnerSig) && (!t.pendingOwnerSessionKey || e.key === String(t.pendingOwnerSessionKey)))?.key || '') : ''
    for (const ent of entries) {
      if (ownerEntry && ent.key === ownerEntry.key && !ownerConsumed) continue
      if (pendingBlockedKey && ent.key === pendingBlockedKey) continue
      sigMap[ent.key] = ent.sig
    }
    t.liveUserSigs = sigMap
    if (ownerEntry && ownerConsumed && ownerEntry.sig) t.liveUserSig = ownerEntry.sig
    const after = JSON.stringify(t)
    if (before !== after) changed += 1
    if (ownerEvent) ownerEvents += 1
    if (ownerNew || assistantUpdated || boardChanged || conflictChanged) {
      autoLog.push({
        taskId: t.id, title: t.title || '', ownerNew: !!ownerNew, assistantUpdated: !!assistantUpdated,
        statusChanged: prevStatus !== t.status, fromStatus: prevStatus, toStatus: t.status, ambiguous,
        conflict: t.syncConflict && !t.syncConflict.ambiguous ? (t.syncConflict.fields || []).join(',') : (t.syncConflict?.ambiguous ? 'ambiguous' : ''),
        conflictChanged, liveAt, liveTurnState: t.liveTurnState,
      })
    }
  }
  return { tasks: list, changed, linksChanged, ownerEvents, autoLog }
}

// 所有关联会话已归档的任务统一收尾（不调 LLM）。读取/对账异常只记审计，不能中断实时同步/进展核对。
async function reconcileArchivedNow({ store, now, audit }) {
  try {
    const keys = await readArchivedSessionKeys()
    const r = reconcileArchivedSessionTasks(store, keys, now)
    if (r.changed || r.closed || r.markedDone || r.pinnedPending) {
      audit({ type: 'archived_sessions_reconciled', closed: r.closed, markedDone: r.markedDone, pinnedPending: r.pinnedPending, changed: r.changed, cancelledWork: r.cancelledWork })
    }
    return r
  } catch (e) {
    try { audit({ type: 'archived_sessions_reconcile_error', error: String(e?.message || e).slice(0, 160) }) } catch { /* ignore */ }
    return null
  }
}

// 实时同步入口：由 engine tick 每分钟调用；只读取最近 10 分钟有更新的 DSH/opencode/Hermes/WorkBuddy 桌面会话，不调 LLM、不受摘要冷却影响。
export async function runLiveEvidenceSync({ store, settings, now = Date.now(), collect = collectInsightSessions, audit = () => {} } = {}) {
  await reconcileArchivedNow({ store, now, audit })
  const since = Math.max(0, now - LIVE_EVIDENCE_LOOKBACK_MS)
  let collected
  try { collected = await collect(settings, now, since) }
  catch (e) {
    audit({ type: 'live_evidence_error', stage: 'collect', error: String(e?.message || e).slice(0, 160) })
    return { ok: false, error: String(e?.message || e).slice(0, 160) }
  }
  let sessions = collected?.sessions || []
  // 显式绑定 WorkBuddy 桌面的活跃任务不受 10 分钟回看窗口限制：每次都按会话 id 重新取一次真实状态/最新可见文本，
  // 这样停在等授权/长时间无新消息的任务也能在完成后更新为“已结束”，不会一直显示旧实况。
  try {
    const wbIds = new Set()
    const tasksNow = store.loadTasks()
    for (const t of tasksNow) {
      if (!t || t.archived || t.status === 'done' || isTaskClosedByArchivedSession(t)) continue
      const ids = [t.sessionId, ...(Array.isArray(t.sessionIds) ? t.sessionIds : [])].filter(Boolean).map(String)
      let keyBound = false
      for (const k of Array.isArray(t.sessionKeys) ? t.sessionKeys : []) {
        const s = String(k || '')
        if (s.startsWith(WORKBUDDY_AGENT + ':')) { ids.push(s.slice(WORKBUDDY_AGENT.length + 1)); keyBound = true }
      }
      const isWorkbuddyTask = WORKBUDDY_AGENT === String(t.agent || '') || String(t.linkedAgent || '') === WORKBUDDY_AGENT || keyBound
      if (!isWorkbuddyTask) continue
      for (const id of ids) if (id) wbIds.add(id)
    }
    if (wbIds.size) {
      const wb = await readWorkbuddySessions({ days: 30, now, since: 0 })
      const freshBound = wb.sessions.filter((s) => wbIds.has(String(s.id || '')))
      sessions = [...sessions.filter((s) => !(s.agent === WORKBUDDY_AGENT && wbIds.has(String(s.id || '')))), ...freshBound]
    }
  } catch (e) {
    audit({ type: 'live_evidence_error', stage: 'workbuddy-linked', error: String(e?.message || e).slice(0, 160) })
  }
  const applied = applyLiveEvidenceToTasks(store.loadTasks(), sessions, now, settings)
  if (applied.changed || applied.linksChanged) store.saveTasks(applied.tasks)
  for (const ev of (applied.autoLog || []).filter((x) => x.ownerNew || x.assistantUpdated || x.statusChanged || x.conflict || x.conflictChanged || x.pendingReplay)) audit({ type: 'task_live_observed', ...ev })
  try {
    const st = store.loadState()
    st.liveEvidence = { lastScanAt: now, lastRunAt: now, scanned: sessions.length, lastChanged: applied.changed, lastUserEvents: applied.ownerEvents }
    store.saveState(st)
  } catch { /* observation audit must not break tick */ }
  return { ok: true, scanned: sessions.length, changed: applied.changed, ownerEvents: applied.ownerEvents }
}

// 会话换新（owner rollover）时把活跃任务的关联继承到新会话；旧 id 保留在 sessionIds 里供历史追溯，不改任务内容/时间。
export function inheritSessionLinksOnRollover(tasks, fromSessionId, toSessionId, now = Date.now()) {
  const from = String(fromSessionId || '').trim(); const to = String(toSessionId || '').trim()
  const list = (tasks || []).map((t) => ({ ...t }))
  if (!from || !to || from === to) return { tasks: list, changed: 0 }
  let changed = 0
  const toKey = 'dsh:' + to
  for (const t of list) {
    if (!t || t.archived || t.status === 'done') continue
    const ids = Array.isArray(t.sessionIds) ? t.sessionIds.map(String) : []
    const linked = t.sessionId === from || ids.includes(from) || (Array.isArray(t.sessionKeys) && t.sessionKeys.includes('dsh:' + from))
    if (!linked) continue
    let dirty = false
    const nextIds = [...new Set([...(ids.length ? ids : (t.sessionId ? [String(t.sessionId)] : [])), from, to])]
    if (nextIds.length !== ids.length) { t.sessionIds = nextIds; dirty = true }
    if (t.sessionId === from || (!t.sessionId && linked)) { t.sessionId = to; dirty = true }
    const keys = Array.isArray(t.sessionKeys) ? t.sessionKeys : []
    if (!keys.includes(toKey)) { t.sessionKeys = [...new Set([...keys, toKey])]; dirty = true }
    if (dirty) changed++
  }
  return { tasks: list, changed }
}

// 主流程：增量扫会话 → 有新变化才调轻量摘要 → 合并 items → 同步任务（不通知老板）。
export async function runProgressSync({
  store, llm, now = Date.now(), manual = false, audit = () => {},
  collect = collectInsightSessions, summarize = summarizeSessions,
  cooldownMs = PROGRESS_COOLDOWN_MS, maxSessions = PROGRESS_MAX_SESSIONS,
} = {}) {
  await reconcileArchivedNow({ store, now, audit })
  const settings = store.loadSettings()
  if (!settings.enabled) return { ok: false, skipped: 'disabled', summary: '大总管未启用' }
  if (settings.llm?.enabled === false) return { ok: false, skipped: 'llm-disabled', summary: 'LLM 已关闭' }
  if (!llm || typeof llm.complete !== 'function') return { ok: false, skipped: 'no-llm', summary: 'LLM 不可用' }
  const state0 = store.loadState()
  const ps0 = state0.progressSync && typeof state0.progressSync === 'object' ? state0.progressSync : {}
  if (!manual && ps0.lastLLMAt && now - Number(ps0.lastLLMAt) < cooldownMs) return { ok: true, skipped: 'cooldown', summary: '冷却中，下轮再核对' }
  const ledger = store.loadLedger()
  if (ledger.job && ledger.job.status === 'running') return { ok: true, skipped: 'insight-running', summary: '了解你进行中，稍后核对' }
  const baseScanAt = Number(ps0.lastScanAt) || Number(ledger.lastScanAt) || 0
  // 还没有任何会话索引（首次学习完成前）不扫，避免冷启动全量扫描；学习完成后 ledger.lastScanAt 才有值。
  if (!baseScanAt) return { ok: true, skipped: 'not-initialized', summary: '尚未建立会话索引' }
  const since = Math.max(0, baseScanAt - 3000)
  let collected
  try { collected = await collect(settings, now, since) } catch (e) {
    audit({ type: 'progress_sync_error', stage: 'collect', error: String(e?.message || e).slice(0, 160) })
    return { ok: false, skipped: 'collect-error', summary: '读取会话失败' }
  }
  const sessions = collected?.sessions || []
  const cache = { ...(ledger.sessions || {}) }
  const changed = sessions.filter((s) => { const c = cache[s.key]; return !c || c.fp !== sessionFingerprint(s) })
  changed.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  if (!changed.length) {
    const st = store.loadState()
    st.progressSync = { ...(st.progressSync || {}), lastScanAt: now, lastRunAt: now, lastStatus: 'unchanged', lastChanged: 0, deferred: {} }
    store.saveState(st)
    return { ok: true, scanned: sessions.length, changed: 0, summarized: 0, updated: 0, created: 0, remaining: 0, summary: '无新变化' }
  }
  // 公平分批：上一轮没轮到的变化（deferred）下一轮优先（最旧的先处理），新变化按最新优先，避免持续有新消息时旧变化永远饥饿。
  const deferredPrev = ps0.deferred && typeof ps0.deferred === 'object' ? ps0.deferred : {}
  const ordered = [
    ...changed.filter((s) => Object.prototype.hasOwnProperty.call(deferredPrev, s.key)).sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0)),
    ...changed.filter((s) => !Object.prototype.hasOwnProperty.call(deferredPrev, s.key)),
  ]
  const batch = ordered.slice(0, Math.max(1, Number(maxSessions) || PROGRESS_MAX_SESSIONS))
  const deferredAll = () => Object.fromEntries(changed.map((s) => [s.key, Number(s.updatedAt) || 0]))
  const deferredThisRound = []
  const eligible = batch.filter((s) => {
    if (shouldDeferProgressSummary(s, cache[s.key], now)) { deferredThisRound.push(s); return false }
    return true
  })
  if (!eligible.length) {
    const st = store.loadState()
    st.progressSync = {
      ...(st.progressSync || {}), lastRunAt: now, lastChanged: changed.length, lastSummarized: 0, lastUpdated: 0, lastCreated: 0,
      lastStatus: 'deferred', deferred: deferredAll(),
    }
    store.saveState(st)
    audit({ type: 'progress_deferred', count: deferredThisRound.length, pending: changed.length, keys: deferredThisRound.map((s) => s.key).slice(0, 8), debounceMs: PROGRESS_RUNNING_DEBOUNCE_MS })
    return { ok: true, skipped: 'deferred', scanned: sessions.length, changed: changed.length, summarized: 0, updated: 0, created: 0, remaining: changed.length, summary: `运行中会话刚有更新，${deferredThisRound.length} 个稍后再摘要（新用户消息/回合结束会立即摘要）` }
  }
  {
    const st = store.loadState()
    st.progressSync = { ...(st.progressSync || {}), lastRunAt: now, lastLLMAt: now, lastStatus: 'running' }
    store.saveState(st)
  }
  let okCount = 0
  try {
    okCount = await summarize({ llm, sessions: eligible, cache, batchSize: 8, audit, retries: 1, now })
  } catch (e) {
    audit({ type: 'progress_sync_error', stage: 'summarize', error: String(e?.message || e).slice(0, 160) })
    try { const st = store.loadState(); st.progressSync = { ...(st.progressSync || {}), lastStatus: 'error', deferred: deferredAll() }; store.saveState(st) } catch { /* ignore */ }
    return { ok: false, skipped: 'summarize-error', summary: '会话进展摘要失败' }
  }
  const okSessions = eligible.filter((s) => { const c = cache[s.key]; return c && c.fp === sessionFingerprint(s) })
  if (!okSessions.length) {
    const st = store.loadState()
    st.progressSync = { ...(st.progressSync || {}), lastStatus: 'error', deferred: deferredAll() }
    store.saveState(st)
    audit({ type: 'progress_sync_error', stage: 'summarize', error: '摘要失败（LLM 无输出或报错）', attempted: eligible.length })
    return { ok: false, skipped: 'summarize-empty', summary: '会话进展摘要失败' }
  }
  const tasksNow = store.loadTasks()
  const merged = mergeProgressItems(ledger, okSessions, cache, now, { tasks: tasksNow })
  const evidence = {}
  for (const s of okSessions) {
    const c = cache[s.key] || {}
    evidence[s.key] = {
      updatedAt: Number(s.updatedAt) || 0,
      lastUserAt: Number(s.lastUserAt) || 0,
      lastUserText: String(s.lastUserText || ''),
      lastAssistantAt: Number(s.lastAssistantAt) || 0,
      lastAssistantText: String(s.lastAssistantText || ''),
      userSig: sessionUserSignal(s),
      state: c.state || '',
      doing: c.doing || '',
      result: c.result || '',
      nextStep: c.nextStep || '',
      outcome: s.outcome || '',
    }
  }
  // 同一会话显式关联多个未完成任务 → 无法可靠判定这一轮进展属于哪张卡：只广播实况，不自动改状态/下一步。
  const ambiguousSessions = new Set()
  const okKeySet = new Set(okSessions.map((s) => s.key))
  for (const it of merged.ledger.items || []) {
    if (!merged.touchedIds.includes(it.id)) continue
    const keys = (Array.isArray(it.sessionKeys) ? it.sessionKeys : []).filter((k) => okKeySet.has(k))
    if (!keys.length) continue
    const sids = Array.isArray(it.sessionIds) ? it.sessionIds : []
    const linked = tasksNow.filter((t) => t && !t.archived && t.status !== 'done' && (
      (Array.isArray(t.sessionKeys) && t.sessionKeys.some((k) => keys.includes(k)))
      || (t.sessionId && sids.includes(t.sessionId))
      || (Array.isArray(t.sessionIds) && t.sessionIds.some((id) => sids.includes(id)))
    ))
    if (linked.length > 1) for (const k of keys) ambiguousSessions.add(k)
  }
  const applied = applyProgressToTasks(tasksNow, merged.ledger.items || [], { touchedIds: merged.touchedIds, now, taskBindings: merged.boundTaskIds, evidence, ambiguousSessions, settings })
  const unlinkedCount = merged.unlinked.length
  store.saveLedger({ ...merged.ledger, generatedAt: now })
  if (applied.changed || applied.linksChanged) store.saveTasks(applied.tasks)
  for (const ev of (applied.autoLog || []).filter((x) => x.fromStatus !== x.toStatus || x.nextStepChanged || x.ownerNew || x.conflict || x.ambiguous)) {
    audit({ type: 'task_progress_applied', ...ev })
  }
  const okKeys = new Set(okSessions.map((s) => s.key))
  const remainingSessions = changed.filter((s) => !okKeys.has(s.key))
  const remaining = remainingSessions.length
  const deferredNext = Object.fromEntries(remainingSessions.map((s) => [s.key, Number(s.updatedAt) || 0]))
  {
    const st = store.loadState()
    st.progressSync = {
      ...(st.progressSync || {}), lastScanAt: remaining > 0 ? since : now, lastRunAt: now, lastStatus: 'ok',
      lastChanged: changed.length, lastSummarized: okSessions.length, lastUpdated: applied.changed, lastCreated: applied.created,
      deferred: deferredNext,
    }
    store.saveState(st)
  }
  const summary = `核对 ${changed.length} 个新变化，更新 ${applied.changed} 条任务${unlinkedCount ? `，${unlinkedCount} 个未匹配任务（已交会话发现）` : ''}${remaining > 0 ? `（余 ${remaining} 个下轮继续${deferredThisRound.length ? `，含 ${deferredThisRound.length} 个运行中会话延后` : ''}）` : ''}`
  audit({ type: 'progress_synced', scanned: sessions.length, changed: changed.length, summarized: okSessions.length, tasksChanged: applied.changed, linksChanged: applied.linksChanged, autoProgressEvents: (applied.autoLog || []).length, ambiguousSessions: ambiguousSessions.size, created: applied.created, remaining, unlinked: merged.unlinked.map((x) => x.title).slice(0, 8) })
  return { ok: true, scanned: sessions.length, changed: changed.length, summarized: okSessions.length, updated: applied.changed, created: applied.created, remaining, unlinked: merged.unlinked, summary }
}
