// 省 token 的主动巡检：把每小时心跳的“自由巡检判断”移到小上下文工人；主会话只在有具体可推进事项时被唤醒。
// 这里只构造简报/解析决策，不读写 store、不投递；确定性硬待办（运行工作单、手动暂停复查、未关联会话等）仍由 engine 直接唤醒主会话。
import { createHash } from 'node:crypto'

export const HEARTBEAT_NOTIFY_COOLDOWN_MS = 4 * 3600 * 1000
export const HEARTBEAT_WORKER_MAX_TOKENS = 450
export const PAUSED_RECHECK_MS = 6 * 3600 * 1000

// 暂停条件明确在等用户本人动作（如“等老板有空时主动说继续”“等用户把工具升级后再继续”）：不应每小时自动唤醒复查，等服务恢复即可。
export function isUserGatedPause(task) {
  const r = String(task?.resumeWhen || '')
  if (!r) return false
  return /等.{0,10}(?:老板|用户)|(?:老板|用户).{0,14}(?:主动|有空|说|决定|指示|通知|确认|恢复|升级)|想好.{0,8}(?:方向|再|后)/.test(r)
}
export function pausedNeedingReview(tasks = [], now = Date.now(), recheckMs = PAUSED_RECHECK_MS) {
  return (Array.isArray(tasks) ? tasks : []).filter((t) => t && !t.archived && t.status === 'paused' && !isUserGatedPause(t) && (!Number(t.resumeCheckedAt) || now - Number(t.resumeCheckedAt) >= recheckMs))
}

function clip(s, n = 80) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}
function hash(s) { return createHash('sha1').update(String(s || '')).digest('hex').slice(0, 20) }
function ago(now, ms) {
  const h = (now - (Number(ms) || 0)) / 3600000
  if (!Number.isFinite(h) || h < 0) return '未知'
  if (h < 1) return '不到1小时'
  if (h < 24) return Math.floor(h) + '小时'
  return Math.floor(h / 24) + '天'
}

// 精简但保留主动发现能力的状态简报：任务全貌（活跃项）、今日变化、关注、习惯、执行健康、最近已提醒。
export function buildPatrolBrief({ tasks = [], watches = [], habits = [], ledger = {}, healthBlock = '', discovery = null, lastNotice = null, now = Date.now() } = {}) {
  const lines = []
  const all = (Array.isArray(tasks) ? tasks : []).filter((t) => t && !t.archived)
  const active = all.filter((t) => ['todo', 'doing', 'waiting', 'review'].includes(t.status))
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  // 等用户本人动作的暂停不送入工人（避免反复催早已暂停等用户的项目）；外部条件类暂停仍给工人看见。
  const paused = all.filter((t) => t.status === 'paused' && !isUserGatedPause(t))
  lines.push(`【任务】总数 ${all.length}：待办 ${all.filter((t) => t.status === 'todo').length} / 在跑 ${all.filter((t) => t.status === 'doing').length} / 等决定或验收 ${all.filter((t) => ['waiting', 'review'].includes(t.status)).length} / 暂停 ${paused.length} / 完成 ${all.filter((t) => t.status === 'done').length}`)
  for (const t of active.slice(0, 24)) {
    lines.push(`- ${t.id}｜${t.status}｜${clip(t.title, 42)}｜负责 ${clip(t.agent || '未标注', 20)}｜下一步 ${clip(t.nextStep, 55) || '-'}${t.nextAt ? `｜节点 ${clip(t.nextAt, 20)}` : ''}${t.due ? `｜截止 ${clip(t.due, 16)}` : ''}｜未更新 ${ago(now, t.updatedAt || t.createdAt)}${t.error ? `｜异常 ${clip(t.error, 40)}` : ''}`)
  }
  if (active.length > 24) lines.push(`（其余 ${active.length - 24} 个活跃任务略，见任务页）`)
  if (paused.length) lines.push(`暂停中（仅提醒存在明确恢复条件/外部阻塞的）：${paused.slice(0, 8).map((t) => `${clip(t.title, 24)}[${clip(t.resumeWhen || '未写恢复条件', 36)}]`).join('；')}${paused.length > 8 ? '…' : ''}`)
  const items = Array.isArray(ledger?.items) ? ledger.items : []
  if (items.length) {
    const activeItems = items.filter((i) => i && i.status !== 'done').slice(0, 12)
    // 仅在台账有活跃项时给极简摘要，避免把整份台账塞给工人。
    lines.push(`【活跃工作项摘要】${activeItems.map((i) => `${clip(i.title, 28)}（${i.status || '-'}）`).join('；')}`)
  }
  if (discovery && discovery.ok !== false) {
    const d = discovery
    lines.push(`【今日会话变化】${d.today || 0} 个（新建 ${d.newCount || 0}/改名 ${d.renamedCount || 0}/消息活动 ${d.updatedCount || 0}/新完成 ${d.completedCount || 0}），未关联 ${(d.unlinked || []).length}，已核实不立卡 ${(d.noCardItems || []).length}`)
    for (const it of (d.changes || []).slice(0, 12)) {
      const tags = (it.flags || []).join('+')
      const link = it.linkedTaskId ? `已关联 ${it.linkedTaskId}(${it.linkedTaskStatus || ''})` : (it.noCard ? '已核实不立卡' : '未关联')
      lines.push(`- [${tags}]《${clip(it.title, 34)}》${clip(it.agent, 12)}/${clip(it.cwd, 38)}/${clip(it.updatedAt ? new Date(it.updatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '', 16)}｜${link}${it.summary ? `｜${clip(it.summary, 70)}` : ''}`)
    }
  } else if (discovery && discovery.ok === false) {
    lines.push(`【今日会话变化】扫描失败/盲区：${clip(discovery.error || '未知错误', 80)}（不能当作没有变化）`)
  }
  const activeWatches = (Array.isArray(watches) ? watches : []).filter((w) => w && w.enabled !== false)
  if (activeWatches.length) {
    lines.push(`【关注项 ${activeWatches.length}】`)
    for (const w of activeWatches.slice(0, 10)) lines.push(`- ${clip(w.topic, 32)}｜条件 ${clip(w.condition, 42)}｜上次 ${w.lastResult ? clip(w.lastResult, 55) : '未查'}${w.worthDoing ? '｜标记值得做' : ''}｜查于 ${ago(now, w.lastCheckedAt || 0)}前`)
  }
  const hs = Array.isArray(habits) ? habits.filter((h) => h && h.status !== 'retired') : []
  if (hs.length) lines.push(`【长期习惯】${hs.slice(0, 12).map((h) => clip(h.statement, 60)).join('；')}`)
  if (healthBlock) lines.push(`【执行健康】${clip(String(healthBlock).replace(/^【[^】]*】\s*/, ''), 420)}`)
  if (lastNotice && lastNotice.title) lines.push(`【上次已向主会话提醒】${clip(lastNotice.title, 40)}${lastNotice.at ? `（${ago(now, lastNotice.at)}前）` : ''}${lastNotice.message ? `：${clip(lastNotice.message, 60)}` : ''}（若没有新证据/变化，不要仅重复同一提醒）`)
  return lines.join('\n')
}

export function buildPatrolWorkerPrompt({ triggerName = '心跳巡检', brief = '', now = Date.now() } = {}) {
  const at = new Date(now).toLocaleString('zh-CN', { hour12: false })
  return [
    '你是「大总管」的主动巡检判断器（轻量上下文，不能调用工具）。主会话拥有全部工具，会核实并推进任务、派活或向用户汇报。',
    '你的唯一任务：根据下列精简状态，主动发现现在是否值得唤醒主会话去**推动或提醒**某件具体的事。',
    '什么值得唤醒（有具体证据/对象才报）：进行中/等待的任务停滞、逾期、失败或下一步该推进/催办/验收；今日新会话有实质工作未立卡/未关联；关注项有值得跟进或超时；任务节点到期；习惯显示该主动安排的事。',
    '什么不要报：没有具体对象或证据的泛泛“可以再检查/多沟通/关注进展”；只是要求重复已提醒且没有新变化的事项；编造不存在的事实。',
    '宁缺毋滥，但确实该推动的不要漏；拿不准是否值得现在打扰时，只有能指出明确任务/会话/关注对象才报。',
    '',
    `巡检时间：${at}；触发：${triggerName}`,
    '',
    brief,
    '',
    '只输出一个 JSON 对象，不要 markdown、不要解释。无事：{"notify":false,"reason":"一句话"}；有事：{"notify":true,"title":"≤24字白话标题","message":"1-2句：哪件事、有什么证据值得现在推进/提醒","nextStep":"建议大总管做的具体下一步","priority":"normal|high"}',
  ].join('\n')
}

export function heartbeatBriefHash(brief = '') { return hash(brief) }
export function heartbeatNoticeHash(d) { return hash(`${d?.title || ''}|${d?.message || ''}|${d?.nextStep || ''}`) }

export function parsePatrolDecision(text) {
  const fallback = {
    notify: true, fallback: true, title: '轻量巡检判断需要核实',
    message: '轻量巡检判断器输出无法解析，改由大总管本轮亲自核实任务与今日变化。',
    nextStep: '先用工具核实任务/会话状态；有需推动或汇报的按常驻规则处理，确实无事可简短回「本轮无事」。',
    priority: 'normal', reason: '',
  }
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}')
  if (a < 0 || b <= a) return fallback
  let j = null
  try { j = JSON.parse(raw.slice(a, b + 1)) } catch { return fallback }
  if (!j || typeof j.notify !== 'boolean') return fallback
  if (!j.notify) return { notify: false, fallback: false, reason: clip(j.reason || '无具体需推进事项', 160), title: '', message: '', nextStep: '' }
  const message = clip(j.message || '', 260)
  if (!message) return fallback
  return {
    notify: true, fallback: false,
    title: clip(j.title || '主动巡检发现值得跟进', 30),
    message,
    nextStep: clip(j.nextStep || '先核实证据，能推进就推进；需要用户知道再简短汇报。', 200),
    priority: j.priority === 'high' ? 'high' : 'normal',
    reason: '',
  }
}
