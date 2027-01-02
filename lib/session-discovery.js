// 今日新会话 / 变更会话发现（跨全部 DSH 工作区 + opencode + Hermes + WorkBuddy 桌面）。
// 设计：不调用 LLM；以真实会话事件时间/消息数/标题/结束状态为口径；今日索引固定进入大总管输入；
// 读不到的源显式报盲区；旧日记录不重报；未关联任务要求大总管立卡或说明原因。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readDshSessions, readOpencodeSessions, readHermesSessions, readWorkbuddySessions, isOwnerSession, groupKeyOf } from './insight.js'
import { resolveHermesDbPath, resolveWorkbuddyPaths, WORKBUDDY_AGENT } from './workbuddy.js'
import { isTaskClosedByArchivedSession } from './archived-sessions.js'

export const SESSION_DISCOVERY_NOTIFY_PREFIX = 'sess-disc:'
export const SESSION_DISCOVERY_RESULT_PREFIX = 'discovery:'

function sha(s, n = 12) { return createHash('sha1').update(String(s)).digest('hex').slice(0, n) }
function clip(s, n = 160) { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x }
function pad(n) { return String(n).padStart(2, '0') }
export function localDateKey(now = Date.now()) { const d = new Date(now); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
export function startOfLocalDay(now = Date.now()) { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() }
function hhmm(ts) { if (!ts) return '—'; const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
function dateTime(ts) { if (!ts) return '—'; const d = new Date(ts); return `${d.getMonth() + 1}-${pad(d.getDate())} ${hhmm(ts)}` }
function outcomeOf(s) { return s?.outcome || (s?.stateHint === 'done' ? 'done' : s?.stateHint === 'failed' ? 'failed' : '') }
function isSubSession(s) { return s?.agent === 'dsh' && s?.isSub === true || !!s?.parentId && s?.agent === 'opencode' && s?.isSub === true }
// 展示真实状态：DSH 日志没有任何 turn/end（例如被强行停止、只留下工具调用）时，不能写成“进行中”，明确标为未收尾/可能已中断。
function statusLabelOf(it) {
  if (it?.outcome === 'done') return '已完成'
  if (it?.outcome === 'failed') return '失败'
  if (it?.outcome) return String(it.outcome)
  if (it?.agent === 'dsh' && !(Number(it?.lastTurnEndAt) > 0)) return '未收尾/可能已中断（日志无 turn/end）'
  return '进行中'
}

// 大总管核实后标记某会话“不立卡 + 原因”：写入 state.sessionDiscovery.noCard 并审计，之后发现块不再把它当未关联任务重复催。
export function recordSessionNoCard(store, { sessionId = '', sessionIds = [], reason = '', now = Date.now() } = {}) {
  const ids = [...new Set([sessionId, ...(Array.isArray(sessionIds) ? sessionIds : [])].map((x) => String(x || '').trim()).filter(Boolean))]
  const why = clip(reason, 200)
  if (!ids.length) return { ok: false, error: '需要 sessionId（今日会话发现里给的会话 id）' }
  if (!why) return { ok: false, error: '需要 reason（不立卡的原因，会进入审计）' }
  const state = store.loadState()
  const sd = state.sessionDiscovery && typeof state.sessionDiscovery === 'object' ? state.sessionDiscovery : {}
  const noCard = sd.noCard && typeof sd.noCard === 'object' ? { ...sd.noCard } : {}
  const marked = []
  for (const id of ids) {
    let title = ''
    for (const day of Object.values(sd.days || {})) {
      for (const it of Object.values(day?.items || {})) {
        if (it && String(it.id) === id) { if (!title) title = it.title || ''; it.noCard = { reason: why, at: now } }
      }
    }
    noCard[id] = { reason: why, at: now, title }
    marked.push({ id, title })
  }
  state.sessionDiscovery = { ...sd, noCard, updatedAt: sd.updatedAt || now }
  store.saveState(state)
  try { store.appendAudit({ type: 'session_discovery_no_card', sessionIds: ids, titles: marked.map((x) => String(x.title || '').slice(0, 60)).filter(Boolean).slice(0, 10), reason: why }) } catch { /* ignore */ }
  return { ok: true, marked }
}

// 汇总扫描各源；所有读不到的错误/缺失都进 blindSpots，不静默跳过。
export async function collectDiscoverySources({ settings = {}, now = Date.now(), since = startOfLocalDay(now) - 60000, paths = {} } = {}) {
  const dshHome = paths.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dshRoot = paths.dshRoot || path.join(dshHome, 'sessions')
  // DZG_OPENCODE_DB / DZG_HERMES_DB 仅用于测试或非默认安装路径覆盖，避免测试读到真实用户数据库。
  const opencodeDb = paths.opencodeDb || process.env.DZG_OPENCODE_DB || path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db')
  const hermesDb = resolveHermesDbPath({ dbPath: paths.hermesDb })
  const sources = []
  const blindSpots = []
  const all = []
  // DSH：全工作区
  const dshStats = {}
  try {
    const read = readDshSessions({ days: 2, now, since, root: dshRoot, workspaceFile: paths.workspaceFile || path.join(dshHome, 'storages', 'workspace.json'), stats: dshStats })
    const errs = [...(dshStats.workspaceErrors || []).map((e) => `工作区 ${e.workspace}: ${e.error}`)]
    if (dshStats.parseErrors) errs.push(`解析失败 ${dshStats.parseErrors} 个会话`)
    sources.push({ agent: 'dsh', path: dshRoot, ok: !!dshStats.rootExists && errs.length === 0, exists: !!dshStats.rootExists, workspaces: dshStats.workspaces || 0, sessionDirs: dshStats.sessionDirs || 0, read: read.length, emptySkipped: dshStats.emptySkipped || 0, archivedSkipped: dshStats.archivedSkipped || 0, error: errs.join('；') || (dshStats.rootError || '') })
    if (!dshStats.rootExists) blindSpots.push(`DSH 会话目录不可读：${dshRoot}${dshStats.rootError ? '（' + dshStats.rootError + '）' : '（不存在）'}`)
    else if (errs.length) blindSpots.push(`DSH 部分读不全：${errs.join('；')}`)
    all.push(...read)
  } catch (e) {
    const error = String(e?.message || e).slice(0, 140)
    sources.push({ agent: 'dsh', path: dshRoot, ok: false, exists: false, workspaces: 0, read: 0, error })
    blindSpots.push(`DSH 会话读取失败：${error}`)
  }
  // opencode
  try {
    if (!fs.existsSync(opencodeDb)) {
      sources.push({ agent: 'opencode', path: opencodeDb, ok: false, exists: false, read: 0, error: '数据库不存在' })
      blindSpots.push('opencode 数据库不存在（未读取）')
    } else {
      const read = await readOpencodeSessions({ days: 2, now, since, dbPath: opencodeDb })
      sources.push({ agent: 'opencode', path: opencodeDb, ok: true, exists: true, read: read.length })
      all.push(...read)
    }
  } catch (e) {
    const error = String(e?.message || e).slice(0, 140)
    sources.push({ agent: 'opencode', path: opencodeDb, ok: false, exists: true, read: 0, error })
    blindSpots.push(`opencode 读取失败：${error}`)
  }
  // Hermes
  try {
    if (!fs.existsSync(hermesDb)) {
      sources.push({ agent: 'hermes', path: hermesDb, ok: false, exists: false, read: 0, error: '数据库不存在' })
      blindSpots.push('Hermes 数据库不存在（未读取）')
    } else {
      const read = await readHermesSessions({ days: 2, now, since, dbPath: hermesDb })
      sources.push({ agent: 'hermes', path: hermesDb, ok: true, exists: true, read: read.length })
      all.push(...read)
    }
  } catch (e) {
    const error = String(e?.message || e).slice(0, 140)
    sources.push({ agent: 'hermes', path: hermesDb, ok: false, exists: true, read: 0, error })
    blindSpots.push(`Hermes 读取失败：${error}`)
  }
  // WorkBuddy 桌面：只读本地库与对话日志；失败/格式不支持记盲区，不影响其他来源
  const wbPaths = resolveWorkbuddyPaths({ dbPath: paths.workbuddyDb, projectsRoot: paths.workbuddyProjectsRoot })
  try {
    const wb = await readWorkbuddySessions({ days: 2, now, since, dbPath: wbPaths.dbPath, projectsRoot: wbPaths.projectsRoot })
    const st = wb.stats || {}
    if (st.error) {
      sources.push({ agent: WORKBUDDY_AGENT, path: wbPaths.dbPath, ok: false, exists: !!st.exists, read: 0, error: st.error, skipped: st.skipped || {} })
      if (st.error === '数据库不存在') blindSpots.push(`WorkBuddy 桌面会话不可读（数据库不存在：${wbPaths.dbPath}）`)
      else blindSpots.push(`WorkBuddy 桌面会话不可读（${st.error}）`)
    } else {
      sources.push({ agent: WORKBUDDY_AGENT, path: wbPaths.dbPath, ok: true, exists: true, read: wb.sessions.length, skipped: st.skipped || {}, parseErrors: st.parseErrors || 0, missingLog: st.missingLog || 0 })
      all.push(...wb.sessions)
    }
  } catch (e) {
    const error = String(e?.message || e).slice(0, 140)
    sources.push({ agent: WORKBUDDY_AGENT, path: wbPaths.dbPath, ok: false, exists: false, read: 0, error })
    blindSpots.push(`WorkBuddy 桌面会话不可读（读取失败：${error}）`)
  }
  // 其它 agent：诚实列为未接入盲区
  sources.push({ agent: 'antigravity', ok: false, exists: false, read: 0, error: '未接入稳定会话读取器' })
  blindSpots.push('Antigravity 未接入会话读取（当前无法自动发现它的新会话）')

  const ownerId = settings?.channels?.sessionId || ''
  const kept = all.filter((s) => !isOwnerSession(s, ownerId))
  const main = kept.filter((s) => !isSubSession(s))
  main.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  return { sessions: main, sources, blindSpots, scanned: kept.length, subagentSkipped: kept.length - main.length }
}

function buildEvidence(s) {
  const u = Array.isArray(s.userTexts) && s.userTexts.length ? s.userTexts[s.userTexts.length - 1] : ''
  return { lastUser: clip(u, 120), lastAssistant: clip(s.lastAssistant || '', 160) }
}

// 关联任务：显式 sessionId/sessionIds/sessionKeys；或 ledger 工作项的会话绑定；或未完成任务的旧分组兼容绑定。
export function linkedTaskForSession(s, tasks = [], ledger = {}) {
  const explicit = (tasks || []).find((t) => t && !t.archived && !isTaskClosedByArchivedSession(t) && (t.sessionId === s.id || (Array.isArray(t.sessionIds) && t.sessionIds.includes(s.id)) || (Array.isArray(t.sessionKeys) && t.sessionKeys.includes(s.key))))
  if (explicit) return explicit
  const owner = ledger.sessionOwner && typeof ledger.sessionOwner === 'object' ? ledger.sessionOwner[s.key] : ''
  const item = (ledger.items || []).find((it) => it && ((Array.isArray(it.sessionKeys) && it.sessionKeys.includes(s.key)) || (owner && it.id === owner)))
  if (item) { const t = (tasks || []).find((t) => t && t.insightId === item.id && !t.archived && !isTaskClosedByArchivedSession(t)); if (t) return t }
  const gk = groupKeyOf(s)
  for (const it of ledger.items || []) {
    if (!it || (Array.isArray(it.sessionKeys) && it.sessionKeys.length)) continue
    if (!(Array.isArray(it.groups) && it.groups.includes(gk))) continue
    const t = (tasks || []).find((t) => t && t.insightId === it.id && !t.archived && !isTaskClosedByArchivedSession(t) && t.status !== 'done' && t.status !== 'paused')
    if (t) return t
  }
  // 兼容旧版补卡/自动卡没有 sessionId 的情况：任务标题与当前会话标题完全一致才认。
  const tk = (x) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase()
  const core = (x) => tk(x).replace(/[（(【\[].*?[）)】\]]/g, '').replace(/[\s，。；：、,.!?:：！？"'“”‘’「」『』《》—\-_/\\]+/g, '')
  const st = tk(s.title)
  if (st.length >= 4 && !st.includes('未命名')) {
    const sc = core(s.title)
    const byTitle = (tasks || []).find((t) => {
      if (!t || t.archived || isTaskClosedByArchivedSession(t) || t.status === 'done' || t.status === 'paused') return false
      const tc = core(t.title)
      if (!tc) return false
      if (tc === sc) return true
      const short = Math.min(tc.length, sc.length)
      return short >= 6 && (tc.includes(sc) || sc.includes(tc))
    })
    if (byTitle) return byTitle
  }
  return null
}

// 主发现函数（纯计算，不写库；nextState 由调用方在 ingest/投递后保存）。
export async function discoverSessionChanges({ store, settings, now = Date.now(), paths = {}, collect = null } = {}) {
  const date = localDateKey(now)
  const dayStart = startOfLocalDay(now)
  let state = {}
  try { state = store.loadState().sessionDiscovery && typeof store.loadState().sessionDiscovery === 'object' ? store.loadState().sessionDiscovery : {} } catch { state = {} }
  const baseline = state.sessions && typeof state.sessions === 'object' ? state.sessions : {}
  const prevDay = state.days && state.days[date] && state.days[date].items && typeof state.days[date].items === 'object' ? state.days[date].items : {}
  const noCardMap = state.noCard && typeof state.noCard === 'object' ? { ...state.noCard } : {}
  const collected = collect ? await collect({ settings, now, since: dayStart - 60000, paths }) : await collectDiscoverySources({ settings, now, since: dayStart - 60000, paths })
  const tasks = store.loadTasks()
  const ledger = store.loadLedger()
  const dayItems = { ...prevDay }
  const newBaseline = { ...baseline }
  const changes = []
  const candidates = []
  let fresh = 0
  for (const s of collected.sessions) {
    const prev = baseline[s.key] || null
    const out = outcomeOf(s)
    const updatedAt = Number(s.updatedAt) || 0
    const createdAt = Number(s.createdAt) || 0
    const todayActive = updatedAt >= dayStart || createdAt >= dayStart
    const flags = []
    let prevTitle = ''
    if (!prev) {
      // 首次建立基线：只有今天有真实活动的会话才算“新建/新发现”；历史旧会话只入基线，不当新变化。
      if (todayActive) {
        // created 今天才是真正的“新建”；更早创建但今天有新活动的，记为“今日新活动”，不谎报成新会话。
        if (createdAt >= dayStart) flags.push('new')
        else { flags.push('activity'); if (out === 'done') flags.push('completed') }
      }
    } else {
      const titleChanged = String(prev.title || '') !== String(s.title || '')
      if (titleChanged && s.title) { flags.push('renamed'); prevTitle = String(prev.title || '') }
      const du = Math.max(0, (Number(s.userCount) || 0) - (Number(prev.userCount) || 0))
      const da = Math.max(0, (Number(s.assistantCount) || 0) - (Number(prev.assistantCount) || 0))
      const detailed = s.agent === 'dsh' || Number(s.eventCount) > 0
      const outcomeSame = out === (prev.outcome || '')
      const newMessages = detailed ? (du > 0 || da > 0) : (updatedAt > (Number(prev.updatedAt) || 0) && !titleChanged && outcomeSame)
      if (newMessages) flags.push('newMessages')
      else if (!titleChanged && updatedAt > (Number(prev.updatedAt) || 0) && outcomeSame) flags.push('activity')
      if (out === 'done' && (prev.outcome || '') !== 'done') flags.push('completed')
    }
    // 基线更新（首次见到的旧历史也入基线，以后只看增量）
    newBaseline[s.key] = {
      title: s.title || '', cwd: s.cwd || '', updatedAt, createdAt, userCount: Number(s.userCount) || 0, assistantCount: Number(s.assistantCount) || 0,
      eventCount: Number(s.eventCount) || 0, outcome: out, turnEndKind: s.turnEndKind || '', agent: s.agent,
      firstSeenAt: prev?.firstSeenAt || now, lastSeenAt: now,
    }
    if (flags.length) fresh += 1
    const hadNew = prevDay[s.key] && Array.isArray(prevDay[s.key].flags) && prevDay[s.key].flags.includes('new')
    const hasNew = flags.includes('new') || hadNew
    // 如果今天早些时候已经记过，本轮无新变化也保留在今日索引（直到日期切换）
    if (!flags.length && !prevDay[s.key]) continue
    const old = prevDay[s.key] || {}
    const allFlags = [...new Set([...(Array.isArray(old.flags) ? old.flags : []), ...flags])]
    if (!allFlags.length) continue
    const linked = linkedTaskForSession(s, tasks, ledger)
    const evidence = buildEvidence(s)
    const item = {
      key: s.key, agent: s.agent, id: s.id, title: s.title || '(未命名会话)', cwd: s.cwd || '',
      createdAt, updatedAt, firstSeenAt: old.firstSeenAt || now, lastChangeAt: flags.length ? now : (old.lastChangeAt || now),
      flags: allFlags, prevTitle: old.prevTitle || prevTitle || '',
      userCount: Number(s.userCount) || 0, assistantCount: Number(s.assistantCount) || 0, eventCount: Number(s.eventCount) || 0,
      outcome: out, turnEndKind: s.turnEndKind || '', evidence,
      lastTurnEndAt: Number(s.lastTurnEndAt) || 0,
      noCard: old.noCard || noCardMap[s.id] || null,
      summary: clip([evidence.lastUser ? `用户说「${evidence.lastUser}」` : '', evidence.lastAssistant ? `助手回复「${evidence.lastAssistant}」` : ''].filter(Boolean).join('；'), 300),
      linkedTaskId: linked ? linked.id : '', linkedTaskTitle: linked ? linked.title : '', linkedTaskStatus: linked ? linked.status : '',
      notified: old.notified && typeof old.notified === 'object' ? { ...old.notified } : {},
    }
    dayItems[s.key] = item
    if (flags.length) changes.push({ key: s.key, flags, linkedTaskId: item.linkedTaskId, title: item.title })
    // 通知候选：新建 / 新完成 / 改名（仅限“当日第一次出现的变化组合”；新消息类只进今日清单，不每条打扰）
    let sig = ''
    if (flags.includes('new')) sig = 'new'
    else if (!prev && flags.includes('activity')) sig = 'active'
    else if (flags.includes('completed')) sig = 'completed'
    else if (flags.includes('renamed')) sig = 'renamed:' + (s.title || '')
    if (sig && !item.notified[sig]) {
      const majorKey = sig
      let title = ''
      if (sig === 'new') title = '新会话：' + clip(s.title || s.id, 80)
      else if (sig === 'active') title = `今日新活动${out === 'done' ? '（已完成）' : ''}：` + clip(s.title || s.id, 80)
      else if (sig === 'completed') title = '会话完成：' + clip(s.title || s.id, 80)
      else title = '会话改名：' + clip(prevTitle || old.prevTitle || '原会话', 40) + ' → ' + clip(s.title || s.id, 60)
      if (sig === 'new' && out === 'done') title = '新会话（已完成）：' + clip(s.title || s.id, 80)
      const evidenceText = [
        `${s.agent} · 工作区 ${s.cwd || '(未知)'}`,
        `创建 ${dateTime(createdAt)}，最后活动 ${dateTime(updatedAt)}`,
        `用户 ${item.userCount} 条 / 助手 ${item.assistantCount} 条 / 事件 ${item.eventCount} 个`,
        `状态：${statusLabelOf(item)}`,
        linked ? `已关联任务 ${linked.id}（${linked.status}）` : '未关联任务（请核实后立卡/并入已有任务，或在回复里写明不立卡原因）',
        evidence.lastUser ? `最近用户：${evidence.lastUser}` : '',
        evidence.lastAssistant ? `最近助手：${evidence.lastAssistant}` : '',
      ].filter(Boolean).join('；')
      candidates.push({
        id: SESSION_DISCOVERY_NOTIFY_PREFIX + sha(s.key + '|' + sig, 12), dedupeKey: SESSION_DISCOVERY_NOTIFY_PREFIX + sha(s.key + '|' + sig, 12),
        kind: 'task', title: title.slice(0, 120), summary: evidenceText.slice(0, 600), url: '', source: '会话发现', score: 3.7, createdAt: now, noJudge: true,
        meta: { sessionDiscovery: true, sessionKey: s.key, sessionId: s.id, agent: s.agent, cwd: s.cwd || '', sig, change: sig.startsWith('renamed') ? 'renamed' : sig },
      })
    }
  }
  // 今日索引：只保留今天；同时把关联任务刷新到最新状态（任务可能在之前轮次建好）
  for (const [k, it] of Object.entries(dayItems)) {
    const s = collected.sessions.find((x) => x.key === k) || { key: it.key, id: it.id, title: it.title, cwd: it.cwd, agent: it.agent }
    const linked = linkedTaskForSession(s, tasks, ledger)
    if (linked) { it.linkedTaskId = linked.id; it.linkedTaskTitle = linked.title; it.linkedTaskStatus = linked.status } else { it.linkedTaskId = ''; it.linkedTaskTitle = ''; it.linkedTaskStatus = '' }
  }
  // 清理太旧的基线（14 天未见）
  for (const k of Object.keys(newBaseline)) { if (now - (Number(newBaseline[k].lastSeenAt) || 0) > 14 * 86400000) delete newBaseline[k] }
  const nextState = { version: 1, updatedAt: now, sessions: newBaseline, days: { [date]: { items: dayItems } }, noCard: noCardMap }
  const list = Object.values(dayItems).sort((a, b) => (Number(b.lastChangeAt) || 0) - (Number(a.lastChangeAt) || 0))
  const count = (flag) => list.filter((it) => (it.flags || []).includes(flag)).length
  const unlinked = list.filter((it) => !it.linkedTaskId && !it.noCard).map((it) => ({ key: it.key, id: it.id, agent: it.agent, title: it.title, cwd: it.cwd, flags: it.flags }))
  const noCardItems = list.filter((it) => !it.linkedTaskId && it.noCard).map((it) => ({ key: it.key, id: it.id, title: it.title, reason: it.noCard.reason }))
  const report = {
    ok: true, date, generatedAt: now, sources: collected.sources, blindSpots: collected.blindSpots, scanned: collected.scanned, subagentSkipped: collected.subagentSkipped,
    freshChanges: fresh, today: list.length, newCount: count('new'), renamedCount: count('renamed'), updatedCount: count('newMessages') + count('activity'), completedCount: count('completed'),
    unlinked, noCardItems, blindCount: collected.blindSpots.length, changes: list, candidates, nextState,
  }
  return report
}

export function markDiscoveryNotified(state, date, key, sig, at = Date.now()) {
  try {
    const it = state?.days?.[date]?.items?.[key]
    if (!it) return false
    if (!it.notified || typeof it.notified !== 'object') it.notified = {}
    it.notified[sig] = at
    return true
  } catch { return false }
}

export function candidateSigOf(c) {
  const m = c?.meta || {}
  if (m.sig) return m.sig
  if (m.change === 'renamed') return 'renamed:' + (c?.title || '').split('→').pop().trim()
  return m.change || ''
}

export function discoverySummaryText(r) {
  if (!r || r.ok === false) return '会话发现失败（本轮无法确认有无新会话）'
  const src = r.sources.map((s) => s.agent === 'dsh' ? `DSH ${s.workspaces || 0} 个工作区/${s.read || 0} 会话` : `${s.agent} ${s.read || 0} 会话${s.ok ? '' : '（不可用）'}`).join('、')
  const un = r.unlinked.length ? `未关联任务 ${r.unlinked.length}（${r.unlinked.slice(0, 3).map((x) => clip(x.title, 24)).join('、')}${r.unlinked.length > 3 ? '…' : ''}）` : '未关联任务 0'
  const nc = r.noCardItems?.length ? `；已核实不立卡 ${r.noCardItems.length}` : ''
  return `会话发现：扫描 ${src}；今日变化 ${r.today} 个会话（新建 ${r.newCount}、改名 ${r.renamedCount}、新消息/活动 ${r.updatedCount}；其中新完成 ${r.completedCount}）；${un}${nc}；盲区：${r.blindSpots.length ? r.blindSpots.map((x) => clip(x, 60)).join('；') : '无'}`
}

const FLAG_LABEL = { new: '新建', renamed: '改名', newMessages: '新消息', activity: '新活动', completed: '新完成' }

// 固定输入给大总管的块：扫描范围/数量/变化/每个会话证据/未关联任务/盲区/强制要求。
export function buildSessionDiscoveryBlock(r, { maxItems = 20, compact = false } = {}) {
  if (!r || r.ok === false) return `【今日新会话 / 变更会话 · 扫描失败】${r?.error || '未知错误'}\n本轮无法确认有无新会话，必须在回复里如实说明“会话扫描失败/有盲区”，禁止说“没有新任务 / 都看过了 / 一切正常”。`
  const lines = []
  lines.push('【今日新会话 / 变更会话 · 必须逐项核实（数据来自插件只读扫描，不是模型猜测）】')
  const srcText = r.sources.map((s) => s.agent === 'dsh' ? `DSH ${s.workspaces || 0} 个工作区（读取 ${s.read || 0} 个会话${s.error ? '，' + s.error : ''}）` : `${s.agent} ${s.ok ? '读取 ' + (s.read || 0) + ' 个会话' : '不可用：' + (s.error || '缺失')}`).join('；')
  lines.push(`扫描日期：${r.date} ｜ 范围：${srcText} ｜ 盲区：${r.blindSpots.length ? r.blindSpots.join('；') : '无'}`)
  if (compact) {
    // 省 token 版：只展开未关联待处理项；已关联/已核实不立卡只计数，明细仍在审计/面板/state，能力不丢。
    lines.push(`今日变化：${r.today} 个会话（新建 ${r.newCount}、改名 ${r.renamedCount}、新消息/活动 ${r.updatedCount}；其中新完成 ${r.completedCount}）；未关联任务 ${r.unlinked.length}；已核实不立卡 ${(r.noCardItems || []).length}。`)
    const actionable = r.changes.filter((it) => !it.linkedTaskId && !it.noCard)
    if (actionable.length) {
      lines.push(`需处理（未关联任务 ${actionable.length}）：`)
      for (const it of actionable.slice(0, maxItems)) {
        const tags = (it.flags || []).map((f) => FLAG_LABEL[f] || f).join('+')
        lines.push(`- [${tags}] 《${clip(it.title, 52)}》｜${it.agent} · 工作区 ${it.cwd || '(未知)'} · ${dateTime(it.updatedAt)} · ${it.userCount} 用户/${it.assistantCount} 助手 · ${statusLabelOf(it)}｜⚠ 未关联任务`)
        if (it.summary) lines.push(`  摘要：${clip(it.summary, 100)}`)
      }
    } else lines.push('需处理：无（今日变化均已关联任务或已核实不立卡）。')
    const linked = r.changes.filter((it) => it.linkedTaskId).slice(0, 12)
    if (linked.length) lines.push(`已关联任务（进展同步会自动核对，不重复催）：${linked.map((it) => `《${clip(it.title, 28)}》→ ${it.linkedTaskId}（${it.linkedTaskStatus || ''}）`).join('；')}`)
    lines.push('本轮要求：只处理「需处理」项（立卡/并入已有任务并写 sessionId，或写明已核实不立卡原因并调用 dazongguan_task action=no_card）；已关联/已核实项不重复处理。回复保留「今日会话发现」概要（扫描范围/会话数/变化与盲区）；盲区照实说；不编造摘要。')
    return lines.join('\n')
  }
  lines.push(`今日变化：${r.today} 个会话（新建 ${r.newCount}、改名 ${r.renamedCount}、新消息/活动 ${r.updatedCount}；其中新完成 ${r.completedCount}）；未关联任务 ${r.unlinked.length} 个。`)
  if (!r.today) lines.push('今日索引为空（本轮没有发现新建/改名/新消息/新完成）。')
  for (const it of r.changes.slice(0, maxItems)) {
    const tags = (it.flags || []).map((f) => FLAG_LABEL[f] || f).join('+')
    const link = it.linkedTaskId ? `已关联任务 ${it.linkedTaskId}（${it.linkedTaskStatus || ''}）` : (it.noCard ? `已核实不立卡：${clip(it.noCard.reason, 90)}` : '⚠ 未关联任务（需立卡或写明不立卡原因）')
    lines.push(`- [${tags}] 《${clip(it.title, 52)}》｜${it.agent} · 工作区 ${it.cwd || '(未知)'} · ${dateTime(it.updatedAt)} · 用户 ${it.userCount} / 助手 ${it.assistantCount} / 事件 ${it.eventCount} · ${statusLabelOf(it)}｜${link}`)
    if (it.summary) lines.push(`  摘要：${clip(it.summary, 220)}`)
  }
  if (r.changes.length > maxItems) lines.push(`（其余 ${r.changes.length - maxItems} 个见「大总管 → 任务 / 了解你」与审计 session_discovery）`)
  if (r.unlinked.length) {
    lines.push(`未关联任务（${r.unlinked.length}）：`)
    for (const u of r.unlinked.slice(0, maxItems)) lines.push(`- ${clip(u.title, 50)}（${u.id}，${u.agent}）`)
  }
  if ((r.noCardItems || []).length) {
    lines.push(`已核实不立卡（${r.noCardItems.length} 个，原因已登记，不重复催）：${r.noCardItems.slice(0, maxItems).map((x) => `《${clip(x.title, 34)}》${clip(x.reason, 48)}`).join('；')}`)
  }
  lines.push('本轮必须遵守：')
  lines.push('1. 逐项处理上面的变化：已关联任务的读取/更新该任务进展；属于实质工作但未关联的，用 dazongguan_task add（带上 sessionId="上面的会话 id"；或 update 已有任务补 sessionId）立卡/关联；确属闲聊、测试、重复或不必立卡的，在回复里写明原因并用 dazongguan_task action=no_card sessionId="会话 id" reason="原因" 登记（登记后不再每小时重复催，原因进审计）。')
  lines.push('2. 回复里必须固定输出一段「今日会话发现」：扫描了哪些源与工作区、读了多少会话、今日变化几个（新建/改名/新消息/新完成）、每个变化会话的处置（已立卡 task id / 并入已有任务 task id / 不立卡原因）；未关联任务 >0 时不得漏项。')
  lines.push('3. 有盲区（读不到的源/工作区）必须原样说明；禁止在没有枚举证据的情况下说“没有新任务”“都看过了”“一切正常”。')
  lines.push('4. 只处理今日变化；旧会话、旧结果不要重复上报；不要编造会话内容，摘要拿不准就标「待核实」。')
  return lines.join('\n')
}
