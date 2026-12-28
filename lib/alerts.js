// 巡检告警辅助（纯函数，便于回归）：
// 1) opencode 连续会话失败聚合（短时多次失败合并成一条高优先级告警，绕过逐条 LLM 过滤）
// 2) 已投递但长期未确认的旧事件自动归档（不删除审计，不碰待确认/未送达）
// 3) 关注查看任务超时未回写提醒（避免每天悄悄复用旧任务）
import { createHash } from 'node:crypto'

export const OPENCODE_FAIL_WINDOW_MS = 30 * 60 * 1000
export const OPENCODE_FAIL_MIN_COUNT = 3
export const OPENCODE_FAIL_ALERT_COOLDOWN_MS = 30 * 60 * 1000
export const EVENT_AUTO_ARCHIVE_MS = 24 * 60 * 60 * 1000
export const WATCH_CHECK_TIMEOUT_MS = 24 * 60 * 60 * 1000

function sha(s, n = 12) {
  return createHash('sha1').update(String(s)).digest('hex').slice(0, n)
}
function clip(s, n = 200) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}
function fmtTime(ts) {
  try { return new Date(Number(ts) || 0).toLocaleString('zh-CN', { hour12: false }) } catch { return '' }
}
function parseZhTime(s) {
  // 从 "目录 X · 2026/12/27 01:14:17" 提取时间；失败返回 0
  const m = String(s || '').match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})/)
  if (!m) return 0
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime()
}

// opencode 近 windowMs 内失败会话（按 createdAt）达到 minCount → 聚合成一条无需 LLM 过滤的告警；冷却期内不重复。
export function buildOpencodeFailureAlert(items, { now = Date.now(), windowMs = OPENCODE_FAIL_WINDOW_MS, minCount = OPENCODE_FAIL_MIN_COUNT, cooldownMs = OPENCODE_FAIL_ALERT_COOLDOWN_MS, lastAlertAt = 0 } = {}) {
  if (lastAlertAt && now - Number(lastAlertAt) < cooldownMs) return null
  const seen = new Map()
  for (const it of items || []) {
    if (!it || it.source !== 'opencode') continue
    const title = String(it.title || '')
    if (!title.startsWith('opencode 会话失败：')) continue
    // createdAt 缺省尝试从 summary 的时间回推；早于窗口的旧失败不计入连续告警，避免历史失败反复报。
    let at = Number(it.createdAt) || parseZhTime(it.summary)
    if (!at) continue
    if (at > now + 5 * 60000) at = now
    if (now - at > windowMs) continue
    const key = String(it.id || title)
    if (!seen.has(key)) seen.set(key, { id: key, title, summary: String(it.summary || ''), at })
  }
  const fails = [...seen.values()].sort((a, b) => b.at - a.at)
  if (fails.length < Math.max(2, Number(minCount) || OPENCODE_FAIL_MIN_COUNT)) return null
  const ids = fails.map((f) => f.id).sort()
  const sig = sha(ids.join('|'))
  const samples = fails.slice(0, 4).map((f) => `· ${clip(f.title.replace(/^opencode 会话失败：/, ''), 70)}（${clip(f.summary, 110)}）`).join('\n')
  return {
    id: 'oc-fail-cluster:' + sig,
    dedupeKey: 'oc-fail-cluster:' + sig,
    kind: 'task',
    title: `opencode 连续会话失败（${fails.length} 个）`,
    summary: `最近 ${Math.round(windowMs / 60000)} 分钟内 ${fails.length} 个 opencode 会话失败，可能是额度不足、网络/服务异常或账号问题：\n${samples}${fails.length > 4 ? `\n· …另有 ${fails.length - 4} 个` : ''}\n请核实 opencode 当前状态与失败原因，决定是否重试相关任务，并视情况向老板说明。`,
    url: '',
    source: 'opencode',
    score: 4.8,
    createdAt: now,
    noJudge: true,
    meta: { count: fails.length, sessionIds: fails.map((f) => f.id).slice(0, 20), windowMinutes: Math.round(windowMs / 60000), latestAt: fails[0].at },
  }
}

// 已投递、但仍处于 new 且超过 maxAgeMs 的旧事件：自动归档为 dismissed（保留审计/记录，不删除真正待确认与未送达事件）。
export function pruneDeliveredEvents(events, { now = Date.now(), maxAgeMs = EVENT_AUTO_ARCHIVE_MS } = {}) {
  const list = Array.isArray(events) ? events : []
  const removed = []
  const kept = []
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const ageBase = Number(e.foundAt || e.createdAt || e.updatedAt || 0)
    const old = ageBase > 0 && now - ageBase > Number(maxAgeMs)
    if (e.status === 'new' && e.delivered === true && !e.deliveryError && old && (e.action || 'A0') !== 'A0') {
      removed.push(e)
      continue
    }
    kept.push(e)
  }
  return { events: kept, removed, removedIds: removed.map((e) => e.id).filter(Boolean) }
}

// 关注查看任务超时未回写：已生成 task-watch 任务超过 timeoutMs，仍 doing/未归档，且关注项在该任务创建后没有 record（lastCheckedAt 不晚于任务创建时间）→ 提醒一次。
export function buildWatchTimeoutAlerts(tasks, watches, { now = Date.now(), timeoutMs = WATCH_CHECK_TIMEOUT_MS, limit = 5 } = {}) {
  const byId = new Map((watches || []).filter(Boolean).map((w) => [w.id, w]))
  const out = []
  for (const t of tasks || []) {
    if (!t || t.archived || t.status === 'done') continue
    if (t.source !== 'watch-check' || !t.watchId) continue
    if (t.watchTimeoutNotifiedAt) continue
    const w = byId.get(t.watchId)
    if (!w) continue
    const createdAt = Number(t.createdAt) || Number(t.updatedAt) || 0
    if (!createdAt || now - createdAt < timeoutMs) continue
    // 关注项在任务创建后已回写过（可能大总管记录成功但任务未归档）：不算漏回写，跳过提醒（由队列复用逻辑自行修复）
    if (Number(w.lastCheckedAt) && Number(w.lastCheckedAt) > createdAt) continue
    const ageH = Math.round((now - createdAt) / 3600000)
    const lastAt = Number(w.lastQueuedAt) || createdAt
    const id = 'watch-timeout:' + (t.id || t.watchId)
    out.push({
      id,
      eventId: 'ev-watch-timeout:' + sha(id),
      dedupeKey: id,
      taskId: t.id,
      watchId: t.watchId,
      kind: 'task',
      title: '关注查看超时未回写：' + clip(w.topic || t.title || t.watchId, 60),
      summary: `查看任务「${clip(t.title || t.watchId, 60)}」在 ${fmtTime(createdAt)} 生成，已超过 ${ageH} 小时仍未回写结果（最近一次到点 ${fmtTime(lastAt)}）。可能是大总管没有执行查看，或执行后漏调 dazongguan_watch action=record。请核实并补看/回写，或在关注页调整该关注；避免只复用旧任务而不产出结果。`,
      url: '',
      source: '关注',
      score: 3.8,
      createdAt: now,
      noJudge: true,
      meta: { taskId: t.id, watchId: t.watchId, ageHours: ageH },
    })
  }
  out.sort((a, b) => (b.meta?.ageHours || 0) - (a.meta?.ageHours || 0))
  return out.slice(0, Math.max(0, Number(limit) || 5))
}
