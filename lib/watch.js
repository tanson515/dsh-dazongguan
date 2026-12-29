// 外部「关注」清单的纯函数：配置规范化、频率到期判断、建议标题相似度。
// 这一层不碰 store / 网络；引擎、RPC 工具共用。
import { createHash } from 'node:crypto'

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}
const sha = (s, n = 10) => createHash('sha1').update(String(s)).digest('hex').slice(0, n)

export const WATCH_FREQ_LABEL = { hourly: '每小时', daily: '每天', weekly: '每周' }
const WEEKDAY = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' }

export function sanitizeWatch(input, prev = {}) {
  const x = input && typeof input === 'object' ? input : {}
  const p = prev && typeof prev === 'object' ? prev : {}
  const pick = (k, fallback) => (x[k] !== undefined ? x[k] : (p[k] !== undefined ? p[k] : fallback))
  const keep = (k, fallback) => (p[k] !== undefined && p[k] !== null ? p[k] : fallback)

  const topic = clip(x.topic !== undefined ? x.topic : (p.topic || ''), 120)
  const sources = clip(x.sources !== undefined ? x.sources : (p.sources || ''), 600)
  const condition = clip(x.condition !== undefined ? x.condition : (p.condition || ''), 400) || '出现值得老板知道的实质新变化时'
  const freq = pick('frequency', 'daily')
  const frequency = ['hourly', 'daily', 'weekly'].includes(freq) ? freq : 'daily'
  let at = String(pick('at', '09:00') || '09:00').trim()
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(at)) at = '09:00'
  const [ah, am] = at.split(':')
  at = `${ah.padStart(2, '0')}:${am}`
  const weekday = Math.min(7, Math.max(1, Math.round(Number(pick('weekday', 1)) || 1)))
  const agent = clip(pick('agent', ''), 40)
  const enabled = x.enabled !== undefined ? x.enabled !== false : (p.enabled !== undefined ? p.enabled !== false : true)
  const originIn = pick('origin', 'chat')
  const origin = ['insight', 'chat', 'panel', 'manual'].includes(originIn) ? originIn : 'chat'
  const evidence = clip(pick('evidence', ''), 500)
  const id = p.id || (x.id && /^w:[\w-]+$/.test(String(x.id)) ? String(x.id) : 'w:' + sha((topic || '') + '|' + (sources || '') + '|' + Date.now() + '|' + Math.random(), 10))

  return {
    id, topic, sources, condition, frequency, at, weekday, agent, enabled, origin, evidence,
    createdAt: Number(p.createdAt) || Date.now(),
    updatedAt: Date.now(),
    lastCheckedAt: Number(keep('lastCheckedAt', 0)) || 0,
    lastQueuedAt: Number(keep('lastQueuedAt', 0)) || 0,
    lastResult: String(keep('lastResult', '') || '').slice(0, 600),
    lastResultAt: Number(keep('lastResultAt', 0)) || 0,
    lastError: String(keep('lastError', '') || '').slice(0, 240),
    failCount: Number(keep('failCount', 0)) || 0,
    failedNotified: keep('failedNotified', false) === true,
    lastTaskId: String(keep('lastTaskId', '') || ''),
    lastWorthTelling: keep('lastWorthTelling', false) === true,
    lastWorthDoing: keep('lastWorthDoing', false) === true,
    lastRelatedTaskIds: Array.isArray(keep('lastRelatedTaskIds', [])) ? keep('lastRelatedTaskIds', []).slice(0, 6).map(String) : [],
    // 与 DSH 日程（schedule.json）的同主题对账：只读关联元数据，不写回 DSH。
    dshScheduleId: String(keep('dshScheduleId', '') || ''),
    dshScheduleTitle: clip(keep('dshScheduleTitle', '') || '', 160),
    dshScheduleSyncedAt: Number(keep('dshScheduleSyncedAt', 0)) || 0,
    scheduleSync: keep('scheduleSync', null) && typeof keep('scheduleSync', null) === 'object' ? keep('scheduleSync', null) : null,
  }
}

export function watchFrequencyLabel(w) {
  const f = w?.frequency
  if (f === 'hourly') return '约每小时（每次心跳）'
  if (f === 'weekly') return `每${WEEKDAY[w?.weekday] || '周一'} ${w?.at || '09:00'}`
  return `每天 ${w?.at || '09:00'}`
}

// 最近一次应该查看的时刻（每天固定时间 / 每周几固定时间）；hourly 不适用。
export function lastScheduledAt(w, now = Date.now()) {
  if (!w || (w.frequency !== 'daily' && w.frequency !== 'weekly')) return 0
  const [hh, mm] = String(w.at || '09:00').split(':').map(Number)
  const h = Number.isFinite(hh) ? hh : 9
  const m = Number.isFinite(mm) ? mm : 0
  const d = new Date(now)
  const y = d.getFullYear(), mo = d.getMonth(), da = d.getDate()
  if (w.frequency === 'daily') {
    let t = new Date(y, mo, da, h, m, 0, 0).getTime()
    if (t > now) t = new Date(y, mo, da - 1, h, m, 0, 0).getTime()
    return t
  }
  const target = Math.min(7, Math.max(1, Number(w.weekday) || 1))
  const jsDay = new Date(y, mo, da).getDay() || 7 // 1..7, 7=周日
  const diff = (jsDay - target + 7) % 7
  let t = new Date(y, mo, da - diff, h, m, 0, 0).getTime()
  if (t > now) t = new Date(y, mo, da - diff - 7, h, m, 0, 0).getTime()
  return t
}

// 到点没有？新建的项从创建时刻起算；排队/查看后以较晚者为准，避免同一周期重复生成查看任务。
export function isWatchDue(w, now = Date.now()) {
  if (!w || w.enabled === false || !String(w.topic || '').trim()) return false
  const anchor = Math.max(Number(w.lastCheckedAt) || 0, Number(w.lastQueuedAt) || 0, Number(w.createdAt) || 0)
  if (w.frequency === 'hourly') return now - anchor >= 3600000
  return lastScheduledAt(w, now) > anchor
}

function bigrams(s) {
  const t = String(s || '').toLowerCase().replace(/[\s，。；：、,.!?！？「」『』《》()（）\[\]—\-_:：/\\]+/g, '')
  const g = new Set()
  for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2))
  return g
}

// 建议/关注项标题相似度（0..1）；用于去重，不用来判对错。
export function proposalSim(a, b) {
  const A = bigrams(a), B = bigrams(b)
  if (!A.size || !B.size) return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase() ? 1 : 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / (A.size + B.size - inter)
}
