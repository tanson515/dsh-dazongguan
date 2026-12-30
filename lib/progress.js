// 白天增量进展核对（E6 子项 progress）：只把会话新变化同步到任务看板，不替代每晚盘点/维护。
// 约束：无变化零 LLM；冷却节流；不改用户习惯/助手一览；不自动标 done；不覆盖人工/大总管改过的状态与下一步。
import { createHash } from 'node:crypto'
import {
  collectInsightSessions, sessionFingerprint, summarizeSessions, groupKeyOf, summarySemanticFingerprint, sessionUserSignal,
} from './insight.js'

export const PROGRESS_COOLDOWN_MS = 10 * 60 * 1000
export const PROGRESS_MAX_SESSIONS = 8
export const PROGRESS_STALE_SESSION_MS = 24 * 60 * 60 * 1000
export const PROGRESS_RUNNING_DEBOUNCE_MS = 10 * 60 * 1000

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
  return { key: s.key, agent: s.agent, id: s.id, title: s.title || '', cwd: s.cwd || '', updatedAt: s.updatedAt, createdAt: s.createdAt, role: s.role || '', isSub: !!s.isSub, userCount: s.userCount || 0 }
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
  const taskFrozen = (it) => { const t = taskOfItem(it); return !!t && (t.archived === true || t.status === 'done' || t.status === 'paused') }
  const eligibleItem = (it) => !!it && !it.legacy && !it.frozen && !taskFrozen(it)
  const linkedTask = (s) => {
    const explicit = tasks.find((t) => t && titleActive(t) && (
      t.sessionId === s.id || (Array.isArray(t.sessionIds) && t.sessionIds.includes(s.id)) || (Array.isArray(t.sessionKeys) && t.sessionKeys.includes(s.key))
    ))
    if (explicit) return explicit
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

// 把本轮变化的 items 同步到任务看板（基线保护；不自动 done；不动 paused/done/review/archived 的状态/下一步）。
export function applyProgressToTasks(tasks, items, { touchedIds, now = Date.now(), taskBindings = null } = {}) {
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
  let changed = 0
  let created = 0
  let updated = 0
  for (const id of touched) {
    const it = byId.get(id)
    if (!it) continue
    const target = mapItemStatusToTaskStatus(it.status)
    const nextStep = clip((it.nextSteps && it.nextSteps[0]) || '', 180)
    const agent = [(it.agents || []).join('/'), (it.roles && it.roles.length) ? it.roles.slice(0, 3).join('/') : ''].filter(Boolean).join(' · ')
    const boundTaskId = taskBindings && typeof taskBindings === 'object' ? taskBindings[it.id] : ''
    // 自检修复：mergeProgressItems 按标题匹配到的活跃人工任务可能尚无 sessionId，apply 必须沿用该匹配，不能重复建 task-insight 卡。
    const existing = list.find((t) => taskMatchesItem(t, it)) || (boundTaskId ? list.find((t) => t.id === boundTaskId) : null)
    if (!existing) {
      const status = target
      const task = {
        id: 'task-insight-' + String(it.id || '').replace(/^wi:/, ''),
        title: it.title || '未命名任务', status, nextStep, due: '', agent,
        notes: clip(it.summary || '', 400), insightTitle: it.title || '', insightAgent: agent,
        source: 'insight', insightId: it.id, createdAt: now, updatedAt: now,
        sessionId: (it.sessionIds && it.sessionIds.length === 1) ? it.sessionIds[0] : '',
        sessionIds: Array.isArray(it.sessionIds) ? [...it.sessionIds] : [],
        sessionKeys: Array.isArray(it.sessionKeys) ? [...it.sessionKeys] : [],
        progressNote: clip(it.samples?.[it.samples.length - 1] || it.summary || '', 240), progressAt: Number(it.recentAt) || now,
        autoProgress: { status, nextStep: nextStep || '', at: now },
      }
      if (list.some((t) => t.id === task.id)) continue
      list.push(task)
      changed += 1; created += 1; updated += 1
      continue
    }
    // 把工作项↔会话的绑定写回任务（即使任务已暂停/完成也保留关联，供发现层判定“已立卡”）。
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
    // 关联元数据（sessionKeys/sessionIds）写回任务不算“进展更新”；有真实进展/状态改动才计入 changed。
    void linkedDirty
    if (existing.archived || existing.status === 'paused' || existing.status === 'done') continue
    let touchedTask = false
    const latest = clip((it.samples && it.samples.length ? it.samples[it.samples.length - 1] : '') || '', 240)
    if (latest && existing.progressNote !== latest) {
      existing.progressNote = latest
      existing.progressAt = now
      touchedTask = true
    }
    // review 等老板/大总管确认：保留原状态与下一步，只更新进展字段
    if (existing.status === 'review') {
      if (touchedTask) { changed += 1; updated += 1 }
      continue
    }
    // 大总管/老板手工建的任务（source=agent 等）只同步进展说明，绝不自动改状态/下一步：状态由人维护。
    // 只有洞察自动建的卡（source=insight，或旧测试里未标 source）才允许自动推进状态与下一步。
    if (existing.source && existing.source !== 'insight') {
      if (touchedTask) { changed += 1; updated += 1 }
      continue
    }
    const base = existing.autoProgress && typeof existing.autoProgress === 'object' ? existing.autoProgress : null
    const managed = !base || existing.status === base.status
    if (!managed) {
      if (touchedTask) { changed += 1; updated += 1 }
      continue
    }
    const was = { status: existing.status, nextStep: existing.nextStep || '' }
    if (target !== existing.status) existing.status = target
    if (nextStep && (!existing.nextStep || (base && existing.nextStep === base.nextStep))) existing.nextStep = nextStep
    const realChange = existing.status !== was.status || (existing.nextStep || '') !== was.nextStep
    if (realChange) existing.updatedAt = now
    const baselineNeeded = !base
    if (realChange || touchedTask || baselineNeeded) { changed += 1; updated += 1 }
    if (baselineNeeded || realChange) existing.autoProgress = { status: existing.status, nextStep: existing.nextStep || '', at: now }
  }
  return { tasks: list, changed, updated, created }
}

// 主流程：增量扫会话 → 有新变化才调轻量摘要 → 合并 items → 同步任务（不通知老板）。
export async function runProgressSync({
  store, llm, now = Date.now(), manual = false, audit = () => {},
  collect = collectInsightSessions, summarize = summarizeSessions,
  cooldownMs = PROGRESS_COOLDOWN_MS, maxSessions = PROGRESS_MAX_SESSIONS,
} = {}) {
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
  const merged = mergeProgressItems(ledger, okSessions, cache, now, { tasks: store.loadTasks() })
  const applied = applyProgressToTasks(store.loadTasks(), merged.ledger.items || [], { touchedIds: merged.touchedIds, now, taskBindings: merged.boundTaskIds })
  const unlinkedCount = merged.unlinked.length
  store.saveLedger({ ...merged.ledger, generatedAt: now })
  if (applied.changed) store.saveTasks(applied.tasks)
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
  audit({ type: 'progress_synced', scanned: sessions.length, changed: changed.length, summarized: okSessions.length, tasksChanged: applied.changed, created: applied.created, remaining, unlinked: merged.unlinked.map((x) => x.title).slice(0, 8) })
  return { ok: true, scanned: sessions.length, changed: changed.length, summarized: okSessions.length, updated: applied.changed, created: applied.created, remaining, unlinked: merged.unlinked, summary }
}
