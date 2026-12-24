// 大总管 runtime sources: DSH schedules and opencode session backlog (v3: 抓取类来源已下线，只保留调度/巡检用扫描)
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'

export function hashId(prefix, key) {
  return `${prefix}:${createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}`
}

export function scanSchedules(now = Date.now()) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const file = path.join(home, 'storages', 'schedule.json')
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const tasks = j?.tables?.tasks || {}
    const out = []
    for (const k of Object.keys(tasks)) {
      const r = tasks[k]?.record
      if (!r?.id) continue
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
        items.push({ id: hashId('oc-failed', `${r.id}:${r.time_updated}`), kind: 'task', title: `opencode 会话失败：${title}`, summary: `目录 ${r.directory || ''} · ${when}`, url: '', source: 'opencode', createdAt: Number(r.time_updated) || now, score: 2.3 })
      } else if (r.idle_outcome == null) {
        items.push({ id: hashId('oc-idle', `${r.id}:${r.time_updated}`), kind: 'task', title: `opencode 会话未收尾：${title}`, summary: `目录 ${r.directory || ''} · ${when}`, url: '', source: 'opencode', createdAt: Number(r.time_updated) || now, score: 2.0 })
      }
    }
    return { ok: true, items, error: '' }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e).slice(0, 120) }
  }
}
