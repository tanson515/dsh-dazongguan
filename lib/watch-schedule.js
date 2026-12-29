// 关注项（watches.json）↔ DSH 日程（<DSH_HOME>/storages/schedule.json）对账。
// 只读 DSH 日程，不写 DSH 存储；老板在一个系统停掉/取消后，另一个系统同步停或明确提示。
// 同主题两边都 active：不擅自取消，明确列为重复跟踪并给建议（价格类等由老板决定）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { watchFrequencyLabel } from './watch.js'

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'daily', 'every', 'update', 'check', 'new', 'and', 'how', 'what', 'why', 'www', 'com', 'http', 'https', 'json', 'api', 'dsh', 'agent', 'agents', 'task', 'tasks', 'use', 'using', 'one', 'two', 'all', 'any', 'can', 'not', 'you', 'your', 'are', 'was', 'were', 'has', 'have', 'will', 'into', 'than', 'then', 'them', 'they', 'its', 'our', 'out', 'off', 'per', 'via', 'about'])
// 机器配置/通用词不算“同主题”的辨识词（避免内存关注误配到 Skydive 简报里的机器配置说明）。
const GENERIC_STRONG = new Set(['16gb', '32gb', '8gb', '1tb', '2tb', '4tb', '512gb', 'ddr5', 'ddr4', 'nvme', 'ssd', 'pcie', 'windows', 'linux', 'macos', 'cpu', 'gpu', 'ram', 'memory', 'storage', 'disk', 'file', 'files', 'json', 'html', 'text', 'tools', 'tool', 'search', 'google', 'chrome', 'github', 'python', 'node', 'nodejs', 'today', 'daily', 'report', 'brief', 'briefing', 'news', 'price', 'prices', 'tracking', 'follow', 'monitor', 'watch', 'watchlist', 'timer', 'schedule', 'scheduled', 'cron'])
const STOP_BIGRAMS = new Set(['有没', '没有', '有新', '新进', '进展', '说法', '怎么', '同行', '回应', '是否', '值得', '情况', '出现', '明确', '老板', '今天', '每天', '更新', '继续', '一个', '这个', '那个', '可以', '需要', '什么', '为什么', '如果', '的话', '以及', '相关', '最新', '内容', '问题', '方式', '时间', '数据', '信息', '系统', '电脑', '任务', '同步', '查看', '关注', '话题', '条件', '知道', '告诉', '回复', '报告', '进行', '使用', '开始', '结束', '日报', '每日', '简报', '今日'])
const GENERIC_BIGRAMS = new Set(['项目', '扫描', '开源', '替代', '生成', '跟踪', '每日', '日报', '简报', '任务', '系统', '电脑', '工具', '文件', '工作', '更新', '最新', '进展', '新进'])
const GRACE_MS = 15 * 60000

function clip(s, n = 160) { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x }

export function tokenizeForMatch(text) {
  const t = String(text || '').toLowerCase()
  const strong = [...new Set((t.match(/[a-z0-9][a-z0-9._-]{2,}/g) || []).map((w) => w.replace(/[._-]+$/g, '')).filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !/^\d+$/.test(w)))]
  const bigrams = new Set()
  for (const run of (t.match(/[\u4e00-\u9fff]+/g) || [])) {
    for (let i = 0; i < run.length - 1; i++) bigrams.add(run.slice(i, i + 2))
  }
  return { strong, bigrams }
}

export function matchWatchSchedule(watch, schedule) {
  // 只用关注主题（topic）判断同主题；来源/条件里的京东、浏览器等泛词会误配。
  const aRaw = tokenizeForMatch(watch?.topic || '')
  const a = { strong: [...aRaw.strong.filter((w) => !GENERIC_STRONG.has(w)), ...tokenizeForMatch(watch?.sources || '').strong.filter((w) => !GENERIC_STRONG.has(w) && !aRaw.strong.includes(w))], bigrams: new Set([...aRaw.bigrams].filter((x) => !STOP_BIGRAMS.has(x))) }
  const bRaw = tokenizeForMatch([schedule?.title, schedule?.prompt].filter(Boolean).join(' '))
  const b = { strong: bRaw.strong.filter((w) => !GENERIC_STRONG.has(w)), bigrams: new Set([...bRaw.bigrams].filter((x) => !STOP_BIGRAMS.has(x))) }
  const titleRaw = tokenizeForMatch(schedule?.title || '')
  const titleBig = new Set([...titleRaw.bigrams].filter((x) => !STOP_BIGRAMS.has(x) && !GENERIC_BIGRAMS.has(x)))
  const bStrong = new Set(b.strong), bBig = b.bigrams
  const sharedStrong = a.strong.filter((x) => bStrong.has(x))
  const sharedBigrams = [...a.bigrams].filter((x) => bBig.has(x))
  // 主题里的中文特征词如果直接出现在日程标题里（如「围棋」），1 个即可确认同主题；
  // 强词（英文/型号等，排除机器配置泛词）命中 1 个足够；纯中文靠至少 3 个共享二元词（已排除“进展/情况/每日”等泛词）。
  const sharedTitleBigrams = [...a.bigrams].filter((x) => titleBig.has(x))
  const matched = sharedStrong.length >= 1 || sharedBigrams.length >= 3 || sharedTitleBigrams.length >= 1
  const score = sharedStrong.length * 2 + sharedBigrams.length
  return { matched, score: score + sharedTitleBigrams.length, sharedStrong, sharedBigrams: sharedBigrams.slice(0, 8), sharedTitleBigrams: sharedTitleBigrams.slice(0, 6) }
}

// 读取 DSH 日程；只读。active 判定：scheduledAt 未超过 15 分钟宽限，或重复日程下次时间仍在近 48h 内。
export function readDshSchedules({ dshHome = '', now = Date.now(), scheduleFile = '' } = {}) {
  const file = scheduleFile || path.join(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'storages', 'schedule.json')
  try {
    if (!fs.existsSync(file)) return { ok: false, path: file, exists: false, error: 'schedule.json 不存在', items: [] }
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const tasks = j?.tables?.tasks && typeof j.tables.tasks === 'object' ? j.tables.tasks : {}
    const items = []
    for (const k of Object.keys(tasks)) {
      const r = tasks[k]?.record || tasks[k]
      if (!r || !r.id) continue
      const scheduledAt = String(r.scheduledAt || '')
      const ms = Date.parse(scheduledAt)
      const rrule = String(r.rrule || '')
      const recurring = /FREQ=(DAILY|WEEKLY|HOURLY|MINUTELY|MONTHLY)/i.test(rrule) && !/COUNT=1\b/i.test(rrule)
      let active = false, statusReason = 'no-time'
      if (Number.isFinite(ms)) {
        if (ms >= now - GRACE_MS) { active = true; statusReason = ms > now ? 'scheduled' : 'due' }
        else if (recurring && ms >= now - 48 * 3600000) { active = true; statusReason = 'recurring-stale' }
        else { active = false; statusReason = ms < now - GRACE_MS ? 'ended-or-overdue' : 'inactive' }
      }
      items.push({ id: String(r.id), title: String(r.title || r.id), prompt: String(r.prompt || ''), rrule, scheduledAt, scheduledAtMs: Number.isFinite(ms) ? ms : 0, recurring, active, statusReason })
    }
    items.sort((a, b) => Number(b.active) - Number(a.active) || a.scheduledAtMs - b.scheduledAtMs)
    return { ok: true, path: file, exists: true, error: '', items }
  } catch (e) {
    return { ok: false, path: file, exists: fs.existsSync(file), error: String(e?.message || e).slice(0, 140), items: [] }
  }
}

export function buildWatchScheduleBlock(report) {
  const lines = ['【关注 ↔ DSH 日程对账（插件只读 schedule.json 实测）】']
  if (!report || report.scheduleBlind) {
    lines.push(`DSH 日程读不到：${report?.scheduleError || 'schedule.json 不可用'}。→ 无法确认大总管关注是否与 DSH 日程重复；请如实说明这个盲区，不要假称“没有重复/都正常”。`)
    return lines.join('\n')
  }
  const act = report.schedules.filter((s) => s.active)
  const ended = report.schedules.filter((s) => !s.active)
  lines.push(`DSH 日程：有效 ${act.length} 条${act.length ? '（' + act.map((s) => `《${clip(s.title, 30)}》${s.recurring ? '重复' : '单次'}`).join('、') + '）' : ''}；已过期/结束 ${ended.length} 条${ended.length ? '（' + ended.map((s) => `《${clip(s.title, 24)}》`).join('、') + '）' : ''}。`)
  if (report.duplicates.length) {
    lines.push(`⚠ 同主题重复跟踪（${report.duplicates.length} 对，未擅自取消）：`)
    for (const d of report.duplicates) {
      lines.push(`- 大总管关注《${clip(d.topic, 46)}》（${d.watchAt}） ↔ DSH 日程《${clip(d.scheduleTitle, 46)}》（${d.scheduleAt || '时间未知'}，仍有效）。两套会各自查看、时间和口径容易不一致。建议：保留 DSH 日程作为权威口径，暂停大总管这个关注（dazongguan_watch update id="${d.watchId}" enabled=false）；老板明确说停哪边就停哪边，未确认前不要擅自删除关注或改 DSH 日程，但必须在回复里告诉老板这处重复并给出建议。`)
    }
  }
  if (report.autoDisabled.length) {
    const doneAuto = report.autoDisabled.filter((d) => d.applied !== false)
    const pendingAuto = report.autoDisabled.filter((d) => d.applied === false)
    if (doneAuto.length) lines.push(`已按「一边叫停、另一边同步停」自动暂停的大总管关注：${doneAuto.map((d) => `《${clip(d.topic, 36)}》（原关联 DSH 日程《${clip(d.scheduleTitle || d.scheduleId, 30)}》已${d.reason === 'missing' ? '不存在' : '过期/停用'}）`).join('；')}。请在回复里告知老板已同步停用。`)
    if (pendingAuto.length) lines.push(`应同步暂停的大总管关注（下次 E6 巡检自动生效）：${pendingAuto.map((d) => `《${clip(d.topic, 36)}》（原关联 DSH 日程《${clip(d.scheduleTitle || d.scheduleId, 30)}》已${d.reason === 'missing' ? '不存在' : '过期/停用'}）`).join('；')}。`)
  }
  if (report.reverse.length) {
    lines.push(`反向提醒（大总管关注已停，但 DSH 日程仍有效）：${report.reverse.map((d) => `关注《${clip(d.topic, 36)}》已暂停，DSH 日程《${clip(d.scheduleTitle, 36)}》仍 active`).join('；')}。请提示老板去 DSH 暂停对应日程（插件不写 DSH 日程）。`)
  }
  if (!report.duplicates.length && !report.autoDisabled.length && !report.reverse.length) lines.push('没有发现重复跟踪或一边停一边仍开的情况。')
  return lines.join('\n')
}

export function watchScheduleShortNotice(report) {
  const lines = []
  if (!report) return lines
  if (report.scheduleBlind) { lines.push(`⚠ DSH 日程读不到：${report.scheduleError || '不可用'}（无法核对重复/一并停用）`); return lines }
  for (const d of report.duplicates) lines.push(`⚠ 与 DSH 日程重复：DSH《${clip(d.scheduleTitle, 40)}》${d.scheduleAt ? '（' + d.scheduleAt + '）' : ''} 也在跟踪同主题；建议保留 DSH 日程并暂停本关注（dazongguan_watch update id="${d.watchId}" enabled=false）`)
  for (const d of report.autoDisabled) lines.push(`已自动同步暂停：原关联的 DSH 日程《${clip(d.scheduleTitle || d.scheduleId, 36)}》已${d.reason === 'missing' ? '不存在' : '结束/过期'}`)
  for (const d of report.reverse) lines.push(`⚠ 反向提醒：本关注已暂停，但 DSH 日程《${clip(d.scheduleTitle, 40)}》仍在运行；请老板到 DSH 暂停该日程`)
  return lines
}

// 对账主函数：apply=false 只报告不写；apply=true 只写 watches.json（关联元数据/自动暂停）并记审计，不碰 DSH 日程。
export function reconcileWatchSchedules({ store, now = Date.now(), dshHome = '', scheduleFile = '', apply = true } = {}) {
  const sched = readDshSchedules({ dshHome, now, scheduleFile })
  const ws = store.loadWatches()
  const items = Array.isArray(ws.items) ? ws.items.map((w) => ({ ...w })) : []
  const duplicates = [], autoDisabled = [], reverse = [], drifts = []
  let dirty = false
  if (!sched.ok) return { ok: false, scheduleBlind: true, scheduleError: sched.error, schedules: [], duplicates: [], autoDisabled: [], reverse: [], drifts: [], watched: items.length }
  for (const w of items) {
    if (!w || !w.id) continue
    const linkedId = String(w.dshScheduleId || '')
    let linked = linkedId ? sched.items.find((s) => s.id === linkedId) : null
    let best = null
    if (!linked) {
      for (const s of sched.items) {
        const m = matchWatchSchedule(w, s)
        if (!m.matched) continue
        // 优先匹配 active 的；同等情况下分数高/有强词者胜
        const rank = (s.active ? 1000 : 0) + m.score
        if (!best || rank > best.rank) best = { s, m, rank }
      }
      // 只有匹配到 active 日程才自动建立关联（已过期/结束的旧日程不新建关联，避免把无关旧记录套上来）
      if (best && best.s.active) linked = best.s
    }
    const matchedActive = !!(linked && linked.active)
    if (linked && linked.id !== w.dshScheduleId) {
      w.dshScheduleId = linked.id; w.dshScheduleTitle = clip(linked.title, 160); w.dshScheduleSyncedAt = now; dirty = true
    } else if (linked && linked.id === w.dshScheduleId && w.dshScheduleTitle !== clip(linked.title, 160)) {
      w.dshScheduleTitle = clip(linked.title, 160); dirty = true
    }
    if (w.enabled !== false && matchedActive) {
      duplicates.push({ watchId: w.id, topic: w.topic || '', watchAt: watchFrequencyLabel(w), scheduleId: linked.id, scheduleTitle: linked.title, scheduleAt: linked.scheduledAt ? new Date(linked.scheduledAt).toLocaleString('zh-CN', { hour12: false }) : '' })
    }
    // 曾关联的 DSH 日程消失/停用/过期，而大总管 watch 仍 enabled → 同步暂停 watch（一边叫停另一边同步停）
    if (w.enabled !== false && w.dshScheduleId && !matchedActive) {
      const reason = linked ? 'inactive' : 'missing'
      drifts.push({ watchId: w.id, topic: w.topic || '', scheduleId: w.dshScheduleId, scheduleTitle: w.dshScheduleTitle || '', reason })
      autoDisabled.push({ watchId: w.id, topic: w.topic || '', scheduleId: w.dshScheduleId, scheduleTitle: w.dshScheduleTitle || '', reason, applied: !!apply })
      if (apply) {
        const goneId = w.dshScheduleId, goneTitle = w.dshScheduleTitle || ''
        w.enabled = false
        w.updatedAt = now
        w.scheduleSync = { kind: 'auto_disabled', reason: 'schedule_' + (linked ? 'inactive' : 'gone'), at: now, scheduleId: goneId, scheduleTitle: goneTitle }
        // 清掉失效的日程关联（历史仍留在 scheduleSync/审计里）：老板以后手动重新启用该关注时，不会被同一失效关联反复自动暂停。
        w.dshScheduleId = ''; w.dshScheduleTitle = ''; w.dshScheduleSyncedAt = 0
        dirty = true
      }
    }
    // 反向：大总管关注已暂停，但同主题的 DSH 日程仍 active → 明确提示（不写 DSH 日程）
    if (w.enabled === false && matchedActive) {
      reverse.push({ watchId: w.id, topic: w.topic || '', scheduleId: linked.id, scheduleTitle: linked.title, scheduleAt: linked.scheduledAt || '' })
    }
  }
  if (apply) {
    if (dirty) store.saveWatches({ ...ws, items, updatedAt: now })
    try {
      if (autoDisabled.length) {
        for (const d of autoDisabled) store.appendAudit({ type: 'watch_auto_disabled_schedule_gone', watchId: d.watchId, topic: d.topic, scheduleId: d.scheduleId, scheduleTitle: d.scheduleTitle, reason: d.reason })
      }
      if (duplicates.length) {
        const st = store.loadState()
        const seen = st.watchScheduleSeen && typeof st.watchScheduleSeen === 'object' ? { ...st.watchScheduleSeen } : {}
        const day = new Date(now).toISOString().slice(0, 10)
        let changed = false
        for (const d of duplicates) {
          const k = d.watchId + '|' + d.scheduleId
          if (seen[k] !== day) { seen[k] = day; changed = true; store.appendAudit({ type: 'watch_schedule_duplicate', watchId: d.watchId, topic: d.topic, scheduleId: d.scheduleId, scheduleTitle: d.scheduleTitle, scheduleAt: d.scheduleAt, notice: '同主题两套跟踪，建议保留 DSH 日程并暂停大总管关注（待老板决定）' }) }
        }
        if (changed) { st.watchScheduleSeen = seen; store.saveState(st) }
      }
    } catch { /* audit/state best-effort; report still returned */ }
  }
  return { ok: true, scheduleBlind: false, schedulePath: sched.path, schedules: sched.items, duplicates, autoDisabled, reverse, drifts, watched: items.length, applied: !!apply }
}
