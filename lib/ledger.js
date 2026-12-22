// 工作台账（行为洞察 2.0）
// 读 DSH / opencode / Hermes 三个 agent 的本地会话，把每个会话用 LLM 总结成
// 「这个会话在做什么工作」，再把同一件事的多个会话归并成「工作项」：
// 进行中 / 已完成 / 搁置，给老板一个跨 agent 的工作台账。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'

export const AGENT_LABEL = { dsh: 'DSH', opencode: 'opencode', hermes: 'Hermes' }
export const STATUS_LABEL = { doing: '进行中', done: '已完成', paused: '搁置', blocked: '卡住' }

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}
const when = (ms) => {
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return '' }
}

export function rangeDays(range) {
  if (range === 'all') return 365
  if (range === '14d') return 14
  if (range === '30d') return 30
  return 7
}

function makeSession({ agent, id, title, cwd, createdAt, updatedAt, userTexts, lastAssistant, stateHint }) {
  const arr = Array.isArray(userTexts) ? userTexts.filter(Boolean) : []
  const pick = arr.length <= 2 ? arr : [arr[0], arr[arr.length - 1]]
  return {
    key: `${agent}:${id}`,
    agent, id,
    title: clip(title || '(未命名会话)', 120),
    cwd: cwd || '',
    createdAt: Number(createdAt) || 0,
    updatedAt: Number(updatedAt) || 0,
    userCount: arr.length,
    userTexts: pick.map((t) => clip(t, 260)),
    lastAssistant: clip(lastAssistant, 300),
    stateHint: stateHint || '',
  }
}

// ── DSH：~/.dsh/sessions/<ws>/<session>/session.v4.jsonl.zstd ────────────────
export function readDshWorkSessions({ days = 7, now = Date.now(), root } = {}) {
  const base = root || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  const out = []
  let workspaces = []
  try { workspaces = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return out }
  const since = now - days * 86400000
  for (const ws of workspaces) {
    let sessions = []
    try { sessions = fs.readdirSync(path.join(base, ws.name), { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { continue }
    for (const sd of sessions) {
      const dir = path.join(base, ws.name, sd.name)
      let entries = []
      try { entries = fs.readdirSync(dir) } catch { continue }
      const fn = entries.find((n) => n.endsWith('.jsonl.zstd')) || entries.find((n) => n.endsWith('.jsonl'))
      if (!fn) continue
      const file = path.join(dir, fn)
      let st
      try { st = fs.statSync(file) } catch { continue }
      if (st.mtimeMs < since) continue
      let text
      try {
        const buf = fs.readFileSync(file)
        text = fn.endsWith('.zstd') ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8')
      } catch { continue }
      let id = sd.name, title = '', cwd = '', createdAt = st.mtimeMs
      const userTexts = []
      let lastAssistant = ''
      for (const line of text.split('\n')) {
        if (!line) continue
        let o
        try { o = JSON.parse(line) } catch { continue }
        if (o.type === 'session') { id = o.id || id; cwd = o.cwd || cwd; createdAt = Number(o.createdAt) || createdAt }
        else if (o.type === 'session/title') { if (o.data?.title) title = String(o.data.title) }
        else if (o.type === 'user/message') {
          const k = o.data?.source?.kind
          if (k && k !== 'user') continue
          const parts = Array.isArray(o.data?.content) ? o.data.content : []
          const t = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ').trim()
          if (t) userTexts.push(t)
        } else if (o.type === 'assistant/message') {
          const content = o.data?.message?.content
          if (Array.isArray(content)) {
            const t = content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ').trim()
            if (t) lastAssistant = t
          }
        }
      }
      if (!userTexts.length) continue
      out.push(makeSession({ agent: 'dsh', id, title: title || '(未命名会话)', cwd, createdAt, updatedAt: st.mtimeMs, userTexts, lastAssistant, stateHint: '' }))
    }
  }
  return out
}

// ── opencode：~/.local/share/opencode/opencode.db ────────────────────────────
export async function readOpencodeWorkSessions({ days = 7, now = Date.now(), dbPath } = {}) {
  const p = dbPath || path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db')
  if (!fs.existsSync(p)) return []
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(p, { readOnly: true })
  try {
    const since = now - days * 86400000
    const rows = db.prepare('select id, title, directory, time_created, time_updated, idle_outcome from session_v2 where time_updated > ? and time_archived is null order by time_updated desc limit 400').all(since)
    const out = []
    for (const r of rows) {
      let msgs = []
      try { msgs = db.prepare("select data from session_message where session_id = ? and type = 'user' order by time_created asc").all(r.id) } catch { continue }
      const userTexts = []
      for (const m of msgs) {
        try { const d = JSON.parse(m.data); if (d?.text) userTexts.push(String(d.text)) } catch { /* skip */ }
      }
      if (!userTexts.length) continue
      let lastAssistant = ''
      try {
        const parts = db.prepare("select data from session_part where session_id = ? and type = 'text' order by time_created desc limit 1").all(r.id)
        if (parts.length) { const d = JSON.parse(parts[0].data); lastAssistant = String(d?.text || '') }
      } catch { /* ignore */ }
      const hint = r.idle_outcome === 'succeeded' ? 'done' : r.idle_outcome === 'failed' ? 'failed' : ''
      out.push(makeSession({ agent: 'opencode', id: r.id, title: r.title || '(未命名会话)', cwd: r.directory || '', createdAt: Number(r.time_created) || 0, updatedAt: Number(r.time_updated) || 0, userTexts, lastAssistant, stateHint: hint }))
    }
    return out
  } finally { try { db.close() } catch { /* ignore */ } }
}

// ── Hermes：%LOCALAPPDATA%/hermes/state.db ──────────────────────────────────
export async function readHermesWorkSessions({ days = 7, now = Date.now(), dbPath } = {}) {
  const p = dbPath || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes', 'state.db')
  if (!fs.existsSync(p)) return []
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(p, { readOnly: true })
  try {
    const since = (now - days * 86400000) / 1000
    const rows = db.prepare('select id, title, display_name, cwd, started_at, ended_at, end_reason, last_activity_at from sessions where coalesce(last_activity_at, started_at) > ? order by coalesce(last_activity_at, started_at) desc limit 200').all(since)
    const out = []
    for (const r of rows) {
      let msgs = []
      try { msgs = db.prepare("select content from messages where session_id = ? and role = 'user' order by timestamp asc").all(r.id) } catch { continue }
      const userTexts = msgs.map((m) => String(m.content || '')).filter(Boolean)
      if (!userTexts.length) continue
      let lastAssistant = ''
      try {
        const a = db.prepare("select content from messages where session_id = ? and role = 'assistant' order by timestamp desc limit 1").all(r.id)
        lastAssistant = String(a[0]?.content || '')
      } catch { /* ignore */ }
      const hint = r.ended_at != null ? (r.end_reason === 'cli_close' ? 'done' : '') : ''
      const lastAt = Number(r.last_activity_at ?? r.started_at) || 0
      out.push(makeSession({ agent: 'hermes', id: r.id, title: r.title || r.display_name || '(未命名会话)', cwd: r.cwd || '', createdAt: Math.round((Number(r.started_at) || 0) * 1000), updatedAt: Math.round(lastAt * 1000), userTexts, lastAssistant, stateHint: hint }))
    }
    return out
  } finally { try { db.close() } catch { /* ignore */ } }
}

export async function collectWorkSessions(settings, now = Date.now()) {
  const days = rangeDays(settings?.analysisRange || '7d')
  const errors = {}
  const sessions = []
  try { sessions.push(...readDshWorkSessions({ days, now })) } catch (e) { errors.dsh = String(e?.message || e).slice(0, 120) }
  try { sessions.push(...await readOpencodeWorkSessions({ days, now })) } catch (e) { errors.opencode = String(e?.message || e).slice(0, 120) }
  try { sessions.push(...await readHermesWorkSessions({ days, now })) } catch (e) { errors.hermes = String(e?.message || e).slice(0, 120) }
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return { sessions, errors, days }
}

export function sessionFingerprint(s) {
  return createHash('sha1').update([s.agent, s.id, s.updatedAt, s.userCount, (s.lastAssistant || '').length, s.title].join('|')).digest('hex').slice(0, 12)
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

export function extractJsonArray(text) {
  if (!text) return null
  let t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const a = t.indexOf('['), b = t.lastIndexOf(']')
  if (a < 0 || b <= a) return null
  try { const v = JSON.parse(t.slice(a, b + 1)); return Array.isArray(v) ? v : null } catch { return null }
}

// Models sometimes truncate a long JSON array. Accept both a JSON array and
// JSON Lines (one flat object per line), salvaging every complete object.
export function parseJsonObjects(text) {
  if (!text) return []
  const t = String(text).trim()
  try {
    const v = JSON.parse(t)
    if (Array.isArray(v)) return v.filter((x) => x && typeof x === 'object')
    if (v && typeof v === 'object') return [v]
  } catch { /* fall through */ }
  const out = []
  const re = /\{[^{}]*\}/g
  let m
  while ((m = re.exec(t))) {
    try { const o = JSON.parse(m[0]); if (o && typeof o === 'object') out.push(o) } catch { /* skip fragment */ }
  }
  return out
}

function findBatchSession(batch, key) {
  const k = String(key || '').trim()
  if (!k) return null
  return batch.find((s) => s.key === k || s.id === k || s.key.endsWith(':' + k) || s.id === k.replace(/^[^:]+:/, '')) || null
}

function summaryPrompt(batch) {
  const body = batch.map((s) => [
    `【${s.key}】agent=${s.agent} 标题=${clip(s.title, 90)} 目录=${clip(s.cwd, 120)} 最近=${when(s.updatedAt)} 用户消息数=${s.userCount}`,
    s.userTexts?.length ? `用户说：${s.userTexts.join(' ／ ')}` : '',
    s.lastAssistant ? `助手最后说：${s.lastAssistant}` : '',
    s.stateHint ? `系统状态：${s.stateHint}` : '',
  ].filter(Boolean).join('\n')).join('\n\n')
  return [
    '你是「大总管」的分析层。下面是一批 AI agent 会话的压缩摘要（来自 DSH / opencode / Hermes）。',
    '请逐个判断这个会话实际在做什么工作（看内容，不要只看标题；用户可能是分段/续接的）。',
    '',
    body,
    '',
    '请输出 JSON Lines：每行一个 JSON 对象，对应一个会话（不要数组、不要 markdown 代码块）：',
    '{"key":"<原样 key>","doing":"这个会话在做什么工作（一句话中文，具体）","result":"产出/结果（一句话中文，没有就空字符串）","state":"doing|done|blocked"}',
    'state 规则：done=已有明确结果或已收尾；doing=最近仍在推进/未完成；blocked=卡住/失败/等确认。',
    '只输出 JSON 数组，不要 markdown 代码块。',
  ].join('\n')
}

export async function summarizeSessions({ llm, sessions, cache, batchSize = 8, audit }) {
  let done = 0
  for (let i = 0; i < sessions.length; i += batchSize) {
    const batch = sessions.slice(i, i + batchSize)
    let text = ''
    try {
      const r = await llm.complete(summaryPrompt(batch), { system: '你是严谨的中文分析助手，只输出 JSON。', maxTokens: 3000 })
      text = r.text || ''
    } catch (e) {
      audit?.({ type: 'ledger_summary_error', error: String(e?.message || e).slice(0, 160) })
      break
    }
    const arr = parseJsonObjects(text)
    if (!arr.length) { audit?.({ type: 'ledger_summary_parse_error', preview: String(text).slice(0, 120), len: String(text).length }); continue }
    for (const it of arr) {
      if (!it || !it.key) continue
      const sess = findBatchSession(batch, it.key)
      if (!sess) continue
      cache[it.key] = {
        fp: sessionFingerprint(sess),
        doing: clip(it.doing, 200),
        result: clip(it.result, 200),
        state: ['done', 'doing', 'blocked'].includes(it.state) ? it.state : 'doing',
        updatedAt: sess.updatedAt,
      }
      done += 1
    }
  }
  return done
}

export function buildGroupDigest(groups, cache) {
  return groups.map((g) => {
    const sums = g.sessions.map((s) => cache[s.key]).filter(Boolean)
    const titles = [...new Set(g.sessions.map((s) => s.title).filter(Boolean))].slice(0, 5)
    const doings = [...new Set(sums.map((x) => x.doing).filter(Boolean))].slice(0, 5)
    const st = {}
    for (const x of sums) st[x.state] = (st[x.state] || 0) + 1
    const recent = g.sessions[0]?.updatedAt || 0
    return `[${g.key}] agent=${g.agent} 目录=${g.cwd || '-'} 会话数=${g.sessions.length} 最近=${when(recent)} 状态=${JSON.stringify(st)} 标题=${titles.join(' / ')} 摘要=${doings.join(' / ')}`
  }).join('\n')
}

function mergePrompt(digest) {
  return [
    '你是「大总管」的工作台账分析层。下面是按「agent + 工作目录」分组的会话摘要。',
    '请把这些分组归并成「工作项」——同一件事可能跨多个组（同一个项目在 DSH / opencode / Hermes 都有会话，或不同目录其实是一件事）。',
    '',
    digest,
    '',
    '请输出 JSON Lines：每行一个 JSON 对象，对应一个工作项（不要数组、不要 markdown 代码块）：',
    '{"title":"工作项名称（中文简短）","summary":"这件事是什么、做到哪一步了（1-2 句中文）","status":"doing|done|paused","suggestion":"给老板的下一步建议（一句话中文，可为空字符串）","groups":["<group key>", ...]}',
    '规则：groups 只能原样使用上面方括号里的 group key，每个 group 只能出现在一个工作项里；status：doing=最近还在推进，done=已有结果/已收尾，paused=有段时间没动/搁置；不要编造没出现的工作。',
    '只输出 JSON 数组，不要 markdown 代码块。',
  ].join('\n')
}

function makeItem(it, gkeys, groups, cache) {
  const gs = groups.filter((g) => gkeys.includes(g.key))
  const sess = gs.flatMap((g) => g.sessions)
  const sums = sess.map((s) => cache[s.key]).filter(Boolean)
  let status = ['doing', 'done', 'paused'].includes(it.status) ? it.status : ''
  if (!status) {
    const states = sums.map((x) => x.state)
    status = states.includes('doing') ? 'doing' : (states.includes('blocked') ? 'paused' : (states.length ? 'done' : 'paused'))
  }
  const title = clip(it.title, 80) || '未命名工作'
  return {
    id: 'wi:' + createHash('sha1').update(title).digest('hex').slice(0, 10),
    title,
    summary: clip(it.summary, 400),
    status,
    suggestion: clip(it.suggestion, 200),
    agents: [...new Set(gs.map((g) => g.agent))],
    sessionCount: sess.length,
    recentAt: Math.max(0, ...sess.map((s) => s.updatedAt || 0)),
    groups: gkeys,
    samples: [...new Set(sums.map((x) => x.doing).filter(Boolean))].slice(0, 4),
  }
}

export async function mergeWorkItems({ llm, groups, cache, now = Date.now(), audit }) {
  let arr = null
  if (llm && groups.length) {
    try {
      const r = await llm.complete(mergePrompt(buildGroupDigest(groups, cache)), { system: '你是严谨的中文分析助手，只输出 JSON。', maxTokens: 6000 })
      arr = parseJsonObjects(r.text)
      if (!arr.length) audit?.({ type: 'ledger_merge_parse_error', preview: String(r.text || '').slice(0, 240), len: String(r.text || '').length })
    } catch (e) { audit?.({ type: 'ledger_merge_error', error: String(e?.message || e).slice(0, 160) }) }
  }
  const valid = new Set(groups.map((g) => g.key))
  const used = new Set()
  const items = []
  let accepted = 0
  if (Array.isArray(arr)) {
    for (const it of arr) {
      if (!it || !it.title) continue
      const gs = (Array.isArray(it.groups) ? it.groups : []).filter((k) => valid.has(k) && !used.has(k))
      if (!gs.length) continue
      for (const k of gs) used.add(k)
      items.push(makeItem(it, gs, groups, cache))
      accepted += 1
    }
  }
  for (const g of groups) {
    if (used.has(g.key)) continue
    const sums = g.sessions.map((s) => cache[s.key]).filter(Boolean)
    const doings = [...new Set(sums.map((x) => x.doing).filter(Boolean))]
    const title = path.basename(String(g.cwd || '').replace(/\\/g, '/')) || AGENT_LABEL[g.agent] || g.agent
    items.push(makeItem({ title, summary: doings.slice(0, 2).join('；') || `${g.sessions.length} 个会话（未总结）`, status: '', suggestion: '', groups: [g.key] }, [g.key], groups, cache))
  }
  if (Array.isArray(arr) && arr.length && !accepted) audit?.({ type: 'ledger_merge_unmatched', preview: JSON.stringify(arr[0]).slice(0, 240) })
  return items
}

export async function computeLedger({ llm, settings, prev, sessions, days, now = Date.now(), audit, maxSummaries = 300 }) {
  const cache = { ...((prev && prev.sessions) || {}) }
  const need = []
  for (const s of sessions) {
    const fp = sessionFingerprint(s)
    const c = cache[s.key]
    if (!c || c.fp !== fp) need.push(s)
  }
  let summarized = 0
  if (llm && settings?.llm?.enabled !== false && need.length) {
    summarized = await summarizeSessions({ llm, sessions: need.slice(0, maxSummaries), cache, audit })
  }
  const groups = groupSessions(sessions)
  const items = await mergeWorkItems({ llm, groups, cache, now, audit })
  const agents = {}
  for (const s of sessions) agents[s.agent] = (agents[s.agent] || 0) + 1
  return { generatedAt: now, days, items, agents, sessionCount: sessions.length, summarized, pendingSummaries: Math.max(0, need.length - summarized), sessions: cache }
}

export async function updateLedger({ llm, store, settings, now = Date.now(), audit }) {
  const prev = store.loadLedger ? store.loadLedger() : {}
  const { sessions, errors, days } = await collectWorkSessions(settings, now)
  const ledger = await computeLedger({ llm, settings, prev, sessions, days, now, audit })
  ledger.errors = errors
  ledger.updatedAt = now
  if (store.saveLedger) store.saveLedger(ledger)
  return ledger
}
