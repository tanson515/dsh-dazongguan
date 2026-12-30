// 大总管 runtime sources: DSH schedules and opencode session backlog (v3: 抓取类来源已下线，只保留调度/巡检用扫描)
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { readDshLogText, parseDshSessionLog } from './dsh-session-log.js'

export function hashId(prefix, key) {
  return `${prefix}:${createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}`
}

// 一次性/重复日程判定：只有带 FREQ 且不是 COUNT=1 的 RRULE 才算重复；一次性日程执行结束后 DSH 仍会把 record 留在 schedule.json。
export function isRecurringSchedule(record) {
  const rr = String(record?.rrule || '')
  if (!/(?:^|\n)\s*RRULE\s*:[^\n]*FREQ\s*=/i.test(rr)) return false
  return !/COUNT\s*=\s*1\b/i.test(rr)
}

const TERMINAL_SCHEDULE_STATUS = new Set(['ended', 'completed', 'complete', 'done', 'finished', 'cancelled', 'canceled', 'delivered', 'sent', 'archived'])

export function isTerminalScheduleStatus(status) {
  return TERMINAL_SCHEDULE_STATUS.has(String(status || '').trim().toLowerCase())
}

// 检查 wrapper.lastDelivery / deliveryHistory 是否记录了该次 occurrence 的送达；同一次性的执行记录匹配 scheduledAt（无则看 deliveredAt 不早于计划时间）。
export function scheduleDeliveredForOccurrence(wrapper, scheduledAt) {
  const occ = Date.parse(String(scheduledAt || ''))
  const hist = wrapper?.deliveryHistory
  const records = Array.isArray(hist?.records) ? hist.records : (Array.isArray(hist) ? hist : [])
  for (const d of [wrapper?.lastDelivery, ...records]) {
    if (!d || typeof d !== 'object') continue
    const deliveredAt = d.deliveredAt || d.delivered || d.deliveryAt || d.at
    if (!deliveredAt && !d.messageId) continue
    const ds = Date.parse(String(d.scheduledAt || ''))
    if (Number.isFinite(occ) && Number.isFinite(ds) && Math.abs(ds - occ) > 60000) continue
    const dt = Date.parse(String(deliveredAt || ''))
    if (Number.isFinite(occ) && Number.isFinite(dt) && dt < occ - 5 * 60000) continue
    return true
  }
  return false
}

// 一次性日程已结束或已送达该次 occurrence：不再生成过期/即将执行提醒；重复日程不走这里（保持原逻辑）。
export function completedOneTimeSchedule(wrapper, record) {
  if (!record || isRecurringSchedule(record)) return false
  return isTerminalScheduleStatus(wrapper?.status) || scheduleDeliveredForOccurrence(wrapper, record.scheduledAt)
}

export function scanSchedules(now = Date.now()) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const file = path.join(home, 'storages', 'schedule.json')
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const tasks = j?.tables?.tasks || {}
    const out = []
    for (const k of Object.keys(tasks)) {
      const wrapper = tasks[k] && typeof tasks[k] === 'object' ? tasks[k] : {}
      const r = wrapper.record
      if (!r?.id) continue
      if (completedOneTimeSchedule(wrapper, r)) continue
      const at = Date.parse(r.scheduledAt)
      if (!Number.isFinite(at)) continue
      const diff = at - now
      if (diff < -15 * 60000) {
        out.push({ id: hashId('sched-overdue', `${r.id}:${r.scheduledAt}`), kind: 'task', title: `定时任务已过期：${r.title || r.id}`, summary: `原定 ${new Date(at).toLocaleString('zh-CN')}，可能没跑。`, url: '', source: 'DSH 定时任务', createdAt: now, score: 2.4 })
      } else if (diff > 0 && diff <= 60 * 60000) {
        out.push({ id: hashId('sched-soon', `${r.id}:${r.scheduledAt}`), kind: 'task', title: `定时任务即将执行：${r.title || r.id}`, summary: `预计 ${new Date(at).toLocaleString('zh-CN')}（约 ${Math.max(1, Math.round(diff / 60000))} 分钟后）`, url: '', source: 'DSH 定时任务', createdAt: now, score: 2.0 })
      }
    }
    return out
  } catch { return [] }
}

// opencode sessions (SQLite) — failed / unfinished sessions in the last N days.
export async function scanOpencodeSessions(now = Date.now(), days = 7) {
  const dbPath = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db')
  if (!fs.existsSync(dbPath)) return { ok: false, items: [], error: 'opencode.db not found' }
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const since = now - days * 86400000
    const rows = db.prepare('select id, title, directory, time_updated, idle_outcome from session_v2 where time_archived is null and time_updated > ? order by time_updated desc limit 200').all(since)
    db.close()
    const items = []
    for (const r of rows) {
      const title = String(r.title || r.id || '').slice(0, 80)
      const when = new Date(Number(r.time_updated) || now).toLocaleString('zh-CN')
      if (r.idle_outcome === 'failed') {
        items.push({ id: hashId('oc-failed', `${r.id}:${r.time_updated}`), kind: 'task', title: `opencode 会话失败：${title}`, summary: `目录 ${r.directory || ''} · ${when}`, url: '', source: 'opencode', createdAt: Number(r.time_updated) || now, score: 2.3, meta: { sessionFailed: true, agent: 'opencode', sessionId: String(r.id), reason: 'idle_outcome=failed' } })
      } else if (r.idle_outcome == null) {
        items.push({ id: hashId('oc-idle', `${r.id}:${r.time_updated}`), kind: 'task', title: `opencode 会话未收尾：${title}`, summary: `目录 ${r.directory || ''} · ${when}`, url: '', source: 'opencode', createdAt: Number(r.time_updated) || now, score: 2.0 })
      }
    }
    return { ok: true, items, error: '' }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e).slice(0, 120) }
  }
}

function clip(s, n = 200) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

// ── 任意 agent 的会话失败扫描：统一产出 {meta:{sessionFailed:true,agent,reason}}，供 alerts.buildAgentFailureAlerts 按 agent 分组聚合 ──
// DSH：读最近会话日志的最后一个 turn/end，reason.kind === 'error' 视为失败（completed/aborted/max-tokens/blocked 不算失败）。
// 用 mtime+size 缓存每个文件的结果，E6 每 5 分钟只重读有更新的会话日志。
const dshFailCache = new Map()
// 只从日志尾部回找最后一个 turn/end，避免对大型活跃会话日志逐行 JSON.parse（zstd 解压一次，通常只解析最后几行）。
function lastTurnEndEvent(raw) {
  const s = String(raw || '')
  let pos = s.length
  while (pos > 0) {
    const nl = s.lastIndexOf('\n', pos - 1)
    const line = s.slice(nl + 1, pos).trim()
    if (line && line.includes('turn/end')) {
      try { const o = JSON.parse(line); if (o?.type === 'turn/end') return o } catch { /* keep scanning */ }
    }
    if (nl < 0) break
    pos = nl
  }
  return null
}
export function scanDshFailedSessions(now = Date.now(), days = 1, { root } = {}) {
  const base = root || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  const cut = now - days * 86400000
  const items = []
  const seen = new Set()
  try {
    for (const ws of fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      for (const sd of fs.readdirSync(path.join(base, ws.name), { withFileTypes: true }).filter((d) => d.isDirectory())) {
        const dir = path.join(base, ws.name, sd.name)
        let entries = []
        try { entries = fs.readdirSync(dir) } catch { continue }
        const fn = entries.find((n) => n.endsWith('.jsonl.zstd')) || entries.find((n) => n.endsWith('.jsonl'))
        if (!fn) continue
        const file = path.join(dir, fn)
        let st
        try { st = fs.statSync(file) } catch { continue }
        if (st.mtimeMs < cut) continue
        seen.add(file)
        const hit = dshFailCache.get(file)
        let cached = hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size ? hit : null
        if (!cached) {
          let raw = ''; let lastEnd = null
          try { raw = readDshLogText(file); lastEnd = lastTurnEndEvent(raw) } catch { lastEnd = null }
          const kind = String(lastEnd?.data?.reason?.kind || '')
          let item = null
          if (lastEnd && kind === 'error') {
            let meta = {}
            try { meta = parseDshSessionLog(raw).meta || {} } catch { /* header best-effort */ }
            const at = Number(lastEnd.time) || st.mtimeMs
            const sid = meta.id || sd.name
            item = { id: hashId('dsh-failed', `${sid}:${at}`), kind: 'task', title: `DSH 会话失败：${clip(meta.title || sd.name, 80)}`, summary: `目录 ${meta.cwd || ''} · ${new Date(at).toLocaleString('zh-CN', { hour12: false })} · 结束原因 ${kind}`, url: '', source: 'dsh', createdAt: at, score: 2.4, meta: { sessionFailed: true, agent: 'dsh', sessionId: String(sid), reason: kind } }
          }
          cached = { mtimeMs: st.mtimeMs, size: st.size, at: now, item }
          dshFailCache.set(file, cached)
        } else cached.at = now
        if (cached.item) items.push(cached.item)
      }
    }
  } catch { /* missing/unreadable sessions root → no results */ }
  for (const [k, v] of dshFailCache) { if (!seen.has(k) && now - (Number(v.at) || 0) > 2 * 86400000) dshFailCache.delete(k) }
  return items
}

// Hermes：state.db 的 sessions.end_reason 里明确的失败/异常结束原因。生命周期正常关闭（cli_close/agent_close）不算失败。
export function hermesEndFailureKind(endReason) {
  const r = String(endReason || '').toLowerCase()
  if (!r) return ''
  if (/(startup_orphan_reap|ws_orphan_reap|orphan_reap|agent_crash|process_exit)/.test(r)) return 'abnormal_end'
  if (/(fail|failure|error|exception|timeout|crash|overloaded|oom)/.test(r)) return 'failed'
  return ''
}
export async function scanHermesFailedSessions(now = Date.now(), days = 1, { dbPath } = {}) {
  const p = dbPath || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes', 'state.db')
  if (!fs.existsSync(p)) return []
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(p, { readOnly: true })
  try {
    const cutSec = (now - days * 86400000) / 1000
    let rows = []
    try {
      rows = db.prepare('select id,title,display_name,cwd,last_activity_at,ended_at,end_reason from sessions where coalesce(last_activity_at,started_at) > ? and coalesce(archived,0)=0 and coalesce(auto_archived,0)=0 and ended_at is not null and end_reason is not null order by coalesce(last_activity_at,started_at) desc limit 300').all(cutSec)
    } catch { return [] }
    const items = []
    for (const r of rows) {
      if (!hermesEndFailureKind(r.end_reason)) continue
      const at = Math.round((Number(r.last_activity_at) || Number(r.ended_at) || 0) * 1000)
      if (!at) continue
      items.push({ id: hashId('hermes-failed', `${r.id}:${r.ended_at}`), kind: 'task', title: `Hermes 会话失败：${clip(r.title || r.display_name || r.id, 80)}`, summary: `目录 ${r.cwd || ''} · ${new Date(at).toLocaleString('zh-CN', { hour12: false })} · 结束原因 ${r.end_reason}`, url: '', source: 'hermes', createdAt: at, score: 2.4, meta: { sessionFailed: true, agent: 'hermes', sessionId: String(r.id), reason: String(r.end_reason) } })
    }
    return items
  } finally { try { db.close() } catch { /* ignore */ } }
}
