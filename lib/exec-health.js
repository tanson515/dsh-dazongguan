// 真实执行健康：读大总管会话日志的 turn/end 结果 + 审计里的调度/失败计数。
// 目的：自评不能只看「触发器跑了多少次」，必须引用真实的成功/失败轮次与失败原因。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findDshSessionLogFile, readDshLogText } from './dsh-session-log.js'

export const EXEC_HEALTH_WINDOW_MS = 72 * 3600000

function pad(n) { return String(n).padStart(2, '0') }
export function localDateKeyOf(ts) { const d = new Date(Number(ts) || 0); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
function fmt(ts) { if (!ts) return '—'; const d = new Date(ts); return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` }
function clip(s, n = 160) { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x }

function errorTextOf(reason) {
  const e = reason?.error || reason?.failure || reason
  const parts = []
  if (e?.code && e.code !== 'ERROR') parts.push(String(e.code))
  if (e?.message) parts.push(String(e.message))
  else if (typeof e === 'string') parts.push(e)
  return clip(parts.join('：'), 180)
}

export function summarizeTurnLog(text, { now = Date.now(), sinceMs = 0 } = {}) {
  const byDay = {}
  let total = 0, completed = 0, failed = 0, other = 0, lastFailure = null, lastTurnAt = 0
  const errors = {}
  let lineNo = 0, badLines = 0
  for (const line of String(text || '').split(/\r?\n/)) {
    lineNo += 1
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { badLines += 1; continue }
    if (o?.type !== 'turn/end') continue
    const at = Number(o.time ?? o.timestamp) || 0
    if (at && at < sinceMs) continue
    const kind = String(o.data?.reason?.kind || 'unknown')
    const day = at ? localDateKeyOf(at) : 'unknown'
    const b = byDay[day] || (byDay[day] = { total: 0, completed: 0, failed: 0, other: 0 })
    b.total += 1; total += 1
    if (kind === 'completed') { b.completed += 1; completed += 1 }
    else if (kind === 'error') { b.failed += 1; failed += 1; const msg = errorTextOf(o.data?.reason); const key = msg || '未知错误'; errors[key] = (errors[key] || 0) + 1; if (!lastFailure || at > lastFailure.at) lastFailure = { at, kind, message: msg } }
    else { b.other += 1; other += 1 }
    if (at > lastTurnAt) lastTurnAt = at
  }
  const failRate = total ? failed / total : 0
  return { total, completed, failed, other, failRate, lastFailure, lastTurnAt, byDay, errors, badLines, lineCount: lineNo - 1 }
}

export function computeExecHealth({ store, now = Date.now(), sessionId = '', dshHome = '', turnLogText = null, sessionLogMissing = false } = {}) {
  const since72 = now - EXEC_HEALTH_WINDOW_MS
  const dayStart = (() => { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() })()
  const today = localDateKeyOf(now)
  let logAvailable = false
  let logPath = ''
  let stats = null
  let logError = ''
  try {
    let text = turnLogText
    if (text == null && !sessionLogMissing) {
      logPath = findDshSessionLogFile(sessionId, { dshHome })
      if (logPath && fs.existsSync(logPath)) text = readDshLogText(logPath)
    }
    if (text != null) { stats = summarizeTurnLog(text, { now, sinceMs: since72 }); logAvailable = true }
    else logError = '找不到大总管会话日志'
  } catch (e) { logError = '读取大总管会话日志失败：' + clip(e?.message || e, 120) }

  // 调度与系统失败审计（最近 72h；只做计数，不输出敏感内容）
  let audits = []
  const AUDIT_LIMIT = 12000
  try { audits = store?.loadAudit ? store.loadAudit(12000) : [] } catch { audits = [] }
  const auditTruncated = audits.length >= AUDIT_LIMIT
  const recent = audits.filter((a) => Number(a?.ts) >= since72)
  const todayAudits = recent.filter((a) => Number(a?.ts) >= dayStart)
  const triggerStarts = {}
  for (const a of recent) {
    if (a?.type === 'trigger_start') triggerStarts[a.triggerId || '?'] = (triggerStarts[a.triggerId || '?'] || 0) + 1
  }
  const systemFailTypes = ['maintenance_partial', 'maintenance_failed', 'nightly_reconcile_timeout', 'nightly_reconcile_failed', 'insight_job_error', 'deliver_error', 'progress_sync_error', 'backlog_delivery_failed']
  const sysFail = {}
  for (const a of recent) { if (systemFailTypes.includes(a?.type)) sysFail[a.type] = (sysFail[a.type] || 0) + 1 }
  const sysFailToday = {}
  for (const a of todayAudits) {
    if (a?.type === 'maintenance_partial' || a?.type === 'nightly_reconcile_timeout' || a?.type === 'deliver_error' || a?.type === 'progress_sync_error') sysFailToday[a.type] = (sysFailToday[a.type] || 0) + 1
  }
  const dayStats = stats ? (stats.byDay[today] || { total: 0, completed: 0, failed: 0, other: 0 }) : null
  // 今日失败与 72h 失败分布
  const byDayList = stats ? Object.entries(stats.byDay).sort((a, b) => a[0].localeCompare(b[0])).map(([day, v]) => ({ day, ...v })) : []
  const total = stats ? stats.total : 0
  const failRatePct = stats && total ? Math.round(stats.failRate * 1000) / 10 : 0
  return {
    ok: logAvailable, available: logAvailable, now, since: since72, dayStart, today,
    logPath, logError: logAvailable ? '' : (logError || '无执行记录'),
    turns: stats ? { window: '72h', total, completed: stats.completed, failed: stats.failed, other: stats.other, failRate: stats.failRate, failRatePct, lastFailure: stats.lastFailure, lastTurnAt: stats.lastTurnAt, errors: stats.errors } : null,
    todayTurns: dayStats, byDay: byDayList,
    audit: { triggerStarts, sysFail, sysFailToday, failureAuditsToday: Object.values(sysFailToday).reduce((a, b) => a + b, 0), auditTruncated },
  }
}

export function buildExecHealthBlock(h) {
  const lines = ['【执行健康 · 实测（来自大总管会话日志 turn/end 与审计，不是调度次数）】']
  if (!h || !h.available) {
    lines.push(`执行记录读不到：${h?.logError || '无日志'}。→ 本轮不能自称“运行正常/一直正常”；如实说明执行结果未核实（盲区），只能引用已知的调度或审计事实。`)
    return lines.join('\n')
  }
  const t = h.turns
  lines.push(`最近 72 小时：大总管会话共 ${t.total} 轮，成功 ${t.completed} 轮、失败 ${t.failed} 轮${t.other ? `、其他中断 ${t.other} 轮` : ''}（失败率 ${t.failRatePct}%）。`)
  if (t.failed > 0) {
    const reasons = Object.entries(t.errors || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${clip(k, 90)} ×${v}`).join('；')
    lines.push(`失败原因：${reasons || '未知'}${t.lastFailure ? `；最近一次失败：${fmt(t.lastFailure.at)}（${clip(t.lastFailure.message, 100)}）` : ''}。`)
  }
  const day = h.todayTurns || { total: 0, completed: 0, failed: 0, other: 0 }
  lines.push(`今日（${h.today}）：共 ${day.total} 轮，成功 ${day.completed}、失败 ${day.failed}${day.other ? `、其他中断 ${day.other}` : ''}。`)
  const byDay = (h.byDay || []).map((d) => `${d.day.slice(5)} 成功 ${d.completed}/失败 ${d.failed}${d.other ? `/其他 ${d.other}` : ''}`).join('；')
  if (byDay) lines.push(`按日：${byDay}。`)
  const tr = Object.entries(h.audit?.triggerStarts || {}).map(([k, v]) => `${k} ${v} 次`).join('、')
  lines.push(`调度器最近 72h 触发：${tr || '无记录'}（只代表调度/投递跑了，不能当作大总管执行成功）。`)
  const sys = Object.entries(h.audit?.sysFail || {}).map(([k, v]) => `${k} ${v}`).join('、')
  lines.push(`系统失败审计（72h）：${sys || '无'}。`)
  if (h.audit?.auditTruncated) lines.push('注意：审计读取达到条数上限，更早的调度/失败计数可能不全。')
  lines.push('汇报要求：凡提到“是否正常 / 运行情况”，必须引用上面的真实成功/失败轮次与失败原因；有失败就如实说明发生在哪个时段、可能漏了什么、现在是否恢复，禁止只凭调度次数或“每天都触发了”说“一直正常/三天都正常”。')
  return lines.join('\n')
}
