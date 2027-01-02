// 了解你（v2）
// 调研老板在用各个 agent 干什么：① 工作台账（会话级 + 工作项级：状态 / 执行者 / 下一步 / 可归档）
// ② 用户习惯（agent / 子 agent 分工、身份安排、工作流程；随行为变化可更新）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { readDshLogText, parseDshSessionLog } from './dsh-session-log.js'
import { PLAIN_FIELD_GUIDE } from './plain.js'
import { normalizeSessionOwnership, findTaskForItem } from './session-ownership.js'
import { mergeSessionScopedItems, diffSessionScopedShadow, adoptShadowPreviewItems, applyShadowPreviewUpdates } from './session-merge.js'
import { isTaskClosedByArchivedSession } from './archived-sessions.js'
import { scanWorkbuddySessions, resolveHermesDbPath, resolveHermesSoulPath, readWorkbuddyArchivedIds, WORKBUDDY_AGENT, WORKBUDDY_CLI_AGENT } from './workbuddy.js'

export const AGENT_LABEL = { dsh: 'DSH', opencode: 'opencode', hermes: 'Hermes', [WORKBUDDY_AGENT]: 'WorkBuddy 桌面', [WORKBUDDY_CLI_AGENT]: 'WorkBuddy CLI' }
export const STATUS_LABEL = { continue: '需要继续推进', waiting: '等待中', done: '已完成' }
// 「新结果」只报会话真实活动在 24 小时内的；额度失败/积压导致的旧会话补摘要不再当新结果轰炸。
export const RESULT_FRESH_MS = 24 * 3600000
export function resultUpdatedAtOf(r, sessions) {
  return Number(r?.updatedAt || r?.at || sessions?.[r?.key]?.updatedAt || 0) || 0
}
export function isFreshActivity(updatedAt, now = Date.now()) {
  return (Number(updatedAt) || 0) >= now - RESULT_FRESH_MS
}
export function filterStaleNewResults(results, sessions, now = Date.now()) {
  const fresh = [], stale = []
  for (const r of Array.isArray(results) ? results : []) {
    if (!r) continue
    const u = resultUpdatedAtOf(r, sessions)
    if (u > 0 && !isFreshActivity(u, now)) stale.push(r)
    else fresh.push(r)
  }
  return { fresh, stale }
}
export const HABIT_KIND_LABEL = { 'agent-role': 'Agent 分工', 'subagent-role': '子 Agent 分工', workflow: '工作流程', identity: '身份安排' }

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}
const when = (ms) => {
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return '' }
}
const sha = (s, n = 10) => createHash('sha1').update(String(s)).digest('hex').slice(0, n)

export function rangeDays(range) {
  if (range === 'all') return 365
  if (range === '14d') return 14
  if (range === '30d') return 30
  return 7
}

// 分析范围在后台任务运行中被改过：不覆盖旧队列，先标记，下一轮按新范围重建新 job
export function insightJobRestartNeeded(job, wantDays) {
  if (!job) return false
  if (job.restartDays !== undefined) return true
  return job.days !== undefined && Number(job.days) !== Number(wantDays)
}

export function freshInsightJobFor(need, days, now = Date.now()) {
  return { status: 'running', phase: 'summarize', total: (need || []).length, done: 0, startedAt: now, updatedAt: now, queue: (need || []).map((s) => s.key), days }
}

function makeSession({ agent, id, title, cwd, createdAt, updatedAt, userTexts, lastAssistant, stateHint, role, parentId, isSub, eventCount, assistantCount, outcome, turnEndKind, lastTurnEndAt, lastUserAt, lastAssistantAt, lastUserText, lastAssistantText }) {
  const arr = Array.isArray(userTexts) ? userTexts.filter(Boolean) : []
  const pick = arr.length <= 2 ? arr : [arr[0], arr[arr.length - 1]]
  return {
    key: `${agent}:${id}`,
    agent, id,
    title: clip(title || '(未命名会话)', 120),
    cwd: cwd || '',
    role: role || '',
    parentId: parentId || '',
    isSub: !!isSub,
    createdAt: Number(createdAt) || 0,
    updatedAt: Number(updatedAt) || 0,
    userCount: arr.length,
    assistantCount: Number(assistantCount) || 0,
    eventCount: Number(eventCount) || 0,
    outcome: outcome || '',
    turnEndKind: turnEndKind || '',
    lastTurnEndAt: Number(lastTurnEndAt) || 0,
    userTexts: pick.map((t) => clip(t, 260)),
    lastAssistant: clip(lastAssistant, 300),
    stateHint: stateHint || '',
    lastUserAt: Number(lastUserAt) || 0,
    lastAssistantAt: Number(lastAssistantAt) || 0,
    lastUserText: clip(lastUserText || (arr.length ? arr[arr.length - 1] : ''), 300),
    lastAssistantText: clip(lastAssistantText || lastAssistant || '', 300),
  }
}

// DSH 归档状态不是写进会话文件，而是 workspace registry 的 archivedSessionIds；了解你只读未归档会话。
export function readDshArchivedIds({ workspaceFile } = {}) {
  const p = workspaceFile || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'storages', 'workspace.json')
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    const ids = j?.global?.archivedSessionIds
    return new Set(Array.isArray(ids) ? ids.map(String) : [])
  } catch { return new Set() }
}

// 所有来源当前已归档的会话 key（agent:id）；用于不读取且从旧缓存/索引里清掉归档会话。
export async function readArchivedSessionKeys({ dshWorkspaceFile, opencodeDb, hermesDb, workbuddyDb } = {}) {
  const keys = new Set()
  for (const id of readDshArchivedIds({ workspaceFile: dshWorkspaceFile })) keys.add('dsh:' + id)
  const readCols = async (dbFile, table, where, agent) => {
    if (!dbFile || !fs.existsSync(dbFile)) return
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const cols = db.prepare('pragma table_info(' + table + ')').all().map((x) => x.name)
      if (!cols.includes('id')) return
      for (const r of db.prepare('select id from ' + table + ' where ' + where).all()) keys.add(agent + ':' + r.id)
    } catch { /* old schema/no archive column: treat as none */ } finally { db.close() }
  }
  try { await readCols(opencodeDb || process.env.DZG_OPENCODE_DB || path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db'), 'session_v2', 'time_archived is not null', 'opencode') } catch { /* ignore */ }
  try { await readCols(resolveHermesDbPath({ dbPath: hermesDb }), 'sessions', 'coalesce(archived,0) = 1 or coalesce(auto_archived,0) = 1', 'hermes') } catch { /* ignore */ }
  try {
    const ids = await readWorkbuddyArchivedIds(workbuddyDb ? { dbPath: workbuddyDb } : {})
    for (const id of ids) keys.add(WORKBUDDY_AGENT + ':' + id)
  } catch { /* ignore */ }
  return keys
}

// ── DSH：~/.dsh/sessions/<ws>/<session>/session.v4.jsonl.zstd ────────────────
export function readDshSessions({ days = 7, now = Date.now(), root, since = 0, workspaceFile, archivedIds, stats } = {}) {
  const base = root || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  const archived = archivedIds instanceof Set ? archivedIds : readDshArchivedIds({ workspaceFile })
  const out = []
  const st = stats && typeof stats === 'object' ? stats : null
  if (st) Object.assign(st, { root: base, rootExists: false, workspaces: 0, sessionDirs: 0, archivedSkipped: 0, noLog: 0, parseErrors: 0, emptySkipped: 0, read: 0, rootError: '', workspaceErrors: [] })
  let workspaces = []
  try { workspaces = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch (e) { if (st) st.rootError = String(e?.message || e).slice(0, 140); return out }
  if (st) { st.rootExists = true; st.workspaces = workspaces.length }
  const cut = Math.max(now - days * 86400000, Number(since) || 0)
  for (const ws of workspaces) {
    let sessions = []
    try { sessions = fs.readdirSync(path.join(base, ws.name), { withFileTypes: true }).filter((d) => d.isDirectory()) } catch (e) { if (st) st.workspaceErrors.push({ workspace: ws.name, error: String(e?.message || e).slice(0, 100) }); continue }
    for (const sd of sessions) {
      if (st) st.sessionDirs += 1
      if (archived.has(sd.name)) { if (st) st.archivedSkipped += 1; continue } // 已归档：连文件都不解压读取
      const dir = path.join(base, ws.name, sd.name)
      let entries = []
      try { entries = fs.readdirSync(dir) } catch { continue }
      const fn = entries.find((n) => n.endsWith('.jsonl.zstd')) || entries.find((n) => n.endsWith('.jsonl'))
      if (!fn) { if (st) st.noLog += 1; continue }
      const file = path.join(dir, fn)
      let fileStat
      try { fileStat = fs.statSync(file) } catch { continue }
      if (fileStat.mtimeMs < cut) continue
      let parsed
      try { parsed = parseDshSessionLog(readDshLogText(file)) } catch { if (st) st.parseErrors += 1; continue }
      const id = parsed.meta.id || sd.name
      const title = parsed.meta.title
      const cwd = parsed.meta.cwd
      const createdAt = parsed.meta.createdAt || fileStat.mtimeMs
      const preset = parsed.meta.preset
      const depth = parsed.meta.depth
      const userTexts = parsed.messages.filter((m) => m.role === 'user').map((m) => m.text)
      const lastAssistant = [...parsed.messages].reverse().find((m) => m.role === 'assistant')?.text || ''
      if (!userTexts.length) { if (st) st.emptySkipped += 1; continue }
      if (archived.has(String(id))) continue
      // 真实活动时间：日志事件时间优先；只有完全没写时间的旧格式才回退 mtime。
      const updatedAt = Number(parsed.meta.lastEventAt) || fileStat.mtimeMs
      out.push(makeSession({
        agent: 'dsh', id, title: title || '(未命名会话)', cwd, createdAt, updatedAt, userTexts, lastAssistant,
        stateHint: parsed.meta.outcome === 'done' ? 'done' : parsed.meta.outcome === 'failed' ? 'failed' : '',
        role: preset || 'dsh', isSub: depth > 0,
        eventCount: parsed.meta.eventCount, assistantCount: parsed.meta.assistantCount, outcome: parsed.meta.outcome,
        turnEndKind: parsed.meta.lastTurnEndKind, lastTurnEndAt: parsed.meta.lastTurnEndAt,
        lastUserAt: parsed.meta.lastUserAt, lastAssistantAt: parsed.meta.lastAssistantAt, lastUserText: parsed.meta.lastUserText, lastAssistantText: parsed.meta.lastAssistantText,
      }))
      if (st) st.read += 1
    }
  }
  return out
}

// ── opencode：~/.local/share/opencode/opencode.db ────────────────────────────
export async function readOpencodeSessions({ days = 7, now = Date.now(), dbPath, since = 0 } = {}) {
  const p = dbPath || process.env.DZG_OPENCODE_DB || path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db')
  if (!fs.existsSync(p)) return []
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(p, { readOnly: true })
  try {
    const cut = Math.max(now - days * 86400000, Number(since) || 0)
    const rows = db.prepare('select id, title, directory, time_created, time_updated, idle_outcome, parent_id, agent from session_v2 where time_updated > ? and time_archived is null order by time_updated desc limit 400').all(cut)
    const out = []
    for (const r of rows) {
      let msgs = []
      try { msgs = db.prepare("select data, time_created from session_message where session_id = ? and type = 'user' order by time_created asc").all(r.id) } catch { continue }
      const userTexts = []
      let lastUserAt = 0
      for (const m of msgs) {
        try { const d = JSON.parse(m.data); if (d?.text) userTexts.push(String(d.text)) } catch { /* skip */ }
        const t = Number(m.time_created) || 0
        if (t > lastUserAt) lastUserAt = t
      }
      if (!userTexts.length) continue
      let lastAssistant = ''
      let lastAssistantAt = 0
      try {
        const parts = db.prepare("select data, time_created from session_part where session_id = ? and type = 'text' order by time_created desc limit 1").all(r.id)
        if (parts.length) { const d = JSON.parse(parts[0].data); lastAssistant = String(d?.text || ''); lastAssistantAt = Number(parts[0].time_created) || 0 }
      } catch { /* ignore */ }
      const hint = r.idle_outcome === 'succeeded' ? 'done' : r.idle_outcome === 'failed' ? 'failed' : ''
      out.push(makeSession({ agent: 'opencode', id: r.id, title: r.title || '(未命名会话)', cwd: r.directory || '', createdAt: Number(r.time_created) || 0, updatedAt: Number(r.time_updated) || 0, userTexts, lastAssistant, stateHint: hint, role: r.agent || '', parentId: r.parent_id || '', isSub: !!r.parent_id, lastUserAt, lastAssistantAt }))
    }
    return out
  } finally { try { db.close() } catch { /* ignore */ } }
}

// ── Hermes：迁移后 D:/hermes/state.db 优先，兼容旧 %LOCALAPPDATA%/hermes/state.db / DZG_HERMES_DB ──
export async function readHermesSessions({ days = 7, now = Date.now(), dbPath, since = 0 } = {}) {
  const p = resolveHermesDbPath({ dbPath })
  if (!fs.existsSync(p)) return []
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(p, { readOnly: true })
  try {
    const cut = Math.max(now - days * 86400000, Number(since) || 0) / 1000
    const rows = db.prepare('select id, title, display_name, cwd, started_at, ended_at, end_reason, last_activity_at, profile_name from sessions where coalesce(last_activity_at, started_at) > ? and coalesce(archived,0) = 0 and coalesce(auto_archived,0) = 0 order by coalesce(last_activity_at, started_at) desc limit 200').all(cut)
    const out = []
    for (const r of rows) {
      let msgs = []
      try { msgs = db.prepare("select content, timestamp from messages where session_id = ? and role = 'user' order by timestamp asc").all(r.id) } catch { continue }
      const userTexts = msgs.map((m) => String(m.content || '')).filter(Boolean)
      if (!userTexts.length) continue
      const toMs = (v) => { const n = Number(v) || 0; return n > 1e12 ? Math.round(n) : Math.round(n * 1000) }
      let lastUserAt = 0
      for (const m of msgs) { const t = toMs(m.timestamp); if (t > lastUserAt) lastUserAt = t }
      let lastAssistant = ''
      let lastAssistantAt = 0
      try {
        const a = db.prepare("select content, timestamp from messages where session_id = ? and role = 'assistant' order by timestamp desc limit 1").all(r.id)
        lastAssistant = String(a[0]?.content || '')
        lastAssistantAt = a.length ? toMs(a[0].timestamp) : 0
      } catch { /* ignore */ }
      const hint = r.ended_at != null ? (r.end_reason === 'cli_close' ? 'done' : '') : ''
      const lastAt = Number(r.last_activity_at ?? r.started_at) || 0
      out.push(makeSession({ agent: 'hermes', id: r.id, title: r.title || r.display_name || '(未命名会话)', cwd: r.cwd || '', createdAt: Math.round((Number(r.started_at) || 0) * 1000), updatedAt: Math.round(lastAt * 1000), userTexts, lastAssistant, stateHint: hint, role: r.profile_name || '', lastUserAt, lastAssistantAt }))
    }
    return out
  } finally { try { db.close() } catch { /* ignore */ } }
}

// 大总管自己的通知会话（owner session 及其历史）不算老板的工作内容
export function isOwnerSession(s, ownerSessionId = '') {
  if (!s) return false
  if (ownerSessionId && s.id === ownerSessionId) return true
  if (s.agent === 'dsh' && String(s.title || '').trim() === '大总管') return true
  return false
}

export async function collectInsightSessions(settings, now = Date.now(), sinceMs = 0) {
  const days = rangeDays(settings?.analysisRange || '7d')
  const since = Math.max(now - days * 86400000, Number(sinceMs) || 0)
  const errors = {}
  const sessions = []
  try { sessions.push(...readDshSessions({ days, now, since })) } catch (e) { errors.dsh = String(e?.message || e).slice(0, 120) }
  try { sessions.push(...await readOpencodeSessions({ days, now, since })) } catch (e) { errors.opencode = String(e?.message || e).slice(0, 120) }
  try { sessions.push(...await readHermesSessions({ days, now, since })) } catch (e) { errors.hermes = String(e?.message || e).slice(0, 120) }
  try {
    const wb = await readWorkbuddySessions({ days, now, since })
    if (wb.stats.error) errors[WORKBUDDY_AGENT] = String(wb.stats.error).slice(0, 120)
    sessions.push(...wb.sessions)
  } catch (e) { errors[WORKBUDDY_AGENT] = String(e?.message || e).slice(0, 120) }
  const ownerId = settings?.channels?.sessionId || ''
  const kept = sessions.filter((s) => !isOwnerSession(s, ownerId))
  kept.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return { sessions: kept, errors, days }
}

// WorkBuddy 桌面会话标准化（发现与了解你共用）；只读，失败由调用方按 stats.error 记盲区。
export async function readWorkbuddySessions({ days = 7, now = Date.now(), since = 0, dbPath, projectsRoot } = {}) {
  const wb = await scanWorkbuddySessions({ days, now, since, dbPath, projectsRoot })
  const sessions = wb.sessions.map((r) => makeSession({
    agent: WORKBUDDY_AGENT, id: r.id, title: r.title, cwd: r.cwd, createdAt: r.createdAt, updatedAt: r.updatedAt,
    userTexts: r.userTexts, lastAssistant: r.lastAssistant, stateHint: r.stateHint, role: WORKBUDDY_AGENT,
    eventCount: r.eventCount, assistantCount: r.assistantCount, outcome: r.outcome,
    lastUserAt: r.lastUserAt, lastAssistantAt: r.lastAssistantAt, lastUserText: r.lastUserText, lastAssistantText: r.lastAssistantText,
  }))
  return { sessions, stats: wb.stats }
}

export function sessionFingerprint(s) {
  return createHash('sha1').update([s.agent, s.id, s.updatedAt, s.userCount, s.assistantCount || 0, s.eventCount || 0, s.outcome || '', s.turnEndKind || '', s.stateHint || '', (s.lastAssistant || '').length, s.title].join('|')).digest('hex').slice(0, 12)
}

// 读会话 + 找出还没摘要过（或已变化）的会话
export async function prepareInsight(store, settings, now = Date.now()) {
  const ledger = store.loadLedger()
  const archivedKeys = await readArchivedSessionKeys().catch(() => new Set())
  const cache = Object.fromEntries(Object.entries(ledger.sessions || {}).filter(([k]) => !archivedKeys.has(k)))
  const wantDays = rangeDays(settings?.analysisRange || '7d')
  // 增量扫描：只读「上次检查(lastScanAt)之后」有更新的会话；首次 / 范围变了 / 没有索引 才全量
  const fullScan = !ledger.lastScanAt || !ledger.sessionMeta || Number(ledger.days) !== Number(wantDays)
  const since = fullScan ? 0 : Math.max(0, Number(ledger.lastScanAt) - 3000)
  const { sessions, errors, days } = await collectInsightSessions(settings, now, since)
  const need = sessions.filter((s) => { const c = cache[s.key]; return !c || c.fp !== sessionFingerprint(s) })
  return { ledger, cache, sessions, errors, days, need }
}

export function groupKeyOf(s) {
  const cwd = String(s.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return `${s.agent}::${cwd || '(no-cwd)'}`
}

export function groupSessions(sessions) {
  const map = new Map()
  for (const s of sessions) {
    const k = groupKeyOf(s)
    let g = map.get(k)
    if (!g) { g = { key: k, agent: s.agent, cwd: s.cwd || '', sessions: [] }; map.set(k, g) }
    g.sessions.push(s)
  }
  for (const g of map.values()) g.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return [...map.values()]
}

// 配平字符串里的花括号，避免 JSON 值里出现 {} 或嵌套对象时被简单正则切碎。
export function extractJsonObjectStrings(text) {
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
    if (ch === '{') { if (depth === 0) start = i; depth += 1 }
    else if (ch === '}' && depth > 0) {
      depth -= 1
      if (depth === 0 && start >= 0) { out.push(s.slice(start, i + 1)); start = -1 }
    }
  }
  return out
}

export function parseJsonObjects(text) {
  if (!text) return []
  const t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  try {
    const v = JSON.parse(t)
    if (Array.isArray(v)) return v.filter((x) => x && typeof x === 'object')
    if (v && typeof v === 'object') return [v]
  } catch { /* fall through */ }
  const out = []
  for (const frag of extractJsonObjectStrings(t)) {
    try {
      const o = JSON.parse(frag)
      if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o)
    } catch { /* skip fragment */ }
  }
  return out
}

export function extractJsonArray(text) {
  if (!text) return null
  let t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const a = t.indexOf('['), b = t.lastIndexOf(']')
  if (a < 0 || b <= a) return null
  try { const v = JSON.parse(t.slice(a, b + 1)); return Array.isArray(v) ? v : null } catch { return null }
}

function findBatchSession(batch, key) {
  let k = String(key || '').trim().replace(/^[`"'\s]+|[`"'\s]+$/g, '').replace(/^【|】$/g, '').trim()
  if (!k) return null
  let found = batch.find((s) => s.key === k || s.id === k || s.key.endsWith(':' + k) || s.id === k.replace(/^[^:]+:/, '')) || null
  if (found) return found
  const compact = (x) => String(x || '').replace(/[\s`"'【】]/g, '')
  const kk = compact(k)
  return batch.find((s) => {
    const sk = compact(s.key), sid = compact(s.id)
    return kk === sk || kk === sid || sk.endsWith(':' + kk) || sid.endsWith('/' + kk) || sk.endsWith('/' + kk) || sid.endsWith(':' + kk)
  }) || null
}

// ── 身份信息：用户怎么安排 agent / 子 agent 的身份 ─────────────────────────
export function collectIdentities(sessions) {
  const ocAgents = {}
  const dirs = new Set()
  for (const s of sessions) if (s.agent === 'opencode' && s.cwd) dirs.add(s.cwd)
  for (const dir of dirs) {
    const d = path.join(dir, '.opencode', 'agents')
    let files = []
    try { files = fs.readdirSync(d).filter((f) => f.endsWith('.md')) } catch { continue }
    for (const f of files) {
      const name = f.slice(0, -3)
      if (ocAgents[name]) continue
      try {
        const text = fs.readFileSync(path.join(d, f), 'utf8')
        const fm = text.match(/^---\s*\n([\s\S]*?)\n---/)
        let desc = ''
        if (fm) { const m = fm[1].match(/^description:\s*(.+)$/m); if (m) desc = m[1].trim() }
        if (!desc) { const m = text.replace(/^---[\s\S]*?---/, '').match(/^\s*([^\n#].+)$/m); if (m) desc = m[1].trim() }
        ocAgents[name] = clip(desc, 160)
      } catch { /* ignore */ }
    }
  }
  const dshPresets = [...new Set(sessions.filter((s) => s.agent === 'dsh').map((s) => s.role).filter(Boolean))]
  const hermesProfiles = [...new Set(sessions.filter((s) => s.agent === 'hermes').map((s) => s.role).filter(Boolean))]
  let hermesSoul = ''
  try {
    const p = resolveHermesSoulPath()
    if (fs.existsSync(p)) hermesSoul = clip(fs.readFileSync(p, 'utf8'), 400)
  } catch { /* ignore */ }
  return { opencodeAgents: ocAgents, dshPresets, hermesProfiles, hermesSoul }
}

// ── 会话摘要（LLM） ─────────────────────────────────────────────────────────
// 进展摘要的“语义指纹”：只看真正会改变摘要结果的会话内容，忽略工具调用/事件计数等噪声。
export function summarySemanticFingerprint(s) {
  return createHash('sha1').update(JSON.stringify({
    agent: s?.agent || '', id: s?.id || '', title: s?.title || '', role: s?.role || '',
    userCount: Number(s?.userCount) || 0, users: Array.isArray(s?.userTexts) ? s.userTexts : [],
    lastAssistant: s?.lastAssistant || '', stateHint: s?.stateHint || '', outcome: s?.outcome || '', turnEndKind: s?.turnEndKind || '',
  })).digest('hex').slice(0, 20)
}

// 用户侧信号：只随用户消息数量/内容变化；用于判断运行中的助手输出/工具调用变化是否值得立刻重摘要。
export function sessionUserSignal(s) {
  return createHash('sha1').update(JSON.stringify({
    n: Number(s?.userCount) || 0,
    u: Array.isArray(s?.userTexts) ? s.userTexts : [],
  })).digest('hex').slice(0, 16)
}

function summaryPrompt(batch) {
  const body = batch.map((s) => [
    `【${s.key}】agent=${s.agent}${s.role ? ` 身份=${s.role}${s.isSub ? '（子 agent）' : ''}` : ''} 标题=${clip(s.title, 90)} 目录=${clip(s.cwd, 120)} 最近=${when(s.updatedAt)} 用户消息数=${s.userCount}`,
    s.userTexts?.length ? `用户说：${s.userTexts.join(' ／ ')}` : '',
    s.lastAssistant ? `助手最后说：${s.lastAssistant}` : '',
    s.stateHint ? `系统状态：${s.stateHint}` : '',
  ].filter(Boolean).join('\n')).join('\n\n')
  return [
    '你是「大总管」负责「了解你」的分析助手。下面是一批 AI agent 会话的压缩摘要（来自 DSH / opencode / Hermes / WorkBuddy 桌面，可能包含子 agent 会话）。',
    '请逐个判断这个会话实际在做什么工作（看内容，不要只看标题；用户可能是分段/续接的）。',
    '',
    body,
    '',
    '请输出 JSON Lines：每行一个 JSON 对象，对应一个会话（不要数组、不要 markdown 代码块）：',
    '{"key":"<原样 key>","doing":"这个会话在做什么工作（用大白话说清具体在忙什么，别堆日志/代码名）","result":"做成了什么、对老板有什么用（大白话一句，没有就空字符串）","state":"continue|waiting|done","nextStep":"下一步建议（大白话一句，可空字符串）"}',
    'state 规则：continue=还需要继续推进/未完成；waiting=在等用户确认、等外部条件或已被阻塞（例如「等用户确认是否安装…」「等对方回复」）；done=这个任务已经完成。',
    '',
    PLAIN_FIELD_GUIDE,
    '只输出 JSON Lines。',
  ].join('\n')
}

function updateSummaryPrompt(batch, cache) {
  const body = batch.map((s) => {
    const prev = cache?.[s.key] || {}
    const latestUser = Array.isArray(s.userTexts) && s.userTexts.length ? s.userTexts[s.userTexts.length - 1] : ''
    return [
      `【${s.key}】agent=${s.agent} 标题=${clip(s.title, 90)} 用户消息数=${s.userCount} 最近=${when(s.updatedAt)}`,
      `上次摘要：进行中=${clip(prev.doing || '', 140)}；结果=${clip(prev.result || '', 140)}；状态=${prev.state || ''}；下一步=${clip(prev.nextStep || '', 140)}`,
      latestUser ? `最新用户说：${clip(latestUser, 260)}` : '',
      s.lastAssistant ? `助手最后说：${clip(s.lastAssistant, 300)}` : '',
      s.stateHint ? `系统状态：${s.stateHint}` : '',
    ].filter(Boolean).join('\n')
  }).join('\n\n')
  return [
    '你是「大总管」负责「了解你」的增量更新助手。下面是同一批会话自上次摘要以来的最新变化（不是全量历史）。',
    '请沿用上次摘要中仍然成立的信息，只更新发生变化的部分；没有变化就原样沿用旧摘要。',
    '',
    body,
    '',
    '只输出 JSON Lines（每行一个 JSON 对象，key 原样；不要数组、不要 markdown 代码块）：',
    '{"key":"<原样 key>","doing":"这个会话在做什么工作（大白话，≤200字）","result":"做成了什么/对用户有什么用（大白话，没有就空字符串）","state":"continue|waiting|done","nextStep":"下一步建议（大白话，可空）"}',
    '注意：即使只有一个会话，也**必须**带 key 字段（原样复制每个会话行开头【】里的完整字符串，例如 agent:id；不要省略 key，不要输出数组）。',
    'state 规则：continue=未完成/需继续；waiting=等用户确认或外部条件；done=已完成。',
    '只输出 JSON Lines。',
  ].join('\n')
}

export async function summarizeSessions({ llm, sessions, cache, batchSize = 8, audit, retries = 2, now = Date.now() }) {
  let done = 0
  for (let i = 0; i < sessions.length; i += batchSize) {
    const slice = sessions.slice(i, i + batchSize)
    const noise = []
    const pending = []
    for (const s of slice) {
      const c = cache?.[s.key]
      const sem = summarySemanticFingerprint(s)
      if (c && c.doing !== undefined && c.semFp === sem) {
        // 只有工具调用/事件计数等摘要无关字段变化：复用旧摘要并更新技术指纹，省一次 LLM。
        cache[s.key] = { ...c, fp: sessionFingerprint(s) }
        noise.push(s.key)
        done += 1
      } else pending.push({ s, sem })
    }
    if (noise.length) audit?.({ type: 'insight_summary_noise_skipped', count: noise.length })
    if (!pending.length) continue
    const batch = pending.map((x) => x.s)
    const updates = batch.filter((s) => cache?.[s.key] && cache[s.key].doing !== undefined)
    const fresh = batch.filter((s) => !updates.includes(s))
    const runPart = async (list, promptOf) => {
      if (!list.length) return []
      let arr = []
      for (let attempt = 0; attempt <= retries; attempt++) {
        let text = ''
        try {
          const r = await llm.complete(promptOf(list), { system: '你是严谨的中文分析助手，只输出 JSON。', maxTokens: 3000 })
          text = r.text || ''
        } catch (e) {
          audit?.({ type: 'insight_summary_error', error: String(e?.message || e).slice(0, 160), attempt })
        }
        arr = parseJsonObjects(text)
        if (arr.length) break
        audit?.({ type: 'insight_summary_parse_error', preview: String(text).slice(0, 120), len: String(text).length, attempt })
        if (attempt < retries) await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
      }
      return arr
    }
    const freshArr = await runPart(fresh, summaryPrompt)
    const updateArr = await runPart(updates, (list) => updateSummaryPrompt(list, cache))
    const applyPart = (part, arr) => {
      if (!part.length) return
      const used = new Set()
      const apply = (it, sess) => {
        if (!it || typeof it !== 'object' || !sess || used.has(sess.key)) return false
        const prev = cache[sess.key] || {}
        cache[sess.key] = {
          fp: sessionFingerprint(sess),
          semFp: summarySemanticFingerprint(sess),
          doing: clip(it.doing, 200) || prev.doing || '',
          result: clip(it.result, 200) || prev.result || '',
          state: ['continue', 'waiting', 'done'].includes(it.state) ? it.state : (prev.state || 'continue'),
          nextStep: clip(it.nextStep, 200) || prev.nextStep || '',
          updatedAt: sess.updatedAt,
          userSig: sessionUserSignal(sess),
          summarizedAt: now,
          lastUserAt: Number(sess.lastUserAt) || 0,
          lastAssistantAt: Number(sess.lastAssistantAt) || 0,
          lastUserText: clip(sess.lastUserText || '', 300),
          lastAssistantText: clip(sess.lastAssistantText || '', 300),
        }
        used.add(sess.key); done += 1
        return true
      }
      let matched = 0
      for (const it of arr || []) {
        let sess = it && it.key ? findBatchSession(part, it.key) : null
        if (!sess && it && part.length === 1 && !it.key) sess = part[0]
        if (apply(it, sess)) matched += 1
      }
      if (matched === 0 && Array.isArray(arr) && arr.length) {
        // 模型漏了 key 但按会话逐个输出且数量一致：按输入顺序兜底，不因一个字段漏写丢整轮摘要。
        if (arr.length === part.length && arr.every((it) => it && typeof it === 'object' && !it.key)) {
          arr.forEach((it, i) => apply(it, part[i]))
          audit?.({ type: 'insight_summary_positional_fallback', count: part.length })
        } else {
          audit?.({ type: 'insight_summary_key_mismatch', expected: part.map((s) => s.key).slice(0, 6), returned: arr.map((it) => it && it.key).slice(0, 6), count: arr.length, preview: JSON.stringify(arr[0] || {}).slice(0, 160) })
        }
      }
    }
    applyPart(fresh, freshArr)
    applyPart(updates, updateArr)
  }
  return done
}

export function buildGroupDigest(groups, cache) {
  return groups.map((g) => {
    const sums = g.sessions.map((s) => cache[s.key]).filter(Boolean)
    const titles = [...new Set(g.sessions.map((s) => s.title).filter(Boolean))].slice(0, 5)
    const doings = [...new Set(sums.map((x) => x.doing).filter(Boolean))].slice(0, 5)
    const roles = [...new Set(g.sessions.map((s) => s.role).filter(Boolean))].slice(0, 5)
    const st = {}
    for (const x of sums) st[x.state] = (st[x.state] || 0) + 1
    const nexts = [...new Set(sums.map((x) => x.nextStep).filter(Boolean))].slice(0, 3)
    const recent = g.sessions[0]?.updatedAt || 0
    // 无损：group key 本身就是「agent::目录」，不再重复输出 agent=/目录= 字段
    return `[${g.key}] 角色=${roles.join(',') || '-'} 会话数=${g.sessions.length} 最近=${when(recent)} 状态=${JSON.stringify(st)} 标题=${titles.join(' / ')} 摘要=${doings.join(' / ')} 下一步=${nexts.join(' / ')}`
  }).join('\n')
}

function mergePrompt(digest, prevItems = []) {
  const prev = (prevItems || []).slice(0, 40).map((x) => `- ${x.id} ${x.title || ''}${x.summary ? ' — ' + String(x.summary).slice(0, 70) : ''}`).join('\n')
  return [
    '你是「大总管」负责「了解你」的分析助手。下面是按「agent + 工作目录」分组的会话摘要。',
    '请把这些分组归并成「工作项」——同一件事可能跨多个组（同一个项目在 DSH / opencode / Hermes / WorkBuddy 桌面都有会话，或不同目录其实是一件事）。',
    '',
    digest,
    '',
    '【已有工作项】（如果这次输出的某个工作项跟下面是同一件事，请在输出里带上它的 "id"——复用旧 id，标题尽量沿用原文、不要加书名号《》）',
    prev || '（无）',
    '',
    '请输出 JSON Lines：每行一个 JSON 对象，对应一个工作项（不要数组、不要 markdown 代码块）：',
    '{"id":"<复用旧工作项 id；新工作项留空>","title":"工作项名称（中文简短、说清在做什么、不带书名号《》）","summary":"这件事是什么、做到哪一步了、对老板有什么影响（1-2 句大白话）","status":"continue|waiting|done","suggestion":"给老板的下一步建议（一句话大白话，可为空字符串）","groups":["<group key>", ...]}',
    '规则：groups 只能原样使用上面方括号里的 group key，每个 group 只能出现在一个工作项里；status：continue=还需要继续推进，waiting=等待中（等用户确认/等外部条件/被阻塞），done=已完成；不要编造没出现的工作。',
    '',
    PLAIN_FIELD_GUIDE,
    '只输出 JSON Lines。',
  ].join('\n')
}

function makeItem(it, gkeys, groups, cache, idOverride) {
  const gs = groups.filter((g) => gkeys.includes(g.key))
  const sess = gs.flatMap((g) => g.sessions)
  const sums = sess.map((s) => cache[s.key]).filter(Boolean)
  let status = ['continue', 'waiting', 'done'].includes(it.status) ? it.status : ''
  if (!status) {
    const states = sums.map((x) => x.state)
    status = states.includes('continue') ? 'continue' : (states.includes('waiting') ? 'waiting' : (states.length ? 'done' : 'continue'))
  }
  let title = clip(it.title, 80) || '未命名工作'
  while (title.length > 2 && title.startsWith('《') && title.endsWith('》')) title = title.slice(1, -1).trim() || title
  return {
    id: idOverride || 'wi:' + sha(title, 10),
    title,
    summary: clip(it.summary, 400),
    status,
    archiveReady: status === 'done',
    suggestion: clip(it.suggestion, 200),
    agents: [...new Set(gs.map((g) => g.agent))],
    roles: [...new Set(sess.map((s) => s.role).filter(Boolean))].slice(0, 6),
    sessionCount: sess.length,
    recentAt: Math.max(0, ...sess.map((s) => s.updatedAt || 0)),
    groups: gkeys,
    samples: [...new Set(sums.map((x) => x.doing).filter(Boolean))].slice(0, 4),
    nextSteps: [...new Set(sums.map((x) => x.nextStep).filter(Boolean))].slice(0, 3),
  }
}

export async function mergeWorkItems({ llm, groups, cache, now = Date.now(), audit, prevItems = [] }) {
  const valid = new Set(groups.map((g) => g.key))
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s《》【】（）()·:：,，。.\-—_、\/]/g, '')
  const prevList = (prevItems || []).filter((x) => x && x.id)
  const prevById = new Map(); const prevByTitle = new Map()
  for (const pv of prevList) { prevById.set(pv.id, pv); const k = norm(pv.title); if (k && !prevByTitle.has(k)) prevByTitle.set(k, pv.id) }
  let arr = null
  let failed = false
  if (groups.length && llm) {
    try {
      const r = await llm.complete(mergePrompt(buildGroupDigest(groups, cache), prevItems), { system: '你是严谨的中文分析助手，只输出 JSON。', maxTokens: 6000 })
      arr = parseJsonObjects(r.text)
      if (!arr.length) { failed = true; audit?.({ type: 'insight_merge_parse_error', preview: String(r.text || '').slice(0, 240), len: String(r.text || '').length }) }
    } catch (e) { failed = true; audit?.({ type: 'insight_merge_error', error: String(e?.message || e).slice(0, 160) }) }
  } else if (groups.length) failed = true
  const used = new Set()
  const items = []
  let accepted = 0
  const usedIds = new Set()
  const idOf = (it) => { if (it && it.id && prevById.has(it.id)) return it.id; const k = norm(it && it.title); return (k && prevByTitle.get(k)) || '' }
  const pickId = (it, gs) => {
    let id = idOf(it)
    if (id && Array.isArray(gs) && gs.length) {
      const owner = prevById.get(id)
      const owned = owner && Array.isArray(owner.groups) ? owner.groups.filter((k) => valid.has(k)) : []
      // 候选旧 id 的原有分组与本项分组完全不相交 = 不是接管旧项，不能占旧 id（否则旧项保留时同 id）
      if (owned.length && !owned.some((k) => gs.includes(k))) id = ''
    }
    if (id && usedIds.has(id)) id = ''
    if (id) usedIds.add(id)
    return id
  }
  if (Array.isArray(arr)) {
    for (const it of arr) {
      if (!it || !it.title) continue
      const gs = (Array.isArray(it.groups) ? it.groups : []).filter((k) => valid.has(k) && !used.has(k))
      if (!gs.length) continue
      for (const k of gs) used.add(k)
      items.push(makeItem(it, gs, groups, cache, pickId(it, gs)))
      accepted += 1
    }
  }
  if (Array.isArray(arr) && arr.length && !accepted) audit?.({ type: 'insight_merge_unmatched', preview: JSON.stringify(arr[0]).slice(0, 240) })
  // 兜底一：LLM 失败/漏输出/漏分组时，绝不重建已有工作项——旧项原样保留，部分被接管的把剩余兄弟分组挂回同一新项
  let kept = 0
  for (const pv of prevList) {
    const owned = (Array.isArray(pv.groups) ? pv.groups : []).filter((k) => valid.has(k))
    if (!owned.length) continue
    const unused = owned.filter((k) => !used.has(k))
    if (!unused.length) continue
    if (unused.length === owned.length) {
      for (const k of owned) used.add(k)
      usedIds.add(pv.id)
      items.push({ ...pv, groups: owned })
      kept += 1
    } else {
      const host = items.find((x) => (x.groups || []).some((k) => owned.includes(k)))
      if (host) { for (const k of unused) { if (!host.groups.includes(k)) host.groups.push(k); used.add(k) } }
      else { for (const k of owned) used.add(k); usedIds.add(pv.id); items.push({ ...pv, groups: owned }) ; kept += 1 }
    }
  }
  // 兜底二：只给「没有旧项归属」的真正新分组建降级项（首次运行/新目录）；不会覆盖旧项
  for (const g of groups) {
    if (used.has(g.key)) continue
    const sums = g.sessions.map((s) => cache[s.key]).filter(Boolean)
    const doings = [...new Set(sums.map((x) => x.doing).filter(Boolean))]
    const title = path.basename(String(g.cwd || '').replace(/\\/g, '/')) || AGENT_LABEL[g.agent] || g.agent
    items.push(makeItem({ title, summary: doings.slice(0, 2).join('；') || `${g.sessions.length} 个会话（未总结）`, status: '', suggestion: '', groups: [g.key] }, [g.key], groups, cache, pickId({ title }, [g.key])))
  }
  // 最后防线：任何同 id 冲突都给后出现者重新生成稳定唯一 id（按 id+groups+now hash），绝不把重复 id 写进台账
  const byId = new Map()
  const deduped = []
  for (const x of items) {
    if (!byId.has(x.id)) { byId.set(x.id, x); deduped.push(x); continue }
    let nid = 'wi:' + sha(String(x.id) + '|' + (x.groups || []).join('|') + '|' + now, 10)
    let salt = 1
    while (byId.has(nid)) { nid = 'wi:' + sha(nid + '|' + salt, 10); salt += 1 }
    audit?.({ type: 'insight_merge_dup_id_reassigned', from: x.id, to: nid, title: x.title })
    x.id = nid; byId.set(nid, x); deduped.push(x)
  }
  if (failed) audit?.({ type: 'insight_merge_fallback', reason: 'llm unavailable or empty', prev: prevList.length, kept, groups: groups.length })
  return deduped
}

// ── 用户习惯（长期、可变化） ────────────────────────────────────────────────
export function habitPrompt({ prevHabits, sessions, cache, identities, now, incremental = false }) {
  const active = (prevHabits?.habits || []).filter((h) => h.status !== 'retired')
  const prevText = active.length
    ? active.map((h) => `- [${h.id}] (${h.kind || ''}, ${h.confidence || ''}) ${h.statement}${h.evidence ? ` — 依据：${h.evidence}` : ''}`).join('\n')
    : '（暂无）'
  const byRole = new Map()
  for (const s of sessions) {
    const k = `${s.agent} / ${s.role || '-'}${s.isSub ? '（子 agent）' : ''}`
    if (!byRole.has(k)) byRole.set(k, [])
    byRole.get(k).push(s)
  }
  const stats = [...byRole.entries()].sort((a, b) => b[1].length - a[1].length).map(([k, arr]) => {
    const dirs = [...new Set(arr.map((s) => path.basename(String(s.cwd || '').replace(/\\/g, '/')) || '-'))].slice(0, 6)
    const doings = [...new Set(arr.map((s) => cache[s.key]?.doing).filter(Boolean))].slice(0, 6)
    return `- ${k}: ${arr.length} 个会话；项目：${dirs.join('、')}；在做什么：${doings.join(' ／ ') || '（无摘要）'}`
  }).join('\n')
  const idText = [
    identities?.opencodeAgents && Object.keys(identities.opencodeAgents).length ? `opencode 子 agent 定义：${Object.entries(identities.opencodeAgents).map(([k, v]) => `${k}=${v || '（无描述）'}`).join('；')}` : '',
    identities?.dshPresets?.length ? `DSH preset：${identities.dshPresets.join('、')}` : '',
    identities?.hermesProfiles?.length ? `Hermes profile：${identities.hermesProfiles.join('、')}` : '',
    identities?.hermesSoul ? `Hermes SOUL：${identities.hermesSoul}` : '',
  ].filter(Boolean).join('\n')
  const recentUser = []
  for (const s of sessions.slice(0, 40)) for (const t of (s.userTexts || []).slice(-1)) recentUser.push(`- [${s.agent}] ${clip(t, 140)}`)
  const userText = recentUser.slice(0, 30).join('\n')
  return [
    '你是「大总管」负责「了解你」的分析助手：调研老板在用各个 agent 干什么，提炼他的工作内容与工作习惯（以后大总管要按这些习惯给建议、自主干活、安排工作）。',
    '',
    '【现有用户习惯】', prevText,
    '',
    incremental ? '【本次新增/有变化会话的概况（增量；只给了上次检查后新增/有变化的会话）】' : '【最近会话使用概况】', stats || '（无）',
    '',
    '【agent / 子 agent 身份】', idText || '（无）',
    '',
    '【用户最近说过的话（片段）】', userText || '（无）',
    '',
    '请更新「用户习惯」清单——只记**长期成立的偏好、分工、流程与身份安排**（跨任务仍成立）；**任务/项目当前状态、进展、一次性要求都不是习惯**。要求：',
    ...(incremental ? [
      '【本次是增量更新】只提供了上次检查之后新增/有变化的会话（不是全量）。请只输出「新增 / 改写 / 删除」的变化项：',
      '- 需要改写的旧习惯：必须带【现有用户习惯】里的原 id（[h:xxxx]）；',
      '- 真正的新习惯：不带 id（同义的不要重复造，先对照现有习惯；同主题的请改写旧习惯而不是新建）；',
      '- 需要删除的旧习惯：输出 {"id":"旧id","remove":true}（只有本次会话明确显示该习惯已不成立才删，没出现不等于失效；若某条其实是任务状态也被放进了习惯，输出 remove）；',
      '- 没有变化的旧习惯不要重复输出；没有任何变化就输出空。',
    ] : [
      '- 保留仍成立的旧习惯：输出原 id；',
      '- 发现新习惯：不带 id；',
      '- 如果数据显示习惯变了（持续使用方式变化，或用户明确说要改），用原 id 输出新的 statement；',
      '- 如果某个习惯不再成立：输出 {"id":"旧id","remove":true}。',
    ]),
    '每条输出一行 JSON（JSON Lines，不要数组、不要代码块）：',
    '{"id":"旧 id 或空","kind":"agent-role|subagent-role|workflow|identity","statement":"一句大白话的老板习惯（尽量≤60字，不堆术语）","evidence":"依据（白话一句，≤60字）","confidence":"high|medium|low"}',
    '',
    '分类：agent-role=某个 agent 长期负责什么；subagent-role=子 agent 分工；workflow=老板长期的工作流程/协作方式/输出或界面偏好；identity=身份安排（老板怎么定位助手/各 agent 的角色）。',
    '【严禁把任务状态写成习惯】不要输出：某项目正在做什么或做到哪一步、投入多少会话/资源、本轮/新增/最新进展、项目或业务线清单、一次性任务要求、某个任务的等待/暂停原因、刚完成的修复/上线、某次事件经过、临时排期。判断标准：如果这个任务明天完成了，这条还成立吗？不成立就不是习惯。',
    '反例（不要输出）：「《我要成神》仍是老板投入最多的主项目，正在扩量…」「正在把大总管改为主动工作，本轮补齐…」「新增了 XX 项目、刚完成 XX 修复」「当前有 N 个任务在跑」。',
    '正例：「偏好先给结论、短报告并尽量少确认」「派活前先核对已有记录，只补遗漏、不重做已完成项」「AI 硬件项目固定由 dsh 负责，不派给 opencode」「习惯让 agent 用浏览器核实一手来源」「要求任务有结果必须在大总管会话汇报，不接受只留结果」。',
    PLAIN_FIELD_GUIDE,
    '只输出 JSON Lines。',
  ].join('\n')
}

export function applyHabitUpdates(prev, lines, now = Date.now()) {
  const state = { updatedAt: prev?.updatedAt || 0, habits: (prev?.habits || []).map((h) => ({ ...h })), history: (prev?.history || []).slice(-200) }
  const map = new Map(state.habits.map((h) => [h.id, h]))
  const touched = new Set()
  for (const it of lines || []) {
    if (!it || typeof it !== 'object') continue
    if (it.remove && it.id && map.has(it.id)) {
      const h = map.get(it.id)
      if (h.status !== 'retired') { h.status = 'retired'; h.retiredAt = now; state.history.push({ at: now, action: 'retire', id: h.id, statement: h.statement }); touched.add(h.id) }
      continue
    }
    if (!it.statement) continue
    const id = it.id && map.has(it.id) ? it.id : 'h:' + sha(it.statement, 10)
    const old = map.get(id)
    const SAFE_KINDS = ['agent-role', 'subagent-role', 'workflow', 'identity']
    const kindOf = (want, fallback) => SAFE_KINDS.includes(want) ? want : (SAFE_KINDS.includes(fallback) ? fallback : 'workflow')
    if (old) {
      const beforeStatement = old.statement
      const changed = old.statement !== it.statement || old.kind !== it.kind || old.confidence !== it.confidence
      Object.assign(old, { statement: clip(it.statement, 240), kind: kindOf(it.kind, old.kind), evidence: clip(it.evidence, 240) || old.evidence || '', confidence: it.confidence || old.confidence || 'medium', lastSeen: now, status: 'active' })
      if (changed) state.history.push({ at: now, action: 'update', id, statement: beforeStatement }) // 历史记录记改动前表述，便于追溯
    } else {
      const h = { id, kind: kindOf(it.kind, 'workflow'), statement: clip(it.statement, 240), evidence: clip(it.evidence, 240), confidence: it.confidence || 'medium', firstSeen: now, lastSeen: now, status: 'active' }
      state.habits.push(h); map.set(id, h)
      state.history.push({ at: now, action: 'add', id, statement: h.statement })
    }
    touched.add(id)
  }
  state.updatedAt = now
  return state
}

function habitNorm(s) { return String(s || '').replace(/[\s，。；：、,.!?！？「」『』《》()（）\[\]—\-]/g, '').toLowerCase() }
function habitGrams(s) { const n = habitNorm(s); const g = new Set(); for (let i = 0; i < n.length - 1; i++) g.add(n.slice(i, i + 2)); return g }
function habitSim(a, b) { const A = habitGrams(a), B = habitGrams(b); if (!A.size || !B.size) return 0; let inter = 0; for (const x of A) if (B.has(x)) inter++; return inter / (A.size + B.size - inter) }
// 明显的「任务/项目状态/进展」不是习惯（老板 2026-12-24 指出第一条就是任务状态）：作为代码兜底过滤
export function isTaskLikeHabit(statement) {
  const s = String(statement || '').trim()
  if (!s) return true
  // 先剔除「不重做已完成 / 等…已完成 / 未完成 / 完成后 / 先完成再…」这类否定或条件用法，避免误伤真实偏好
  const core = s
    .replace(/(?:不|未|别|勿|不要|没有|无需|待|先|再|等|一旦|如果|若|只有当|完成后|做完后|上线后)[^，。；;,.!?！？]{0,14}?(?:已完成|完成|上线|修复|落地|归档|交付|推进)/g, '')
  if (!core.trim()) return false
  // 任务/项目状态、进展、一次要求
  if (/投入最多|仍是.{0,8}(?:主项目|最多)|同时经营|几条(?:实际)?业务线|业务线盘点|项目清单/.test(core)) return true
  if (/(?:当前|目前)(?:主项目|项目|任务|重点|正在|状态|进展)|(?:本轮|这轮)(?:新增|完成|补齐|要求|会话)|最新进展|下一步建议/.test(core)) return true
  if (/(?:正在|刚刚?|最近在|目前正在|仍在)(?:把|做|推进|开发|重构|迁移|补齐|修改|完善|忙|处理)/.test(core)) return true
  if (/新增会话|新增项目|刚(?:刚)?完成|刚(?:刚)?开始|刚(?:刚)?接到|已(?:经)?(?:完成|推进到|交付|上线|修复|重启|迁到|归档)/.test(core)) return true
  return false
}

// 增量习惯结果去重：LLM 常把旧习惯换个说法/漏掉 id 再输出一遍 → 若与现有习惯相似就归并到旧 id，不新增；
// 一次最多新增 2 条真正新习惯，避免一次少量增量会话把习惯表撑爆。
export function dedupeIncrementalHabitLines(prev, lines) {
  const active = (prev?.habits || []).filter((h) => h.status !== 'retired')
  const map = new Map(active.map((h) => [h.id, h]))
  const out = []
  let added = 0
  let merged = 0
  let dropped = 0
  for (const it of lines || []) {
    if (!it || typeof it !== 'object') continue
    if (it.remove) { out.push(it); continue }
    if (!it.statement) continue
    if (it.id && map.has(it.id)) { out.push(it); continue }
    let best = null, bestSim = 0
    for (const h of active) { const s = habitSim(h.statement, it.statement); if (s > bestSim) { bestSim = s; best = h } }
    if (best && bestSim >= 0.55) { out.push({ ...it, id: best.id }); merged += 1; continue }
    if (best && bestSim >= 0.3) {
      // 同主题、措辞不同：只有新表述明显更完整且高置信才当改写，否则丢弃不新增
      if (it.confidence === 'high' && String(it.statement).length > String(best.statement).length + 12) { out.push({ ...it, id: best.id }); merged += 1 }
      else dropped += 1
      continue
    }
    if (added >= 2) { dropped += 1; continue }
    added += 1
    out.push(it)
  }
  return { lines: out, added, merged, dropped }
}

export async function updateHabits({ llm, prev, sessions, cache, identities, now = Date.now(), audit, incremental = false }) {
  const active = (prev?.habits || []).filter((h) => h.status !== 'retired')
  if (!llm || !sessions.length) return prev || { updatedAt: 0, habits: [], history: [] }
  try {
    const r = await llm.complete(habitPrompt({ prevHabits: prev, sessions, cache, identities, now, incremental }), { system: '你是严谨的中文分析助手，只输出 JSON。', maxTokens: 3000 })
    let lines = parseJsonObjects(r.text)
    if (!lines.length) { audit?.({ type: 'insight_habits_parse_error', preview: String(r.text || '').slice(0, 160) }); return prev || { updatedAt: 0, habits: [], history: [] } }
    const beforeFilter = lines.length
    // 习惯 ≠ 任务状态：丢弃 work-content 及明显任务进展类陈述；只保留长期偏好/分工/流程/身份
    lines = lines.filter((it) => {
      if (!it || typeof it !== 'object') return false
      if (it.remove) return true
      if (!it.statement) return false
      if (it.kind === 'work-content') return false
      if (isTaskLikeHabit(it.statement)) return false
      return true
    })
    if (lines.length !== beforeFilter) audit?.({ type: 'insight_habits_tasklike_dropped', before: beforeFilter, after: lines.length })
    let useLines = lines
    if (incremental) { const dd = dedupeIncrementalHabitLines(prev, lines); useLines = dd.lines; audit?.({ type: 'insight_habits_dedup', incoming: lines.length, used: useLines.length, added: dd.added, merged: dd.merged, dropped: dd.dropped }) }
    const next = applyHabitUpdates(prev, useLines, now)
    audit?.({ type: 'insight_habits_updated', active: next.habits.filter((h) => h.status !== 'retired').length, lines: useLines.length })
    return next
  } catch (e) {
    audit?.({ type: 'insight_habits_error', error: String(e?.message || e).slice(0, 160) })
    return prev || { updatedAt: 0, habits: [], history: [] }
  }
}

export function habitsBrief(habits, max = 8) {
  const list = (habits?.habits || []).filter((h) => h.status !== 'retired').slice(0, max)
  return list.map((h) => `${h.statement}${h.confidence === 'low' ? '（低置信）' : ''}`).join('；')
}

// 了解你 → 任务看板联动：需要继续推进 → doing 任务；已完成 → done 任务。
// 以 insightId 关联（幂等）；不动手动任务。
export function syncTasksFromLedger(tasks, ledger, now = Date.now()) {
  const items = ledger?.items || []
  const meta = ledger?.sessionMeta || {}
  let list = (tasks || []).map((t) => ({ ...t }))
  let changed = 0
  for (const it of items) {
    if (it.legacy) continue // 历史只读项（无会话依据的旧项）不再自动建卡，也不改它原来对应的任务
    const keys = [...new Set((Array.isArray(it.sessionKeys) ? it.sessionKeys : []).map(String).filter(Boolean))]
    const sids = [...new Set([...(Array.isArray(it.sessionIds) ? it.sessionIds : []), ...keys.map((k) => meta[k]?.id).filter(Boolean), ...keys.map((k) => String(k).replace(/^[^:]+:/, ''))].map(String).filter(Boolean))]
    let idx = list.findIndex((t) => t.insightId === it.id)
    let boundBySession = false
    if (idx < 0 && (keys.length || sids.length)) {
      // 新工作项先按会话找已有任务（大总管/老板可能已建卡并带 sessionId）：有就复用，不重复建卡、不覆盖人工标题/状态/下一步。
      const found = list.find((t) => t && !t.archived && !t.insightId && findTaskForItem(it, [t]))
      if (found) { idx = list.indexOf(found); boundBySession = true }
    }
    const status = it.status === 'done' ? 'review' : (it.status === 'waiting' ? 'waiting' : 'doing')
    const nextStep = it.status === 'done' ? '' : ((it.nextSteps && it.nextSteps[0]) || it.suggestion || '')
    const agent = [(it.agents || []).join('/'), it.roles && it.roles.length ? it.roles.slice(0, 3).join('/') : ''].filter(Boolean).join(' · ')
    if (idx < 0) {
      if (it.frozen) continue // 冻结项已有 done/paused 任务时上面会找到；无任务的历史冻结项不补建新卡
      const observedAt = Number(it.recentAt) || now
      const observedResult = clip((it.samples && it.samples[it.samples.length - 1]) || it.summary || '', 240)
      const task = {
        id: 'task-insight-' + String(it.id || '').replace(/^wi:/, ''), title: it.title, status, nextStep, due: '', agent, notes: (it.summary || '').slice(0, 400),
        insightTitle: it.title || '', insightAgent: agent, source: 'insight', insightId: it.id, createdAt: now, updatedAt: now, statusChangedAt: now,
        observedAt, observedState: it.status || 'continue', observedResult, observedNextStep: nextStep, observedUserSig: '', progressNote: observedResult, progressAt: observedAt, latestActivityAt: observedAt,
      }
      if (sids.length === 1) task.sessionId = sids[0]
      if (sids.length) task.sessionIds = sids
      if (keys.length) task.sessionKeys = keys
      list.push(task)
      changed += 1
    } else {
      const t = list[idx]
      if (t.archived || isTaskClosedByArchivedSession(t)) continue // 已归档任务/归档会话结案任务是历史记录：不再被新台账改写标题/负责/派生基线
      // 会话关联写回任务（复用已有任务时也补全），不改状态/下一步/标题/备注
      let linkDirty = false
      if (keys.length) {
        const cur = Array.isArray(t.sessionKeys) ? t.sessionKeys : []
        if (keys.some((k) => !cur.includes(k))) { t.sessionKeys = [...new Set([...cur, ...keys])]; linkDirty = true }
      }
      if (sids.length) {
        const cur = Array.isArray(t.sessionIds) ? t.sessionIds : []
        if (sids.some((id) => !cur.includes(id))) { t.sessionIds = [...new Set([...cur, ...sids])]; linkDirty = true }
        if (!t.sessionId && sids.length === 1) { t.sessionId = sids[0]; linkDirty = true }
      }
      if (boundBySession && !t.insightId) { t.insightId = it.id; linkDirty = true }
      if (linkDirty) { changed += 1; t.updatedAt = now }
      // 状态与「下一步」归大总管/老板权威（老板 2026-12-24 确认）：洞察 LLM 的 continue/waiting/done 每轮会抖，不再覆盖已有任务；
      // 只在新建任务时给初始值。大总管用 dazongguan_task update / dazongguan_insight setStatus 明确修改。
      // 标题/负责只在「任务上的值仍等于上次 LLM 派生值」时才跟着更新；老板/大总管手工改过就保留人工值。
      // notes 是工作备注（会追加采纳建议的新参考/人工备注），已有任务绝不覆盖，只有新建时用摘要初始化。
      const syncDerived = (field, desired, marker) => {
        const value = desired == null ? '' : desired
        const prior = t[marker]
        if (prior === undefined) {
          // 旧任务第一次同步：先记基线；已有非空人工值不覆盖，空值才补
          if ((t[field] === undefined || t[field] === '') && value) { t[field] = value; changed += 1; t.updatedAt = now }
          if (t[marker] !== value) { t[marker] = value; changed += 1 }
          return
        }
        if (t[field] === prior) {
          if (t[field] !== value) { t[field] = value; changed += 1; t.updatedAt = now }
        }
        if (t[marker] !== value) { t[marker] = value; changed += 1 }
      }
      syncDerived('title', it.title || '', 'insightTitle')
      syncDerived('agent', agent, 'insightAgent')
    }
  }
  // 不再因为台账里没有对应工作项就删除旧任务：历史任务/人工改过的卡全部保留（items 只增不减，旧项可归档但绝不自动删任务）。
  return { tasks: list, changed }
}

// 任务真实最近活动时间：优先 item.groups 名下会话的 updatedAt（progress 同步/晚间洞察都会刷新 sessionMeta），
// 再回退 item.recentAt / 任务自身时间，避免洞察停摆时把仍在跑的任务误报为停滞。
export function latestItemActivity(item, ledger, fallback = 0) {
  let latest = Number(item?.recentAt) || 0
  const meta = ledger?.sessionMeta && typeof ledger.sessionMeta === 'object' ? ledger.sessionMeta : {}
  // 新口径：工作项显式绑定会话（sessionKeys）时只看这些会话；旧数据没有绑定时才退回按分组扫描。
  const keys = Array.isArray(item?.sessionKeys) ? item.sessionKeys : []
  if (keys.length) {
    for (const k of keys) { const m = meta[k]; if (m) latest = Math.max(latest, Number(m.updatedAt) || 0) }
  } else {
    const groups = new Set(Array.isArray(item?.groups) ? item.groups : [])
    if (groups.size) {
    for (const m of Object.values(meta)) {
      if (!m) continue
      if (!groups.has(groupKeyOf({ agent: m.agent, cwd: m.cwd }))) continue
      latest = Math.max(latest, Number(m.updatedAt) || 0)
    }
    }
  }
  return latest || Number(fallback) || 0
}

// 任务真实最近活动：先看任务自己绑定的原会话（sessionId/sessionIds/sessionKeys，进度/发现/工具都会写），再看它关联的工作项，最后回退任务时间。
// 修复同类问题：只靠 insightId/groups 时，大总管手工建的任务（带 sessionId、无 insightId）会被误报为停滞。
export function latestTaskActivity(task, item, ledger, fallback = 0) {
  const meta = ledger?.sessionMeta && typeof ledger.sessionMeta === 'object' ? ledger.sessionMeta : {}
  const sk = Array.isArray(task?.sessionKeys) ? task.sessionKeys : []
  const ids = [task?.sessionId, ...(Array.isArray(task?.sessionIds) ? task.sessionIds : [])].map((x) => String(x || '').trim()).filter(Boolean)
  let latest = 0
  if (sk.length || ids.length) {
    for (const [k, m] of Object.entries(meta)) {
      if (!m) continue
      if (sk.includes(k) || ids.includes(String(m.id || '')) || ids.includes(String(k).replace(/^[^:]+:/, ''))) latest = Math.max(latest, Number(m.updatedAt) || 0)
    }
  }
  if (latest) return latest
  if (item) return latestItemActivity(item, ledger, fallback)
  return Number(fallback) || 0
}

// 了解你汇总按任务看板状态分桶（任务看板权威）；已归档任务连它关联的台账项一起从汇总里隐藏
export function insightSummaryLists(items, tasks) {
  const allInsight = (tasks || []).filter((x) => x.insightId)
  const closed = (x) => !!(x && (x.archived || isTaskClosedByArchivedSession(x)))
  const archived = new Set(allInsight.filter(closed).map((x) => x.insightId))
  const visible = (items || []).filter((x) => !archived.has(x.id))
  const tkByInsight = new Map(allInsight.filter((x) => !closed(x)).map((x) => [x.insightId, x]))
  const boardStatus = (it) => { const tk = tkByInsight.get(it.id); if (tk) return tk.status; return it.status === 'done' ? 'done' : it.status === 'waiting' ? 'waiting' : 'doing' }
  return {
    cont: visible.filter((x) => boardStatus(x) === 'doing' || boardStatus(x) === 'todo'),
    wait: visible.filter((x) => boardStatus(x) === 'waiting' || boardStatus(x) === 'review'),
    pausedList: visible.filter((x) => boardStatus(x) === 'paused'),
    done: visible.filter((x) => boardStatus(x) === 'done'),
  }
}

// ── 一次完整收尾：归并工作项 + 提炼习惯 ───────────────────────────────────
export async function finalizeInsight({ llm, settings, store, now = Date.now(), audit }) {
  const rawLedger = store.loadLedger()
  const tasksNow = store.loadTasks()
  // schema v2：迁移/回填会话归属（无依据旧项 → legacy+frozen 只读保留；显式任务关联 → 回填 sessionKeys）
  const ownership = normalizeSessionOwnership(rawLedger, tasksNow, now)
  const ledger = ownership.ledger
  if (ownership.changed) audit?.({ type: 'insight_ownership_normalized', ...ownership.stats })
  const configuredMode = ['off', 'shadow', 'on'].includes(settings?.insight?.sessionScopedMerge) ? settings.insight.sessionScopedMerge : 'shadow'
  // 首次安装/空台账没有历史兼容负担：影子模式直接按会话级新逻辑建立可见台账（否则首次「了解你」会是空的）。
  const mergeMode = configuredMode === 'shadow' && !(ledger.items || []).length ? 'on' : configuredMode
  const archivedKeys = await readArchivedSessionKeys().catch(() => new Set())
  const oldCacheKeys = Object.keys(ledger.sessions || {})
  const oldMetaKeys = Object.keys(ledger.sessionMeta || {})
  const archivedPruned = oldCacheKeys.some((k) => archivedKeys.has(k)) || oldMetaKeys.some((k) => archivedKeys.has(k))
  const cache = Object.fromEntries(Object.entries(ledger.sessions || {}).filter(([k]) => !archivedKeys.has(k)))
  const days = rangeDays(settings?.analysisRange || '7d')
  // 增量读：只读「上次检查(lastScanAt)之后」新增/有更新的会话（会话的 updatedAt：DSH=日志最后事件真实时间，opencode=time_updated，Hermes=last_activity_at）。
  // 首次 / 切换范围 / 无索引时才全量扫描。
  const fullScan = !ledger.lastScanAt || !ledger.sessionMeta || Number(ledger.days) !== Number(days)
  const since = fullScan ? 0 : Math.max(0, Number(ledger.lastScanAt) - 3000)
  const { sessions: delta, errors } = await collectInsightSessions(settings, now, since)
  // 只用已摘要（指纹一致）的增量会话；还没摘要完的留给后台 job，下轮再处理
  const fresh = []
  for (const s of delta) { const c = cache[s.key]; if (c && c.fp === sessionFingerprint(s)) fresh.push(s) }
  const raced = delta.length > fresh.length
  // 轻量会话索引：保存每个会话的元信息（不含原文），后续轮次据此重建分组/统计，不必重读旧会话文件
  const meta = fullScan ? {} : Object.fromEntries(Object.entries(ledger.sessionMeta || {}).filter(([k]) => !archivedKeys.has(k)))
  const rangeSince = now - days * 86400000
  for (const k of Object.keys(meta)) { if ((Number(meta[k].updatedAt) || 0) < rangeSince) delete meta[k] }
  const metaOf = (s) => ({ key: s.key, agent: s.agent, id: s.id, title: s.title || '', cwd: s.cwd || '', updatedAt: s.updatedAt, createdAt: s.createdAt, role: s.role || '', isSub: !!s.isSub, userCount: s.userCount || 0 })
  const freshByKey = new Map(fresh.map((s) => [s.key, s]))
  for (const s of fresh) meta[s.key] = metaOf(s)
  const sessions = Object.keys(meta).map((k) => freshByKey.get(k) || { ...meta[k], userTexts: [], lastAssistant: '', stateHint: '' })
  const changedKeys = new Set(fresh.map((s) => s.key))
  const groups = groupSessions(sessions)
  // 会话被归档后要从旧索引/缓存中剔除；旧按目录归并（off）需强制重算整组，
  // 会话级路径只清归档键（见 archiveCleanupPending），绝不把其它未归属旧会话全部当成 fresh 送 LLM。
  if (mergeMode === 'off' && archivedPruned) for (const g of groups) for (const s of g.sessions) changedKeys.add(s.key)
  const prevItems = ledger.items || []
  // 自检修复：影子期摘要过的会话在切 on 时不能因为“已不再 fresh”而漏掉；从影子预览安全认领 wi:sc- 新项（progress/任务绑定优先）。
  const switchingFromShadow = mergeMode === 'on' && ledger.insightSessionMerge?.mode !== 'on'
  const shadowAdoptItems = switchingFromShadow ? adoptShadowPreviewItems(prevItems, ledger.sessionScopedShadow?.previewItems) : []
  const shadowUpdatePreview = switchingFromShadow && ledger.sessionScopedShadow?.previewItems
    ? applyShadowPreviewUpdates(prevItems, ledger.sessionScopedShadow.previewItems) : { items: prevItems, updated: 0 }
  const shadowPending = shadowAdoptItems.length + shadowUpdatePreview.updated
  // 归档会话的活跃工作项需要清键（on 写回可见台账；shadow 只更新预览，历史 legacy/frozen 不动）
  const archiveCleanupPending = (mergeMode === 'on' || mergeMode === 'shadow') && prevItems.some((it) => !it.legacy && !it.frozen && (it.sessionKeys || []).some((k) => archivedKeys.has(k)))
  const taskByInsight = new Map((tasksNow || []).filter((x) => x.insightId).map((x) => [x.insightId, x]))
  const changedGroups = new Set()
  for (const g of groups) { if (g.sessions.some((s) => changedKeys.has(s.key))) changedGroups.add(g.key) }
  const groupKeys = new Set(groups.map((g) => g.key))
  // 已完成且分组无变化的旧项：原样带入，不再送 LLM
  const carried = []
  const carryGroups = new Set()
  for (const it of prevItems) {
    const gs = Array.isArray(it.groups) ? it.groups : []
    if (it.status === 'done' && taskByInsight.get(it.id)?.status !== 'paused' && gs.length && gs.every((g) => groupKeys.has(g) && !changedGroups.has(g))) { carried.push(it); for (const g of gs) carryGroups.add(g) }
  }
  const carriedIds = new Set(carried.map((x) => x.id))
  // 「已暂停」任务（任务看板 status=paused 为权威）：暂停期间不送 merge、不催报；旧项原样携带等恢复
  const pausedIds = new Set(prevItems.filter((it) => taskByInsight.get(it.id)?.status === 'paused').map((it) => it.id))
  const prevPausedIds = new Set(Array.isArray(ledger.pausedItemIds) ? ledger.pausedItemIds : [])
  const resumedIds = [...prevPausedIds].filter((id) => !pausedIds.has(id))
  const resumedGroupKeys = new Set()
  for (const it of prevItems) if (resumedIds.includes(it.id)) for (const g of (it.groups || [])) resumedGroupKeys.add(g)
  const pausedCarried = prevItems.filter((it) => pausedIds.has(it.id))
  const pausedCarryGroups = new Set()
  for (const it of pausedCarried) for (const g of (it.groups || [])) pausedCarryGroups.add(g)
  const activeGroups = groups.filter((g) => resumedGroupKeys.has(g.key) || (!carryGroups.has(g.key) && !pausedCarryGroups.has(g.key)))
  const prevActive = prevItems.filter((it) => !carriedIds.has(it.id) && !pausedIds.has(it.id))
  const agents = {}
  for (const s of sessions) agents[s.agent] = (agents[s.agent] || 0) + 1
  // 检查点：有未摘要完的会话时只回退到最早未摘要时间-3s；否则推进到 now
  const freshKeySet = new Set(fresh.map((s) => s.key))
  const unsumList = delta.filter((s) => !freshKeySet.has(s.key))
  const earliestUnsum = unsumList.length ? Math.min(...unsumList.map((s) => Number(s.updatedAt) || now)) : 0
  const nextScanAt = unsumList.length ? Math.max(Number(ledger.lastScanAt) || 0, earliestUnsum - 3000) : now
  const pendingPrev = Array.isArray(ledger.pendingResults) ? ledger.pendingResults : []
  // 没有新增/变化会话、没有刚解冻的任务、范围没变 → 全部沿用，零 LLM；但待投递的结果消息要保留重试
  if (prevItems.length && changedKeys.size === 0 && resumedIds.length === 0 && Number(ledger.days) === Number(days) && ledger.roster && !shadowPending && !archiveCleanupPending) {
    let seen = ledger.resultsSeen && typeof ledger.resultsSeen === 'object' && !Array.isArray(ledger.resultsSeen) ? ledger.resultsSeen : null
    if (!seen || Object.keys(seen).length === 0) { seen = {}; for (const k of Object.keys(meta)) { const r = String(cache[k]?.result || '').trim().slice(0, 300); if (r) seen[k] = r } }
    const next = { ...ledger, generatedAt: now, days, agents, sessionCount: sessions.length, errors, job: null, _noChanges: pendingPrev.length === 0, lastScanAt: nextScanAt, sessions: cache, sessionMeta: meta, resultsSeen: seen, newResults: pendingPrev, pendingResults: pendingPrev, pausedItemIds: [...pausedIds] }
    store.saveLedger(next)
    audit?.({ type: 'insight_incremental', mode: 'unchanged', sessions: sessions.length, scanned: delta.length, cached: Object.keys(cache).length, raced, unsummarized: delta.length - fresh.length, lastScanAt: nextScanAt, newResults: pendingPrev.length })
    return next
  }
  // 归并模式：off=旧按目录分组（仅回退用）；shadow=只读影子（可见 items 原样保留，新结果只写 preview/审计）；
  // on=会话级归并（新项/会话绑定，旧 done/paused/无依据 legacy 项冻结保留）。
  let items = []
  let mergeStats = null
  let shadowInfo = null
  if (mergeMode === 'off') {
    // 只归并「活跃分组（进行中/等待 + 新增/变化 + 刚解冻分组）」；已完成且无变化 / 已暂停的旧项不送 LLM
    let merged = []
    if (activeGroups.length) merged = await mergeWorkItems({ llm, groups: activeGroups, cache, now, audit, prevItems: prevActive })
    const seenItemIds = new Set()
    for (const it of merged.concat(carried).concat(pausedCarried)) {
      if (seenItemIds.has(it.id)) { audit?.({ type: 'insight_duplicate_item_dropped', id: it.id, title: it.title }); continue }
      seenItemIds.add(it.id); items.push(it)
    }
  } else if (mergeMode === 'shadow') {
    items = prevItems
    const priorPreviewAdopt = adoptShadowPreviewItems(prevItems, ledger.sessionScopedShadow?.previewItems)
    const priorPreviewUpdates = applyShadowPreviewUpdates(prevItems, ledger.sessionScopedShadow?.previewItems)
    const previewBase = priorPreviewAdopt.length || priorPreviewUpdates.updated ? [...priorPreviewUpdates.items, ...priorPreviewAdopt] : prevItems
    let preview = { items: prevItems, stats: { error: '' } }
    try { preview = await mergeSessionScopedItems({ prevItems: previewBase, sessions, cache, changedKeys, tasks: tasksNow, llm, now, archivedKeys }) }
    catch (e) { preview = { items: previewBase, stats: { error: String(e?.message || e).slice(0, 160) } } }
    shadowInfo = { generatedAt: now, mode: 'shadow', stats: preview.stats, diff: diffSessionScopedShadow(prevItems, preview.items), previewItems: preview.items, carriedPreviewItems: priorPreviewAdopt.length, carriedPreviewUpdates: priorPreviewUpdates.updated }
    audit?.({ type: 'insight_session_scoped_shadow', stats: preview.stats, created: shadowInfo.diff.created.length, changed: shadowInfo.diff.changed.length, removed: shadowInfo.diff.removed.length, legacyPreserved: shadowInfo.diff.legacyPreserved, carriedPreviewItems: priorPreviewAdopt.length, carriedPreviewUpdates: priorPreviewUpdates.updated })
  } else {
    const mergePrev = shadowPending ? [...shadowUpdatePreview.items, ...shadowAdoptItems] : prevItems
    try {
      const res = await mergeSessionScopedItems({ prevItems: mergePrev, sessions, cache, changedKeys, tasks: tasksNow, llm, now, archivedKeys })
      items = res.items; mergeStats = { ...res.stats, adoptedFromShadow: shadowAdoptItems.length, updatedFromShadow: shadowUpdatePreview.updated }
      if (shadowPending) audit?.({ type: 'insight_shadow_preview_adopted', count: shadowAdoptItems.length, updated: shadowUpdatePreview.updated, ids: shadowAdoptItems.map((x) => x.id), sessionKeys: shadowAdoptItems.flatMap((x) => x.sessionKeys || []) })
    } catch (e) {
      items = mergePrev.map((it) => ({ ...it }))
      mergeStats = { error: String(e?.message || e).slice(0, 160), adoptedFromShadow: shadowAdoptItems.length, updatedFromShadow: shadowUpdatePreview.updated }
      audit?.({ type: 'insight_session_merge_error', error: mergeStats.error })
    }
    audit?.({ type: 'insight_session_scoped_merge', mode: 'on', stats: mergeStats, items: items.length })
  }
  const identities = collectIdentities(sessions)
  // 习惯洞察也增量：只用本轮新增/变化的会话（fresh）
  let habits = store.loadHabits()
  if (fresh.length) {
    habits = await updateHabits({ llm, prev: habits, sessions: fresh, cache, identities, now, audit, incremental: true })
    store.saveHabits(habits)
  }
  const roster = await buildRoster({ llm, sessions, cache, identities, habits, now, audit, prevRoster: ledger.roster })
  // ── 新结果检测（老板 2026-12-24 确认：在大总管会话报告）──
  const seenResults = ledger.resultsSeen && typeof ledger.resultsSeen === 'object' && !Array.isArray(ledger.resultsSeen) ? ledger.resultsSeen : null
  // 空对象（旧版本/重置残留）也当首次：只建基线，避免旧结果轰炸；之后正常检测
  const firstBaseline = !seenResults || Object.keys(seenResults).length === 0
  const nextSeenResults = seenResults ? { ...seenResults } : {}
  const nextCache = {}
  for (const k of Object.keys(cache)) if (meta[k]) nextCache[k] = cache[k]
  const newResults = []
  const itemByGroup = new Map()
  for (const it of items) for (const g of (it.groups || [])) itemByGroup.set(g, it)
  const itemByKey = new Map()
  for (const it of items) for (const k of (it.sessionKeys || [])) itemByKey.set(k, it)
  if (firstBaseline) {
    // 首次没有基线：只记录现状，不把旧结果当新结果推送（否则新安装/重置会旧结果轰炸）
    for (const k of Object.keys(nextCache)) { const r = String(nextCache[k]?.result || '').trim().slice(0, 300); if (r) nextSeenResults[k] = r }
  } else {
    // 只认本轮重新摘要过的 fresh 会话；旧结果换措辞（相似度≥0.72）不算新结果；暂停/已完成任务不催报
    for (const s of fresh) {
      const c = cache[s.key] || {}
      const r = String(c.result || '').trim().slice(0, 300)
      if (!r) { delete nextSeenResults[s.key]; continue }
      const old = String(nextSeenResults[s.key] || '')
      nextSeenResults[s.key] = r
      if (old && old === r) continue
      if (old && habitSim(old, r) >= 0.72) continue
      if (!isFreshActivity(s.updatedAt, now)) continue // 旧会话新摘要不按“新结果”上报
      const m = meta[s.key] || { title: s.title || '', agent: s.agent || '' }
      const owner = itemByKey.get(s.key) || itemByGroup.get(groupKeyOf({ agent: m.agent, cwd: m.cwd }))
      if (owner) {
        const tk = findTaskForItem(owner, tasksNow) || taskByInsight.get(owner.id)
        if (tk && (tk.status === 'paused' || tk.status === 'done' || tk.archived)) continue
      }
      newResults.push({ key: s.key, task: owner?.title || m.title || s.title || '(未命名)', sessionTitle: m.title || s.title || '', agent: m.agent || s.agent || '', result: r.slice(0, 240), updatedAt: Number(s.updatedAt) || 0 })
    }
  }
  for (const k of Object.keys(nextSeenResults)) { if (!nextCache[k] || !String(nextCache[k].result || '').trim()) delete nextSeenResults[k] }
  const pendingMap = new Map()
  for (const r of pendingPrev) {
    if (!r || !r.key) continue
    const u = resultUpdatedAtOf(r, nextCache)
    if (u && !isFreshActivity(u, now)) continue // 过期 pending 结果不再补报
    pendingMap.set(r.key, r)
  }
  for (const r of newResults) pendingMap.set(r.key, r)
  const pendingResults = [...pendingMap.values()]
  const finalOwner = {}
  for (const it of items) for (const k of (it.sessionKeys || [])) if (!finalOwner[k]) finalOwner[k] = it.id
  const next = { ...ledger, generatedAt: now, days, items, agents, sessionCount: sessions.length, errors, sessions: nextCache, overrides: {}, job: null, identities, roster, sessionMeta: meta, lastScanAt: nextScanAt, resultsSeen: nextSeenResults, newResults: pendingResults, pendingResults, pausedItemIds: [...pausedIds], sessionOwner: mergeMode === 'off' ? ledger.sessionOwner : finalOwner, sessionScopedShadow: mergeMode === 'shadow' ? shadowInfo : null, insightSessionMerge: { mode: mergeMode, at: now, stats: mergeStats || shadowInfo?.stats || null } }
  store.saveLedger(next)
  audit?.({ type: 'insight_incremental', mode: 'merge', mergeMode, sessions: sessions.length, scanned: delta.length, changedSessions: changedKeys.size, carriedItems: carried.length, pausedItems: pausedCarried.length, resumedItems: resumedIds.length, activeGroups: activeGroups.length, raced, unsummarized: delta.length - fresh.length, lastScanAt: nextScanAt, newResults: newResults.length, pendingResults: pendingResults.length, mergeStats: mergeStats || shadowInfo?.stats || null, shadowCreated: shadowInfo ? shadowInfo.diff.created.length : undefined })
  return next
}

// ── Agent 一览（了解你：页面展示 + 大总管提示词注入） ──────────────────
export function rosterStats(sessions, cache) {
  const map = new Map()
  for (const s of sessions || []) {
    const aid = s.agent || 'unknown'
    if (!map.has(aid)) map.set(aid, { id: aid, sessions: 0, lastAt: 0, dirs: new Map(), roles: new Map() })
    const a = map.get(aid)
    a.sessions += 1
    a.lastAt = Math.max(a.lastAt, s.updatedAt || 0)
    const dir = path.basename(String(s.cwd || '').replace(/\\/g, '/')) || '-'
    a.dirs.set(dir, (a.dirs.get(dir) || 0) + 1)
    const rid = s.role || '-'
    if (!a.roles.has(rid)) a.roles.set(rid, { id: rid, sessions: 0, isSub: false, lastAt: 0, doings: [] })
    const r = a.roles.get(rid)
    r.sessions += 1
    r.isSub = r.isSub || !!s.isSub
    r.lastAt = Math.max(r.lastAt, s.updatedAt || 0)
    const doing = cache?.[s.key]?.doing
    if (doing && r.doings.length < 4 && !r.doings.includes(doing)) r.doings.push(doing)
  }
  return [...map.values()].sort((x, y) => y.sessions - x.sessions)
}

export function rosterPrompt({ agents, habits }) {
  const stats = []
  for (const a of agents) {
    stats.push(`- agent:${a.id}（${a.label}）会话 ${a.sessions} 个；项目：${(a.projects || []).join('、') || '-'}；在做什么：${(a.doings || []).join(' ／ ') || '（无摘要）'}`)
    for (const r of a.roles) {
      stats.push(`  - role:${a.id}/${r.id} 会话 ${r.sessions} 个${r.isSub ? '（子 agent）' : ''}；在做什么：${(r.doings || []).join(' ／ ') || '（无摘要）'}`)
    }
  }
  const hs = (habits?.habits || []).filter((h) => h.status !== 'retired').slice(0, 30).map((h) => `- ${h.statement}`).join('\n')
  return [
    '你是「大总管」负责「了解你」的分析助手。下面是老板使用各个 agent 的统计（会话数、项目、在做什么）。',
    '请为每个 agent、以及属于它的每个子 agent / 预设，各写一句「它被用来干什么」：用老板一眼能懂的大白话，不超过 30 字，尽量具体（项目名、任务类型）；不要用内部术语或英文黑话。',
    '',
    '【使用统计】',
    stats.join('\n') || '（无）',
    '',
    '【已有用户习惯】',
    hs || '（无）',
    '',
    '输出 JSON Lines（每行一个，不要数组、不要代码块）：',
    '{"id":"agent:dsh","usedFor":"帮老板整理项目进度和文档……"}',
    '{"id":"role:opencode/game-build","usedFor":"做游戏代码……"}',
    'id 必须与上面列出的完全一致（agent:<id> 或 role:<agent>/<role>）。只输出 JSON Lines。',
    '',
    PLAIN_FIELD_GUIDE,
  ].join('\n')
}

export async function buildRoster({ llm, sessions, cache, identities, habits, now = Date.now(), audit, prevRoster = null }) {
  const stats = rosterStats(sessions, cache)
  const agents = stats.map((a) => ({
    id: a.id, label: AGENT_LABEL[a.id] || a.id, sessions: a.sessions, lastAt: a.lastAt,
    projects: [...a.dirs.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k]) => k),
    doings: [...new Set([...a.roles.values()].flatMap((r) => r.doings))].slice(0, 4),
    usedFor: '',
    roles: [...a.roles.values()].sort((x, y) => y.sessions - x.sessions).map((r) => ({ id: r.id, sessions: r.sessions, isSub: r.isSub, lastAt: r.lastAt, doings: r.doings.slice(0, 3), usedFor: '' })),
  }))
  // 无损：usedFor 是按 id 稳定的标签，沿用上轮结果；只有出现新 agent/角色（没标签）才再调 LLM
  const prevUsed = new Map()
  for (const pa of prevRoster?.agents || []) {
    if (pa?.id && pa.usedFor) prevUsed.set('agent:' + pa.id, pa.usedFor)
    for (const r of pa?.roles || []) if (pa?.id && r?.id && r.usedFor) prevUsed.set('role:' + pa.id + '/' + r.id, r.usedFor)
  }
  if (prevUsed.size) {
    for (const a of agents) {
      const au = prevUsed.get('agent:' + a.id); if (au) a.usedFor = au
      for (const r of a.roles) { const ru = prevUsed.get('role:' + a.id + '/' + r.id); if (ru) r.usedFor = ru }
    }
  }
  const oc = identities?.opencodeAgents || {}
  const ocAgent = agents.find((a) => a.id === 'opencode')
  if (ocAgent) {
    for (const r of ocAgent.roles) { const d = String(oc[r.id] || '').replace(/\|/g, '').trim(); if (!r.usedFor && d) r.usedFor = d }
    for (const [name, desc] of Object.entries(oc)) {
      if (!ocAgent.roles.some((r) => r.id === name)) ocAgent.roles.push({ id: name, sessions: 0, isSub: true, lastAt: 0, doings: [], usedFor: prevUsed.get('role:opencode/' + name) || String(desc || '').replace(/\|/g, '').trim(), note: '最近没用到' })
    }
  }
  const missing = []
  for (const a of agents) { if (!a.usedFor) missing.push('agent:' + a.id); for (const r of a.roles) if (!r.usedFor) missing.push('role:' + a.id + '/' + r.id) }
  if (!missing.length && agents.length) audit?.({ type: 'insight_roster_cached', agents: agents.length, roles: agents.reduce((n, a) => n + a.roles.length, 0) })
  if (llm && agents.length && missing.length) {
    try {
      const r = await llm.complete(rosterPrompt({ agents, habits }), { system: '你是严谨的中文分析助手，只输出 JSON。', maxTokens: 1500 })
      const lines = parseJsonObjects(r.text)
      let hit = 0
      for (const it of lines) {
        if (!it || !it.id || !it.usedFor) continue
        const s = String(it.id)
        if (s.startsWith('agent:')) {
          const a = agents.find((x) => x.id === s.slice(6)); if (a) { a.usedFor = clip(it.usedFor, 80); hit += 1 }
        } else if (s.startsWith('role:')) {
          const rest = s.slice(5); const i = rest.indexOf('/'); if (i < 0) continue
          const a = agents.find((x) => x.id === rest.slice(0, i)); const ro = a?.roles.find((x) => x.id === rest.slice(i + 1))
          if (ro) { ro.usedFor = clip(it.usedFor, 80); hit += 1 }
        }
      }
      audit?.({ type: 'insight_roster_updated', agents: agents.length, roles: agents.reduce((n, a) => n + a.roles.length, 0), lines: lines.length, hit })
    } catch (e) { audit?.({ type: 'insight_roster_error', error: String(e?.message || e).slice(0, 160) }) }
  }
  return { generatedAt: now, agents }
}

export function buildHabitsInjection(ledger, habits) {
  const hs = (habits?.habits || []).filter((h) => h.status !== 'retired')
  const agents = ledger?.roster?.agents || []
  if (!hs.length && !agents.length) return ''
  const lines = []
  if (hs.length) {
    lines.push('【用户习惯 · 来自了解你】（自动注入，每轮刷新；这是老板的长期习惯与分工，请务必遵守）')
    for (const h of hs.slice(0, 40)) lines.push(`• [${HABIT_KIND_LABEL[h.kind] || h.kind || '习惯'}] ${h.statement}`)
    lines.push('')
  }
  // 按需加载：Agent 一览（分工）+ 忙闲 + 派活规则 不再常驻注入；需要派活时调 dazongguan_dispatch action=agents 取
  lines.push('【派活 · 按需】需要派活 / 判断该找谁时，先调 dazongguan_dispatch action=agents（返回各 agent 与子角色的分工、当前忙闲、任务归口原会话 id 和派活规则）。同一条任务必须回原负责 agent 的原会话续接（优先用「任务归口」给的 session id，opencode 也可 action=sessions 查）；仅原会话过长/不可用才在原 agent 新建会话并附任务总结、目录、已有文档，不得改派其他 agent。在跑（doing）的别重复派。')
  return lines.join('\n')
}

function agoText(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return m + ' 分钟前'
  const h = Math.floor(m / 60)
  if (h < 24) return h + ' 小时前'
  return Math.floor(h / 24) + ' 天前'
}

// 按需的「Agent 一览 + 忙闲 + 派活规则」：由 dazongguan_dispatch action=agents 调用
export function buildAgentDirectory(ledger, tasks, now = Date.now()) {
  const agents = ledger?.roster?.agents || []
  const lines = []
  if (agents.length) {
    lines.push('【Agent 一览（分工，来自了解你）】')
    for (const a of agents) {
      lines.push(`- ${a.label || a.id}（${a.sessions} 会话）${a.usedFor ? '：' + a.usedFor : ''}`)
      const subs = (a.roles || []).filter((r) => r.isSub)
      if (subs.length) lines.push(`  - 子 agent：${subs.map((r) => `${r.id}（${r.sessions}${r.usedFor ? '：' + r.usedFor : ''}）`).join('；')}`)
      const presets = (a.roles || []).filter((r) => !r.isSub && r.sessions > 0)
      if (presets.length && a.id !== 'opencode') lines.push(`  - 预设：${presets.map((r) => `${r.id}×${r.sessions}`).join('、')}`)
    }
  }
  // 忙闲：任务看板里的进行中任务 + 各 agent 最近会话活动时间
  const doing = (tasks || []).filter((t) => !t.archived && t.status === 'doing' && t.source !== 'watch-check')
  const meta = ledger?.sessionMeta || {}
  const lastByAgent = {}
  const recentByAgent = {}
  for (const k of Object.keys(meta)) {
    const m = meta[k]
    const ag = m.agent || 'unknown'
    const t = Number(m.updatedAt) || 0
    if (!lastByAgent[ag] || t > lastByAgent[ag]) lastByAgent[ag] = t
    if (now - t < 3600000) recentByAgent[ag] = (recentByAgent[ag] || 0) + 1
  }
  lines.push('', '【忙闲（任务看板 + 最近会话活动）】')
  const agentIds = [...new Set([...(agents || []).map((a) => a.id), ...Object.keys(lastByAgent)])]
  for (const ag of agentIds) {
    const ds = doing.filter((t) => String(t.agent || '').split(/[\/,，\s]+/).includes(ag) || String(t.agent || '').includes(ag))
    const dtext = ds.length ? `进行中：${ds.map((t) => String(t.title || '').slice(0, 26)).join('；')}` : '没有 doing 任务'
    const last = lastByAgent[ag] ? `最近会话 ${agoText(now - lastByAgent[ag])}${recentByAgent[ag] ? `（1h 内 ${recentByAgent[ag]} 个在更新）` : ''}` : '最近无会话记录'
    lines.push(`- ${ag}：${dtext}；${last}`)
  }
  if (!doing.length) lines.push('（任务看板当前没有 doing 任务）')
  // 任务归口：进行中/等待中/暂停任务 → 原负责 agent + 原会话线索（派活/推进必须回原 agent 的原会话）
  const items = ledger?.items || []
  const itemByInsight = new Map(items.map((i) => [i.id, i]))
  const ownerTasks = (tasks || []).filter((x) => !x.archived && ['doing', 'waiting', 'review', 'paused'].includes(x.status) && x.source !== 'dispatch' && x.source !== 'watch-check')
  lines.push('', '【任务归口（原 agent + 同组最近会话候选）— 派活/推进前先看】')
  if (!ownerTasks.length) lines.push('（无进行中/等待中任务）')
  let shownOwner = 0
  for (const x of ownerTasks) {
    if (shownOwner >= 12) break
    shownOwner++
    const ag = String(x.agent || '').split(/[·\/\s]+/)[0] || '未标注'
    const it = x.insightId ? itemByInsight.get(x.insightId) : null
    // 优先用任务显式绑定的原会话（sessionId/sessionKeys），不再只靠同目录猜；只有没绑定时才退回旧的分组候选。
    const boundId = String(x.sessionId || (Array.isArray(x.sessionIds) && x.sessionIds[0]) || '').trim()
    const boundKey = (Array.isArray(x.sessionKeys) && x.sessionKeys[0]) || (Array.isArray(it?.sessionKeys) && it.sessionKeys[0]) || ''
    if (boundId || boundKey) {
      const hit = Object.entries(meta).find(([k, m]) => m && ((boundId && String(m.id || '') === boundId) || (boundKey && k === boundKey)))
      const m = hit?.[1]
      const title = m?.title ? '（' + String(m.title).slice(0, 24) + '，' + agoText(now - (Number(m.updatedAt) || 0)) + '更新）' : ''
      lines.push('- 《' + String(x.title || '').slice(0, 40) + '》（' + x.status + '｜原 agent：' + (x.agent || ag) + '）→ 已绑定原会话：' + (boundId || String(boundKey).replace(/^[^:]+:/, '')) + title + '（续接前核对标题/档案出处，核对一致就直接用这个 id）')
      continue
    }
    const itemKeys = new Set(Array.isArray(it?.sessionKeys) ? it.sessionKeys : [])
    const groups = (it && it.groups) || []
    const sess = []
    for (const k of Object.keys(meta)) {
      const m = meta[k]
      if (m.agent !== ag) continue
      const gk = ag + '::' + (String(m.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '') || '(no-cwd)') // 与 groupKeyOf 同一规范，尾斜杠/空目录也能对上
      if ((itemKeys.size && itemKeys.has(k)) || (!itemKeys.size && groups.includes(gk))) sess.push({ id: m.id || String(k).replace(/^[^:]+:/, ''), title: m.title || '', updatedAt: Number(m.updatedAt) || 0 })
    }
    sess.sort((a, b) => b.updatedAt - a.updatedAt)
    const hint = sess.slice(0, 2).map((s) => s.id + '（' + String(s.title || '').slice(0, 24) + '，' + agoText(now - s.updatedAt) + '更新）').join(' / ') || '原会话未记录 → 先 dazongguan_dispatch action=sessions agent=' + ag + ' 核对（dsh 优先用 agent-mesh 0.3.0+ 原生列表，旧网关回退了解你索引标题/工作区/id），或查任务档案/原会话；带 existingTaskId 时工具会自动沿用任务记录的原会话；无记录时也留在原 agent，确需新会话须显式 newSession:true + cwd 并在消息附总结/目录/已有文档/进度'
    lines.push('- 《' + String(x.title || '').slice(0, 40) + '》（' + x.status + '｜原 agent：' + (x.agent || ag) + '）→ 原 agent 同组最近会话（候选，续接前先核对是否为原会话）：' + hint)
  }
  lines.push('', '【派活规则 · 必须遵守】',
    '- 【续接优先·最高】同一条任务/项目必须回【原负责 agent 的原会话】续接：优先用上面「任务归口」里给的原会话候选 id（核对标题/档案出处，确认是原会话；opencode 也可 action=sessions 查，dsh 优先用 agent-mesh 0.3.0+ 原生列表，旧网关回退了解你索引），再 action=send 带上 session 让它接着干；带 existingTaskId 时工具会自动沿用任务记录的原会话（dispatchSession/sessionId/sessionIds/sessionKeys），无需手抄。传错 session 或改派给别的 agent 会被工具拒绝。**不得因为“是开发类”就改派 opencode 或其他 agent**——上下文、文档、历史都在原 agent 原会话里，改派会导致项目管理混乱和目标偏移。',
    '- 只有原会话确实过长/不可用，或老板明确要求换人时才换方式；原会话过长时也**仍留在原 agent**：必须显式传 newSession:true + cwd，在 message 里写清任务总结、项目目录、已有文档/进度和验收，让新会话接续；**dsh 不带 session 默认拒绝（会新建 headless 会话），同一任务也不能改派其他 agent**。不要把同一项目改派给别的 agent。',
    '- 新任务（没有原归口）才按「用来干什么」选人：规划/只读审查给 game-plan（或 explore），实施/改码给 game-build，批量资产给 general；用 dazongguan_dispatch send 派，不要自己（DSH）硬做。',
    '- send 用法：{action:"send", agent:"opencode", message:"完整任务说明（含项目目录 / 文件 / 目标 / 验收）", cwd?, session?, existingTaskId?, newSession?}；带 session 或带 existingTaskId（工具自动沿用原会话）= 续接；不带 session = 新建会话（dsh 默认拒绝，必须显式 newSession:true + cwd 且仅原会话过长/不可用）；工具回复会明确写「续接原会话 X」还是「⚠ 新建会话（不是续接）」。',
    '- 忙闲里显示「进行中」的 agent 别重复派同一件事；要让它接着干，用 {action:"sessions", agent:"…"} 拿 session id 再带 session send。',
    '- 派完先向老板简短汇报「已派给 XXX（taskId，续接原会话/新建会话）」；用 {action:"status", taskId:"…"} 查进度。只有老板点名让你自己做、或只是回答问题 / 汇总时，才自己动手。')
  return lines.join('\n')
}

// 派活结果兜底：mesh opencode 适配器 result.text 为空时，从 opencode DB 取该会话最后一条 assistant 文本
export async function opencodeLastReplyText(sessionId) {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db'), { readOnly: true })
    try {
      const rows = db.prepare("select m.seq, p.data from session_message m join session_part p on p.message_id = m.id where m.session_id = ? and m.type = 'assistant' and p.type = 'text' order by m.seq desc limit 8").all(String(sessionId || ''))
      for (const r of rows) {
        try { const d = JSON.parse(r.data); if (d && typeof d.text === 'string' && d.text.trim()) return d.text.trim() } catch {}
      }
    } finally { db.close() }
  } catch {}
  return ''
}
