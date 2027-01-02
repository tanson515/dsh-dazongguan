// WorkBuddy 桌面会话只读适配器（2027-01-02）。
// 只读 ~/.workbuddy/workbuddy.db 与 projects/<编码cwd>/<sessionId>.jsonl；不写库、不写日志、不调桥。
// 私有格式变化时按字段存在性/坏行容错降级，失败由调用方记为盲区，不影响其他来源。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const WORKBUDDY_AGENT = 'workbuddy-desktop'
export const WORKBUDDY_CLI_AGENT = 'workbuddy'
export const MIGRATED_HERMES_DB = 'D:/hermes/state.db'

// Hermes 迁移后的真实路径 D:/hermes/state.db 优先于旧 %LOCALAPPDATA% 默认；显式参数与环境变量仍可覆盖。
export function resolveHermesDbPath({ dbPath, env = process.env, home = os.homedir(), migratedDbPath } = {}) {
  if (dbPath) return String(dbPath)
  if (env && env.DZG_HERMES_DB) return String(env.DZG_HERMES_DB)
  const migrated = migratedDbPath || MIGRATED_HERMES_DB
  try { if (fs.existsSync(migrated)) return migrated } catch { /* fall through */ }
  const legacy = path.join((env && env.LOCALAPPDATA) || path.join(home, 'AppData', 'Local'), 'hermes', 'state.db')
  try { if (fs.existsSync(legacy)) return legacy } catch { /* fall through */ }
  return migrated
}

// Hermes 的 SOUL.md 与 state.db 同目录；库路径迁移/环境变量覆盖后身份读取同步生效。
export function resolveHermesSoulPath(opts = {}) {
  return path.join(path.dirname(resolveHermesDbPath(opts)), 'SOUL.md')
}

export function resolveWorkbuddyPaths({ dbPath, projectsRoot, env = process.env, home = os.homedir() } = {}) {
  const base = path.join(home || os.homedir(), '.workbuddy')
  return {
    dbPath: dbPath || (env && env.DZG_WORKBUDDY_DB) || path.join(base, 'workbuddy.db'),
    projectsRoot: projectsRoot || (env && env.DZG_WORKBUDDY_PROJECTS) || path.join(base, 'projects'),
  }
}

function toMs(v) {
  if (v == null || v === '') return 0
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return 0
    return v > 1e12 ? Math.round(v) : Math.round(v * 1000)
  }
  const s = String(v).trim()
  if (/^\d+(?:\.\d+)?$/.test(s)) return toMs(Number(s))
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : 0
}

function cleanInline(s, max = 120) {
  const t = String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

// 面向用户的文本脱敏：只用于写入任务实况/发现摘要的内容，原始数据留在原处且永不外传。
export function redactSensitiveText(text) {
  let s = String(text ?? '')
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [已隐藏]')
  s = s.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[已隐藏]')
  s = s.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g, '[已隐藏]')
  s = s.replace(/([?&](?:access_token|refresh_token|token|api_key|apikey|key|signature|sig)=)[^&#\s]+/gi, '$1[已隐藏]')
  s = s.replace(/(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|authorization|password|passwd|secret|token|密码|密钥|令牌)(\s*[:=：]\s*)(["']?)([^\s"'，。；;,]{4,})/gi, '$1$2$3[已隐藏]')
  return s
}

const INTERNAL_BLOCK_TAGS = ['system-reminder', 'task-notification', 'cb_summary', 'conversation_history_summary']
const VISIBLE_ASSISTANT_TYPES = new Set(['output_text', 'text'])
const VISIBLE_USER_TYPES = new Set(['input_text', 'text'])

export function extractVisibleText(content, role = 'user') {
  const isUser = String(role) === 'user'
  const wanted = isUser ? VISIBLE_USER_TYPES : VISIBLE_ASSISTANT_TYPES
  const parts = []
  const add = (v) => { if (typeof v === 'string' && v.trim()) parts.push(v) }
  if (typeof content === 'string') add(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'string') { add(block); continue }
      if (!block || typeof block !== 'object') continue
      const type = String(block.type || '').toLowerCase()
      if (type && !wanted.has(type)) continue
      add(block.text)
    }
  } else if (content && typeof content === 'object') {
    const type = String(content.type || '').toLowerCase()
    if (!type || wanted.has(type)) add(content.text)
  }
  let text = parts.join('\n')
  if (!text.trim()) return ''
  if (isUser) {
    for (const tag of INTERNAL_BLOCK_TAGS) {
      text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '\n')
      text = text.replace(new RegExp(`<${tag}\\b[^>]*\\/>`, 'gi'), '\n')
      text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, 'gi'), '\n')
    }
    const queries = []
    const re = /<user_query\b[^>]*>([\s\S]*?)<\/user_query>/gi
    let m
    while ((m = re.exec(text)) !== null) if (m[1] && m[1].trim()) queries.push(m[1])
    if (queries.length) text = queries.join('\n')
    else text = text.replace(/<\/?user_query\b[^>]*>/gi, '\n')
  }
  text = redactSensitiveText(text).replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return text.length > 4000 ? text.slice(0, 4000) + '…' : text
}

// 测试/验证会话认定必须保守：实测真实任务 is_playground=1，绝不拿该标志当测试。
const TEST_TITLE_RE = /^(?:VERIFY(?:[_\-\s]|$)|TEST[_\-\s:]|E2E[_\-\s:]|ADAPTER[_\-\s:]|WB[_\-\s]?TEST)/i
const TEST_HINT_RE = /(?:验证脚本|返回验证字符串|验证桌面端环境|桥接测试|接口测试|冒烟测试|测试会话|验证会话)/

export function isWorkbuddyTestTitle(title) {
  const s = cleanInline(title, 200)
  if (!s) return false
  return TEST_TITLE_RE.test(s) || TEST_HINT_RE.test(s)
}

function stateOfStatus(status) {
  const s = String(status || '').trim().toLowerCase()
  if (s === 'completed' || s === 'done') return { outcome: 'done', stateHint: 'done' }
  if (s === 'failed' || s === 'error') return { outcome: 'failed', stateHint: 'failed' }
  if (['working', 'active', 'pending', 'running'].includes(s)) return { outcome: '', stateHint: 'running' }
  return { outcome: '', stateHint: '' }
}

const jsonlCache = new Map()
const MAX_CACHED_LOGS = 64

function parseJsonlLog(file) {
  let st
  try { st = fs.statSync(file) } catch { return { exists: false, messages: [], eventCount: 0, parseErrors: 0, lastEventAt: 0 } }
  const hit = jsonlCache.get(file)
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.parsed
  const parsed = { exists: true, messages: [], eventCount: 0, parseErrors: 0, lastEventAt: 0 }
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch { return { exists: true, messages: [], eventCount: 0, parseErrors: 1, lastEventAt: 0 } }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { parsed.parseErrors += 1; continue }
    if (!o || typeof o !== 'object') continue
    parsed.eventCount += 1
    const ts = toMs(o.timestamp)
    if (ts > parsed.lastEventAt) parsed.lastEventAt = ts
    if (o.type !== 'message') continue
    const role = String(o.role || o.message?.role || '').toLowerCase()
    if (role !== 'user' && role !== 'assistant') continue
    const text = extractVisibleText(o.content ?? o.message?.content, role)
    if (!text) continue
    parsed.messages.push({ role, text, timestamp: ts })
  }
  jsonlCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, parsed })
  if (jsonlCache.size > MAX_CACHED_LOGS) {
    const first = jsonlCache.keys().next().value
    if (first !== undefined) jsonlCache.delete(first)
  }
  return parsed
}

function buildProjectLogIndex(projectsRoot) {
  const index = new Map()
  let dirs = []
  try { dirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return index }
  for (const d of dirs) {
    let names = []
    try { names = fs.readdirSync(path.join(projectsRoot, d.name)) } catch { continue }
    for (const name of names) if (name.endsWith('.jsonl')) index.set(name.slice(0, -6), path.join(projectsRoot, d.name, name))
  }
  return index
}

// 只读扫描 WorkBuddy 桌面会话；返回 makeSession 所需的原始字段和跳过统计。数据库/表不可用时抛错，由调用方记盲区。
export async function scanWorkbuddySessions({ days = 7, now = Date.now(), since = 0, dbPath, projectsRoot } = {}) {
  const paths = resolveWorkbuddyPaths({ dbPath, projectsRoot })
  const stats = {
    dbPath: paths.dbPath, projectsRoot: paths.projectsRoot, exists: false, rows: 0, read: 0,
    skipped: { archived: 0, deleted: 0, automation: 0, test: 0, empty: 0, noLog: 0 },
    parseErrors: 0, missingLog: 0, error: '',
  }
  if (!fs.existsSync(paths.dbPath)) {
    stats.error = '数据库不存在'
    return { sessions: [], stats }
  }
  let DatabaseSync
  try { ({ DatabaseSync } = await ensureSqlite()) } catch (e) { stats.error = 'SQLite 不可用：' + String(e?.message || e).slice(0, 100); return { sessions: [], stats } }
  let db = null
  const out = []
  try {
    db = new DatabaseSync(paths.dbPath, { readOnly: true })
    stats.exists = true
    const cols = new Set(db.prepare('pragma table_info(sessions)').all().map((x) => x.name))
    if (!cols.has('id') || !cols.has('status') || !cols.has('created_at') || !cols.has('updated_at')) throw new Error('sessions 表缺少必要字段')
    const sel = ['id', 'status', 'created_at', 'updated_at']
    for (const c of ['cwd', 'title', 'custom_title', 'last_activity_at', 'deleted_at', 'is_background_automation']) if (cols.has(c)) sel.push(c)
    const order = cols.has('last_activity_at') ? 'coalesce(last_activity_at, updated_at)' : 'updated_at'
    const rows = db.prepare(`select ${sel.join(', ')} from sessions order by ${order} desc limit 500`).all()
    stats.rows = rows.length
    const cut = Math.max(now - days * 86400000, Number(since) || 0)
    const logIndex = buildProjectLogIndex(paths.projectsRoot)
    for (const r of rows) {
      const id = String(r.id || '').trim()
      if (!id) continue
      const status = String(r.status || '').trim().toLowerCase()
      if (r.deleted_at != null && r.deleted_at !== '' && r.deleted_at !== 0) { stats.skipped.deleted += 1; continue }
      if (status === 'archived') { stats.skipped.archived += 1; continue }
      if (Number(r.is_background_automation) === 1) { stats.skipped.automation += 1; continue }
      // 按设计：空标题不入列（计入 empty），不伪造会话标题。
      const title = cleanInline(r.custom_title || r.title || '', 140)
      if (!title) { stats.skipped.empty += 1; continue }
      if (isWorkbuddyTestTitle(title)) { stats.skipped.test += 1; continue }
      const createdAt = toMs(r.created_at)
      const updatedAt = toMs(r.last_activity_at) || toMs(r.updated_at) || createdAt
      if (!updatedAt || updatedAt < cut) continue
      const file = logIndex.get(id)
      if (!file) { stats.missingLog += 1; stats.skipped.noLog += 1; continue }
      const parsed = parseJsonlLog(file)
      stats.parseErrors += parsed.parseErrors || 0
      const userTexts = []
      let lastAssistant = ''
      let assistantCount = 0
      let lastUserAt = 0
      let lastAssistantAt = 0
      for (const m of parsed.messages) {
        if (m.role === 'user') {
          userTexts.push(m.text)
          if (m.timestamp > lastUserAt) lastUserAt = m.timestamp
        } else {
          assistantCount += 1
          lastAssistant = m.text
          if (m.timestamp > lastAssistantAt) lastAssistantAt = m.timestamp
        }
      }
      if (!userTexts.length) { stats.skipped.empty += 1; continue }
      // 消息事件没有时间戳时才用 DB 活动时间兜底；有事件时间以事件时间为准。
      if (!lastUserAt) lastUserAt = updatedAt
      if (!lastAssistantAt && assistantCount > 0) lastAssistantAt = updatedAt
      const st = stateOfStatus(status)
      const lastUserText = userTexts[userTexts.length - 1]
      out.push({
        id, title, cwd: String(r.cwd || ''), createdAt, updatedAt,
        status, outcome: st.outcome, stateHint: st.stateHint,
        userTexts, lastAssistant,
        userCount: userTexts.length, assistantCount, eventCount: parsed.eventCount || 0,
        lastUserAt, lastAssistantAt,
        lastUserText, lastAssistantText: lastAssistant,
        lastEventAt: parsed.lastEventAt || 0, parseErrors: parsed.parseErrors || 0,
      })
      stats.read += 1
    }
  } catch (e) {
    stats.error = String(e?.message || e).slice(0, 140)
    return { sessions: [], stats }
  } finally {
    try { if (db) db.close() } catch { /* ignore */ }
  }
  return { sessions: out, stats }
}

export async function ensureSqlite() {
  let mod = globalThis.__dzgSqlite
  if (!mod) {
    try { mod = process.getBuiltinModule?.('node:sqlite') } catch { mod = null }
    if (!mod || typeof mod.DatabaseSync !== 'function') mod = await import('node:sqlite')
  }
  globalThis.__dzgSqlite = mod
  return mod
}

// 归档/删除的 WorkBuddy 会话 id；读取失败容错为空集（与 readDshArchivedIds 一致）。
export async function readWorkbuddyArchivedIds({ dbPath, env } = {}) {
  const paths = resolveWorkbuddyPaths({ dbPath, env })
  const ids = new Set()
  if (!fs.existsSync(paths.dbPath)) return ids
  let db = null
  try {
    const { DatabaseSync } = await ensureSqlite()
    db = new DatabaseSync(paths.dbPath, { readOnly: true })
    const cols = new Set(db.prepare('pragma table_info(sessions)').all().map((x) => x.name))
    if (!cols.has('id') || !cols.has('status')) return ids
    const rows = db.prepare("select id, status from sessions where lower(status) = 'archived'").all()
    for (const r of rows) if (r.id) ids.add(String(r.id))
    if (cols.has('deleted_at')) {
      const del = db.prepare('select id from sessions where deleted_at is not null and deleted_at != \'\' and deleted_at != 0').all()
      for (const r of del) if (r.id) ids.add(String(r.id))
    }
  } catch { /* tolerate */ } finally { try { if (db) db.close() } catch { /* ignore */ } }
  return ids
}

// 只读 WorkBuddy 定时提醒：只取启用中的名称/状态/时间，不读取 prompt、不写回。
export async function readWorkbuddyAutomations({ dbPath, env } = {}) {
  const paths = resolveWorkbuddyPaths({ dbPath, env })
  const out = { ok: false, path: paths.dbPath, items: [], error: '' }
  if (!fs.existsSync(paths.dbPath)) { out.error = '数据库不存在'; return out }
  let db = null
  try {
    const { DatabaseSync } = await ensureSqlite()
    db = new DatabaseSync(paths.dbPath, { readOnly: true })
    const cols = new Set(db.prepare('pragma table_info(automations)').all().map((x) => x.name))
    if (!cols.has('name') || !cols.has('status')) { out.error = 'automations 表结构不支持'; return out }
    const sel = ['name', 'status']
    for (const c of ['id', 'next_run_at', 'last_run_at', 'rrule', 'deleted_at']) if (cols.has(c)) sel.push(c)
    const order = cols.has('next_run_at') ? ' order by next_run_at asc' : ''
    const rows = db.prepare(`select ${sel.join(', ')} from automations where upper(status) = 'ACTIVE'${order}`).all()
    out.ok = true
    out.items = rows
      .filter((r) => !(cols.has('deleted_at') && r.deleted_at != null && r.deleted_at !== '' && r.deleted_at !== 0))
      .map((r) => ({
        id: String(r.id || ''), name: cleanInline(r.name, 80) || '(未命名提醒)', status: 'ACTIVE',
        nextRunAt: toMs(r.next_run_at), lastRunAt: toMs(r.last_run_at), rrule: String(r.rrule || ''),
      }))
  } catch (e) {
    out.error = String(e?.message || e).slice(0, 140)
  } finally { try { if (db) db.close() } catch { /* ignore */ } }
  return out
}

function fmtTime(ms) {
  if (!ms) return '未知'
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return '未知' }
}

export function workbuddyAutomationLines(a) {
  if (!a || !a.ok) return [`WorkBuddy 定时提醒（只读）：读取不可用（${cleanInline(a?.error || '未知原因', 100)}）`]
  if (!a.items.length) return ['WorkBuddy 定时提醒（只读）：无启用中的提醒']
  return [
    `WorkBuddy 定时提醒（只读，不修改、不混入 DSH 日程）：${a.items.length} 条启用中`,
    ...a.items.map((it) => `- ${it.name}｜启用中｜下次 ${fmtTime(it.nextRunAt)}`),
  ]
}

export function workbuddyAutomationSummary(a) {
  if (!a || !a.ok) return `WorkBuddy 定时提醒读取不可用（${cleanInline(a?.error || '未知原因', 80)}）`
  if (!a.items.length) return 'WorkBuddy 定时提醒 0 条启用中'
  return `WorkBuddy 定时提醒（只读）${a.items.length} 条启用中：${a.items.map((it) => `${it.name}（启用中，下次 ${fmtTime(it.nextRunAt)}）`).join('、')}`
}
