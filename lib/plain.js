// N10「说人话」：统一给大总管会话、界面字段生成模型和工具说明使用的口径。
// 目标：老板不看代码也能懂「发生了什么 / 对老板有什么影响 / 要不要老板做什么」。
// 只改表达方式，不改事实、数字、来源、不确定性、内部 id/枚举/状态机。

export const PLAIN_GUIDE = [
  '【说人话 · 必须遵守】老板不看代码、也不是工程师；对老板说的每句话都要像人跟人汇报，不要像机器日志。',
  '1. 先说结论：第一句就用大白话说最要紧的事，不先铺背景、不先报工具名/内部代号。',
  '2. 讲清三件事：发生了什么；对老板有什么影响（会不会亏钱、耽误事、要不要担心）；要不要老板决定或做什么。要老板拍板就写清选项和各自后果；不用就明确说「你不用做什么」。',
  '3. 正式汇报（任务巡检、任务看板、了解你的报告等）用「重点卡片 + 简短清单」版式：先一句话结论，再用引用块或 dzg-card 围栏写 2–5 张重点卡片（等你决定、异常、新完成优先），其余用简短项目符号列点；不再默认输出大段 Markdown 表格，只有老板明确要求对比表时才用表格。纯闲聊或简单确认不用套模板。',
  '4. 少用术语、英文缩写、内部代号、工具/状态名和行话。必须出现时，当场用括号解释「这是什么、跟老板有什么关系」。',
  '5. 日志原文、命令、报错堆栈/错误码、路径、PID、接口/字段名等细节放任务档案、档案「出处」或明确标出的「技术细节」里；只有影响老板决策的关键一句才写进主文，并翻成白话。',
  '6. 事实、来源、关键数字和不确定性不能省；拿不准就说「这点还没核实」，不要编。',
  '7. 卡片/清单版式与白话不冲突：按【汇报规范】的版式输出，每张卡片和每个条目都用老板能懂的日常话，不堆术语、内部代号或日志。',
  '正例：「报价机器人昨晚又报错了，好在没亏钱。原因已经查清并修好，正在观察，你不用做什么。」',
  '反例：「根因：nonlocal 漏写致 _resync_time 节流失效，offset 为负触发 -1021 死循环，PID 32020 已 kill。」',
  '发送前自检：① 第一句是不是不看技术细节也能懂的结论？② 有没有没解释的词/内部代号/原始日志？③ 有没有说清对老板的影响和要不要他做？不合格先在草稿里重写，再发。',
].join('\n')

export const PLAIN_FIELD_GUIDE = [
  '【说人话 · 写进界面的字也必须遵守】这些文字会直接显示在老板看的页面上，不是给工程师看的日志：',
  '1. 用日常中文先说结果/结论，一句话能看懂这是什么事。',
  '2. 任务标题写清「在做什么、遇到什么问题」，不堆 agent 名、编号、代码名或工具名；下一步写清「谁在等谁、要不要老板做什么」；备注第一句先给结果/影响，再补必要细节；档案先说明白为什么做/要做什么/做到哪一步。',
  '3. 少用术语、缩写、内部代号和行话；必须出现时用括号解释这是什么、对老板有什么影响。原始日志、命令、错误码、路径、PID、长编号放档案「出处」或明确标出的技术细节，不要当字段正文。',
  '4. 不丢关键数字、来源和不确定性；没核实就写「待核实」，不编。',
  '正例：标题「报价机器人反复报错排查」；下一步「等你看：先临时重启止住报错，还是等根因修好再一起重启」；备注「已查清原因并修好，正在观察。技术细节见档案。」',
  '反例：「get-money bot -1021 只读排查（Hermes）」「诊断完成；是否重启止血与根修复见主任务 task-insight-…」「nonlocal 漏写致 _resync_time 节流失效」。',
  '写每个字段前自检：老板不看代码能看懂吗？缺结论/影响/下一步吗？不合格就改写；不编造，来源和不确定性照实保留。',
].join('\n')

export const PLAIN_ALL_GUIDE = [PLAIN_GUIDE, PLAIN_FIELD_GUIDE].join('\n\n')

// 派活工具会在任务页自动建一条记录：标题/下一步/备注同样给老板看，绝不能把原始长指令直接抄上去。
// 有明确的白话 taskTitle/taskSummary 就用；没给时宁可用简短兜底，也不把带代码/编号/路径的指令铺到界面。
export function dispatchBoardCopy({ agent = '助手', message = '', taskTitle = '', taskSummary = '' } = {}) {
  const oneLine = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
  const firstLine = String(message || '').trim().replace(/^【[^】]*】\s*/, '').split(/\r?\n/)[0].trim()
  const looksPlain = firstLine.length >= 4 && firstLine.length <= 32 && !/[`~@#$%^&*_{}\[\]<>|\\]|https?:|task-|\.py\b|\.md\b|\bPID\b|::|-1021/.test(firstLine)
  const title = oneLine(taskTitle, 60) || (looksPlain ? oneLine(firstLine, 60) : `交给 ${agent} 的任务`)
  const notes = oneLine(taskSummary, 500) || `已交给 ${agent} 开始处理，进展和结果会继续更新。`
  return { title, nextStep: `已交给 ${agent} 开始处理`, notes }
}

// ── 首次「了解你」阶段：固定自我介绍 / 等待回执 / 了解报告（引擎直接产出，不调用模型） ──
export const LEARNING_INTRO_TEXT = [
  '你好，老板，我是你的大总管。',
  '',
  '请稍等，我正在了解你：我会先看看你最近在用各个助手做什么、常忙哪些事、有什么工作习惯。',
  '了解完成后，我会先给你一份「了解报告」，然后再让我们一起工作。在这之前，我不会开始其他任务。',
].join('\n')

export function learningProgressInfo(job) {
  const total = Math.max(0, Number(job?.total) || 0)
  const done = Math.min(total, Math.max(0, Number(job?.done) || 0))
  if (job?.status === 'error') {
    return { pct: total ? Math.min(99, Math.round(done / total * 100)) : 0, done, total, label: '刚才整理时遇到一点问题，正在重试' }
  }
  if (!job) return { pct: 0, done: 0, total: 0, label: '正在准备，马上开始看你最近的会话' }
  let pct = total ? Math.min(99, Math.round(done / total * 100)) : 0
  let label = '正在逐条看会话'
  if (job.phase === 'merge' || job.phase === 'habits') { pct = Math.max(pct, job.phase === 'habits' ? 96 : 90); label = job.phase === 'habits' ? '正在整理工作习惯' : '正在整理工作事项和常用助手' }
  else if (job.phase === 'summarize' && total === 0) label = '正在准备要看的会话'
  return { pct, done, total, label }
}

export function learningWaitReply({ job, reportPending = false, now = Date.now() } = {}) {
  const p = reportPending ? { pct: 99, done: 0, total: 0, label: '正在整理了解报告' } : learningProgressInfo(job)
  const seen = p.total ? `（已看 ${p.done}/${p.total} 个会话）` : ''
  void now
  return [
    '请稍等，我还在了解你。',
    `当前进度：${p.pct}%${seen}，${p.label}。`,
    '了解完成后我会先给你一份了解报告，然后再一起工作。',
  ].join('\n')
}

function plainLine(value, max = 120) {
  return String(value ?? '').replace(/```/g, '｀｀｀').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

// 首次了解完成后的报告：一句结论 + 重点卡片 + 简短清单。只使用台账/习惯/名册里已有事实，不编，不调用模型。
export function buildLearningReport({ ledger = {}, habits = {}, days = 7, now = Date.now() } = {}) {
  const items = Array.isArray(ledger.items) ? ledger.items.filter((x) => x && String(x.title || '').trim()) : []
  const activeHabits = (Array.isArray(habits.habits) ? habits.habits : []).filter((h) => h && h.status !== 'retired' && String(h.statement || '').trim())
  const agents = Array.isArray(ledger.roster?.agents) ? ledger.roster.agents.filter((a) => a && String(a.label || a.id || '').trim()) : []
  const itemStatus = { continue: '在推进', waiting: '等你决定', done: '已完成' }
  const sorted = [...items].sort((a, b) => (Number(b.recentAt) || 0) - (Number(a.recentAt) || 0))
  const topItems = sorted.slice(0, 6)
  const topHabits = activeHabits.slice(0, 5)
  const lines = [
    '老板，我已经完成「了解你」这一步了。',
    '',
    `这次我看了最近 ${Number(days) || 7} 天里 ${Number(ledger.sessionCount) || 0} 个会话，整理出 ${items.length} 件正在做的事、${activeHabits.length} 条工作习惯，也认了认常用助手。`,
    '',
  ]
  if (topItems.length) {
    lines.push(`**我了解到的事**（共 ${items.length} 件，先列最近活跃的 ${topItems.length} 件）`, '')
    for (const it of topItems) {
      const next = Array.isArray(it.nextSteps) && it.nextSteps[0] ? it.nextSteps[0] : (it.suggestion || '先核实近况，再决定下一步')
      const status = it.status ? (itemStatus[it.status] || it.status) : ''
      const card = {
        kind: it.status === 'done' ? 'done' : it.status === 'waiting' ? 'decision' : 'doing',
        title: plainLine(it.title, 52),
        ...(status ? { meta: status } : {}),
        ...(it.summary ? { body: plainLine(it.summary, 150) } : {}),
        next: plainLine(next, 90),
      }
      lines.push('```dzg-card', JSON.stringify(card), '```', '')
    }
    if (items.length > topItems.length) lines.push(`- 还有 ${items.length - topItems.length} 件在「大总管 → 了解你」里看。`, '')
    lines.push('')
  } else {
    lines.push('这次在选定时间范围内还没找到足够的会话记录，所以暂时没有整理出具体事项。接下来我会先待命；等你在常用助手里继续做事，下次「了解你」会再更新。', '')
  }
  if (topHabits.length) {
    lines.push(`**我记住的工作习惯**（共 ${activeHabits.length} 条，先列前 ${topHabits.length} 条）`, '')
    for (const h of topHabits) lines.push(`- ${plainLine(h.statement, 120)}`)
    lines.push('')
  }
  if (agents.length) {
    lines.push('**我认识的常用助手**', '')
    for (const a of agents) lines.push(`- **${plainLine(a.label || a.id, 24)}**：${plainLine(a.usedFor || (Array.isArray(a.projects) ? a.projects.join('、') : '—'), 90)}`)
    lines.push('')
  }
  lines.push('接下来我会按这份了解继续核实每个任务、补任务档案；只有需要你拍板或验收时再来找你。')
  void now
  return lines.join('\n')
}
