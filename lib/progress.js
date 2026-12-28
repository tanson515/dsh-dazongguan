// 白天增量进展核对（E6 子项 progress）：只把会话新变化同步到任务看板，不替代每晚盘点/维护。
// 约束：无变化零 LLM；冷却节流；不改用户习惯/助手一览；不自动标 done；不覆盖人工/大总管改过的状态与下一步。
import { createHash } from 'node:crypto'
import {
  collectInsightSessions, sessionFingerprint, summarizeSessions, groupKeyOf,
} from './insight.js'

export const PROGRESS_COOLDOWN_MS = 10 * 60 * 1000
export const PROGRESS_MAX_SESSIONS = 8
export const PROGRESS_STALE_SESSION_MS = 24 * 60 * 60 * 1000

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
export function mergeProgressItems(ledger, sessions, cache, now = Date.now()) {
  const base = ledger && typeof ledger === 'object' ? ledger : {}
  const items = (base.items || []).map((it) => ({ ...it, groups: Array.isArray(it.groups) ? [...it.groups] : [], samples: Array.isArray(it.samples) ? [...it.samples] : [], nextSteps: Array.isArray(it.nextSteps) ? [...it.nextSteps] : [], agents: Array.isArray(it.agents) ? [...it.agents] : [], roles: Array.isArray(it.roles) ? [...it.roles] : [] }))
  const meta = { ...(base.sessionMeta || {}) }
  const touched = new Set()
  const createdIds = []
  const ok = (sessions || []).filter((s) => s && s.key && cache?.[s.key] && (!cache[s.key].fp || cache[s.key].fp === sessionFingerprint(s)))
  for (const s of ok) {
    meta[s.key] = metaOf(s)
    const c = cache[s.key]
    const gk = groupKeyOf(s)
    let it = items.find((x) => (x.groups || []).includes(gk))
    if (!it) {
      const title = clip(c.doing || s.title || '未命名工作', 80)
      let id = 'wi:' + sha(gk + '|' + title, 10)
      let n = 1
      while (items.some((x) => x.id === id)) { id = 'wi:' + sha(gk + '|' + title + '|' + n, 10); n += 1 }
      it = {
        id, title, summary: clip(c.result || c.doing || '', 400), status: 'continue', archiveReady: false, suggestion: clip(c.nextStep || '', 200),
        agents: [], roles: [], sessionCount: 1, recentAt: 0, groups: [gk], samples: [], nextSteps: [],
      }
      items.push(it)
      createdIds.push(id)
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
  // 用 item 名下全部已知会话的最新状态聚合（避免单个会话结束就把多会话任务标完成）
  for (const it of items) {
    if (!touched.has(it.id)) continue
    const gs = new Set(it.groups || [])
    const members = Object.entries(meta).filter(([, m]) => m && gs.has(groupKeyOf({ agent: m.agent, cwd: m.cwd })))
    it.sessionCount = Math.max(1, members.length)
    const latestAt = Math.max(Number(it.recentAt) || 0, ...members.map(([, m]) => Number(m.updatedAt) || 0))
    it.recentAt = latestAt
    // 只按“最近仍活跃”的会话聚合：与 item 最新活动相差超过 24h 的旧会话视为历史，不再用它的 continue 永久卡住整个任务。
    const activeMembers = members.filter(([, m]) => (Number(m.updatedAt) || 0) >= latestAt - PROGRESS_STALE_SESSION_MS)
    const st = aggregateState(activeMembers.map(([k]) => stateOf(k, meta[k], cache)).filter(Boolean))
    if (st) { it.status = st; it.archiveReady = st === 'done' }
  }
  const nextCache = { ...(base.sessions || {}), ...cache }
  return { ledger: { ...base, items, sessions: nextCache, sessionMeta: meta }, touchedIds: [...touched], createdIds }
}

// 把本轮变化的 items 同步到任务看板（基线保护；不自动 done；不动 paused/done/review/archived 的状态/下一步）。
export function applyProgressToTasks(tasks, items, { touchedIds, now = Date.now() } = {}) {
  const list = (tasks || []).map((t) => ({ ...t }))
  const touched = new Set(Array.isArray(touchedIds) ? touchedIds : (items || []).map((x) => x.id))
  const byId = new Map((items || []).map((it) => [it.id, it]))
  let changed = 0
  let created = 0
  let updated = 0
  for (const id of touched) {
    const it = byId.get(id)
    if (!it) continue
    const target = mapItemStatusToTaskStatus(it.status)
    const nextStep = clip((it.nextSteps && it.nextSteps[0]) || '', 180)
    const agent = [(it.agents || []).join('/'), (it.roles && it.roles.length) ? it.roles.slice(0, 3).join('/') : ''].filter(Boolean).join(' · ')
    const existing = list.find((t) => t.insightId === it.id)
    if (!existing) {
      const status = target
      const task = {
        id: 'task-insight-' + String(it.id || '').replace(/^wi:/, ''),
        title: it.title || '未命名任务', status, nextStep, due: '', agent,
        notes: clip(it.summary || '', 400), insightTitle: it.title || '', insightAgent: agent,
        source: 'insight', insightId: it.id, createdAt: now, updatedAt: now,
        progressNote: clip(it.samples?.[it.samples.length - 1] || it.summary || '', 240), progressAt: Number(it.recentAt) || now,
        autoProgress: { status, nextStep: nextStep || '', at: now },
      }
      if (list.some((t) => t.id === task.id)) continue
      list.push(task)
      changed += 1; created += 1; updated += 1
      continue
    }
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
    if (realChange) {
      existing.updatedAt = now
    }
    const baselineNeeded = !base
    if (realChange || touchedTask || baselineNeeded) {
      changed += 1; updated += 1
    }
    if (baselineNeeded || realChange) {
      existing.autoProgress = { status: existing.status, nextStep: existing.nextStep || '', at: now }
    }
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
  {
    const st = store.loadState()
    st.progressSync = { ...(st.progressSync || {}), lastRunAt: now, lastLLMAt: now, lastStatus: 'running' }
    store.saveState(st)
  }
  let okCount = 0
  try {
    okCount = await summarize({ llm, sessions: batch, cache, batchSize: 8, audit, retries: 1 })
  } catch (e) {
    audit({ type: 'progress_sync_error', stage: 'summarize', error: String(e?.message || e).slice(0, 160) })
    try { const st = store.loadState(); st.progressSync = { ...(st.progressSync || {}), lastStatus: 'error', deferred: deferredAll() }; store.saveState(st) } catch { /* ignore */ }
    return { ok: false, skipped: 'summarize-error', summary: '会话进展摘要失败' }
  }
  const okSessions = batch.filter((s) => { const c = cache[s.key]; return c && c.fp === sessionFingerprint(s) })
  if (!okSessions.length) {
    const st = store.loadState()
    st.progressSync = { ...(st.progressSync || {}), lastStatus: 'error', deferred: deferredAll() }
    store.saveState(st)
    audit({ type: 'progress_sync_error', stage: 'summarize', error: '摘要失败（LLM 无输出或报错）', attempted: batch.length })
    return { ok: false, skipped: 'summarize-empty', summary: '会话进展摘要失败' }
  }
  const merged = mergeProgressItems(ledger, okSessions, cache, now)
  const applied = applyProgressToTasks(store.loadTasks(), merged.ledger.items || [], { touchedIds: merged.touchedIds, now })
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
  const summary = `核对 ${changed.length} 个新变化，更新 ${applied.changed} 条任务${remaining > 0 ? `（余 ${remaining} 个下轮继续）` : ''}`
  audit({ type: 'progress_synced', scanned: sessions.length, changed: changed.length, summarized: okSessions.length, tasksChanged: applied.changed, created: applied.created, remaining })
  return { ok: true, scanned: sessions.length, changed: changed.length, summarized: okSessions.length, updated: applied.changed, created: applied.created, remaining, summary }
}
