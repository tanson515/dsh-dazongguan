// 巡检告警辅助（纯函数，便于回归）：
// 1) 任意 agent 连续会话失败聚合（按 agent 分组，短时多次失败合并成一条高优先级告警，绕过逐条 LLM 过滤）
// 2) 已投递但长期未确认的旧事件自动归档（不删除审计，不碰待确认/未送达）
// 3) 关注查看任务超时未回写提醒（避免每天悄悄复用旧任务）
import { createHash } from 'node:crypto'
import { isTaskClosedByArchivedSession } from './archived-sessions.js'

export const AGENT_FAIL_WINDOW_MS = 30 * 60 * 1000
export const AGENT_FAIL_MIN_COUNT = 3
export const AGENT_FAIL_ALERT_COOLDOWN_MS = 30 * 60 * 1000
// 旧名字保留导出（兼容调用方/测试）
export const OPENCODE_FAIL_WINDOW_MS = AGENT_FAIL_WINDOW_MS
export const OPENCODE_FAIL_MIN_COUNT = AGENT_FAIL_MIN_COUNT
export const OPENCODE_FAIL_ALERT_COOLDOWN_MS = AGENT_FAIL_ALERT_COOLDOWN_MS
export const EVENT_AUTO_ARCHIVE_MS = 24 * 60 * 60 * 1000
export const WATCH_CHECK_TIMEOUT_MS = 24 * 60 * 60 * 1000

export const AGENT_LABELS = { opencode: 'opencode', dsh: 'DSH', hermes: 'Hermes', antigravity: 'Antigravity', 'antigravity-desktop': 'Antigravity 桌面', codex: 'Codex', 'workbuddy-desktop': 'WorkBuddy 桌面', workbuddy: 'WorkBuddy CLI' }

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
  const m = String(s || '').match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})/)
  if (!m) return 0
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime()
}

// 任意 agent 的「会话失败」候选：优先看 meta.sessionFailed + meta.agent；兼容旧 opencode 形状（title 前缀 + source）。
function failureInfo(it) {
  if (!it || typeof it !== 'object') return null
  const meta = it.meta && typeof it.meta === 'object' ? it.meta : {}
  if (meta.sessionFailed === true) {
    const agent = String(meta.agent || it.source || 'unknown').toLowerCase()
    return { agent, label: meta.label || AGENT_LABELS[agent] || agent, reason: String(meta.reason || '') }
  }
  const title = String(it.title || '')
  const m = title.match(/^([A-Za-z0-9_-]+)\s*会话(?:失败|异常结束)：/)
  if (!m) return null
  const agent = String(m[1]).toLowerCase()
  // 旧 opencode 扫描项没有 meta，靠 source/标题识别；其他 agent 必须显式标 meta.sessionFailed（避免把普通标题误当失败）
  if (agent !== 'opencode' || (it.source && it.source !== 'opencode')) return null
  return { agent, label: meta.label || AGENT_LABELS[agent] || agent, reason: String(meta.reason || '') }
}

// 任意 agent：近 windowMs 内失败会话（按 createdAt）达到 minCount → 每个 agent 各自聚合成一条无需 LLM 过滤的告警。
// lastAlertAt 可传数字（所有 agent 同一冷却基准）或 {agent: ts} 映射（每 agent 独立冷却）。
export function buildAgentFailureAlerts(items, { now = Date.now(), windowMs = AGENT_FAIL_WINDOW_MS, minCount = AGENT_FAIL_MIN_COUNT, cooldownMs = AGENT_FAIL_ALERT_COOLDOWN_MS, lastAlertAt = 0 } = {}) {
  const byAgent = new Map()
  for (const it of items || []) {
    const info = failureInfo(it)
    if (!info) continue
    let at = Number(it.createdAt) || parseZhTime(it.summary)
    if (!at) continue
    if (at > now + 5 * 60000) at = now
    if (now - at > windowMs) continue
    const meta = it.meta && typeof it.meta === 'object' ? it.meta : {}
    // 计数按“唯一会话”而不是“报错次数”：同一会话在窗口内反复报错多次仍只算 1 个失败会话（保留最新一条）。
    const key = String(meta.sessionId || it.id || info.agent + ':' + it.title + ':' + at)
    if (!byAgent.has(info.agent)) byAgent.set(info.agent, new Map())
    const group = byAgent.get(info.agent)
    const prev = group.get(key)
    if (!prev || at >= prev.at) group.set(key, { id: key, title: String(it.title || ''), summary: String(it.summary || ''), at, label: info.label, reason: info.reason })
  }
  const alerts = []
  const min = Math.max(2, Number(minCount) || AGENT_FAIL_MIN_COUNT)
  for (const [agent, group] of byAgent) {
    const fails = [...group.values()].sort((a, b) => b.at - a.at)
    if (fails.length < min) continue
    const prev = typeof lastAlertAt === 'object' && lastAlertAt ? Number(lastAlertAt[agent]) || 0 : Number(lastAlertAt) || 0
    if (prev && now - prev < cooldownMs) continue
    const ids = fails.map((f) => f.id).sort()
    const sig = sha(agent + '|' + ids.join('|'))
    const label = fails[0].label || AGENT_LABELS[agent] || agent
    const samples = fails.slice(0, 4).map((f) => `· ${clip(f.title.replace(/^[A-Za-z0-9_-]+\s*会话(?:失败|异常结束)：/, ''), 70)}${f.reason ? `【${clip(f.reason, 24)}】` : ''}（${clip(f.summary, 110)}）`).join('\n')
    alerts.push({
      id: 'agent-fail-cluster:' + sig,
      dedupeKey: 'agent-fail-cluster:' + sig,
      kind: 'task',
      title: `${label} 连续会话失败（${fails.length} 个）`,
      summary: `最近 ${Math.round(windowMs / 60000)} 分钟内 ${label} 有 ${fails.length} 个会话失败或异常结束，可能是额度不足、网络/服务异常、模型报错或进程异常退出：\n${samples}${fails.length > 4 ? `\n· …另有 ${fails.length - 4} 个` : ''}\n请核实 ${label} 当前状态与失败原因，决定是否重试相关任务，并视情况向老板说明。`,
      url: '',
      source: label,
      score: 4.8,
      createdAt: now,
      noJudge: true,
      meta: { agent, label, count: fails.length, sessionIds: fails.map((f) => f.id).slice(0, 20), windowMinutes: Math.round(windowMs / 60000), latestAt: fails[0].at },
    })
  }
  alerts.sort((a, b) => (b.meta.count || 0) - (a.meta.count || 0))
  return alerts
}

// 兼容旧调用：只取 opencode 的聚合结果。
export function buildOpencodeFailureAlert(items, opts = {}) {
  return buildAgentFailureAlerts(items, opts).find((a) => a.meta?.agent === 'opencode') || null
}

// 已投递、但仍处于 new 且超过 maxAgeMs 的旧事件：自动归档为 dismissed（保留审计/记录，不删除真正待确认与未送达事件）。
export function pruneDeliveredEvents(events, { now = Date.now(), maxAgeMs = EVENT_AUTO_ARCHIVE_MS, forceIds = null } = {}) {
  const list = Array.isArray(events) ? events : []
  const forced = forceIds instanceof Set ? forceIds : new Set(Array.isArray(forceIds) ? forceIds : [])
  const removed = []
  const kept = []
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const ageBase = Number(e.foundAt || e.createdAt || e.updatedAt || 0)
    const old = ageBase > 0 && now - ageBase > Number(maxAgeMs)
    const baseRemovable = e.status === 'new' && e.delivered === true && !e.deliveryError && (e.action || 'A0') !== 'A0'
    if (baseRemovable && (old || (e.id && forced.has(e.id)))) {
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
    if (!t || t.archived || t.status === 'done' || isTaskClosedByArchivedSession(t)) continue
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
