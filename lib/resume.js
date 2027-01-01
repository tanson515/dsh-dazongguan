// N14：E2 心跳的暂停任务复查块 + 任务复查/续派元数据。纯函数，方便 smoke/engine 回归。
// 规则：paused 每轮必须实测恢复条件；满足才恢复并回原 agent 原会话续跑，不满足写清缺什么；
// waiting/review/todo 只汇总给老板，不替老板拍板或自排期。
import { sanitizeProbe } from './task-runtime.js'
import { isTaskClosedByArchivedSession } from './archived-sessions.js'

function clip(s, n) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

function shortTime(ms) {
  if (!ms) return ''
  const d = new Date(Number(ms))
  if (Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function collectHeartbeatWork(tasks) {
  const list = (tasks || []).filter((t) => t && !t.archived && !isTaskClosedByArchivedSession(t))
  const by = (...sts) => list.filter((t) => sts.includes(t.status))
  return {
    paused: by('paused'),
    waiting: by('waiting', 'review'),
    todo: by('todo'),
    doing: by('doing'),
    done: by('done'),
  }
}

export function buildResumeReviewBlock(tasks, now = Date.now(), missingCandidates = [], { compact = false } = {}) {
  const b = collectHeartbeatWork(tasks)
  // N15：有结构化探针的暂停任务由任务运行时确定性调度，不再要求模型每轮凭印象手查；只对没有探针的旧任务保留 N14 强制人工复查。
  // 必须与运行时同一套白名单校验：无效/被手改成非法地址的“伪结构化”任务不能退出 N14 人工复查，否则两边都跳过。
  const hasProbe = (t) => !!(t && sanitizeProbe(t.resumeProbe))
  const structured = b.paused.filter(hasProbe)
  const manualPaused = b.paused.filter((t) => !hasProbe(t))
  const pausedIds = manualPaused.map((t) => String(t.id || ''))
  const waitingIds = b.waiting.map((t) => String(t.id || ''))
  const todoIds = b.todo.map((t) => String(t.id || ''))
  const flagged = (tasks || []).filter((t) => t && !t.archived && !isTaskClosedByArchivedSession(t) && t.reviewNeeded)
  const missing = (Array.isArray(missingCandidates) ? missingCandidates : []).filter((c) => c && c.candidateId)
  const lines = []
  if (manualPaused.length) {
    lines.push('【暂停任务复查 · 本轮必须执行，不是可选】')
    lines.push(`当前有 ${manualPaused.length} 个没有结构化探针的暂停任务。不要照抄旧备注、不要凭印象、不得跳过检查直接回「本轮无事」；先逐个用只读工具实测恢复条件是否已满足（看进程/包/服务/文件/原会话等，按每个条件选合适工具），再对每个任务调用一次 dazongguan_task action=update：必须加 resumeCheckNote="实测到的事实（简短、说人话）"。满足恢复后，请顺手为它补 resumeProbe（或 manual），下次交给任务运行时自动检查。`)
    lines.push('处理规则：')
    lines.push('- 实测已满足 → 同一次 update 把 status 改 doing、nextStep 写清接下来谁做什么（工具自动记复查/恢复时间）；然后必须按派活铁律回**原 agent 原会话**续跑：先 dazongguan_dispatch action=agents 查任务归口，再 action=send 带原 session 发清具体下一步，并带 existingTaskId=<本任务id> 把结果挂回原任务，不要另建一张重复任务卡。原会话若已经有人在推进这件事，只核对进展并更新看板，不要重复派。')
    lines.push('- 实测还没满足 → 保持 status=paused（可不传 status），resumeCheckNote 写清还缺什么/还没等到谁；条件要老板拍板或朋友反馈且无新证据时保持暂停，不要催、不要编造已满足。')
    lines.push('- 如果调用 send 失败：如实告诉老板失败原因，并把任务恢复 paused、resumeCheckNote 写清派活失败待重试，不要假装已派。')
    lines.push('暂停任务清单（逐条处理，不能漏）：')
    manualPaused.forEach((t, i) => {
      const checked = t.resumeCheckedAt ? `上次复查 ${shortTime(t.resumeCheckedAt)}${t.resumeCheckNote ? `：${clip(t.resumeCheckNote, 80)}` : ''}` : '还没复查过'
      lines.push(`${i + 1}. id=${t.id}｜${clip(t.title, 60)}｜负责：${clip(t.agent || '未标注', 40)}｜恢复条件：${clip(t.resumeWhen || '未写恢复条件，先如实核对停的原因', 160)}｜${checked}${t.nextStep ? `｜下一步：${clip(t.nextStep, 100)}` : ''}`)
    })
  } else if (!structured.length) {
    lines.push('【暂停任务复查】当前没有 paused（已暂停）任务需要复查。')
  }
  if (structured.length) {
    const label = (t) => ({ met: '上次已满足，等运行时恢复', not_met: '未满足', unknown: '待人工核实', error: '探针出错待重试' }[t.resumeCheckState] || '运行时尚未检查')
    lines.push(`【结构化探针暂停任务】${structured.length} 个：` + structured.map((t) => `id=${t.id}（${label(t)}${t.resumeCheckNote ? '：' + clip(t.resumeCheckNote, 80) : ''}）`).join('；'))
    lines.push('这些任务由任务运行时按探针和周期自动判定，不要凭模型猜结果、不要重复手工改状态或调用工具再查；若有到期人工核查，会以【任务运行时工作单】列出。')
  }
  const blocked = []
  if (b.waiting.length) {
    blocked.push(`等老板拍板 / 验收（${b.waiting.length}）：` + b.waiting.map((t) => `id=${t.id}｜${clip(t.title, 55)}｜${t.status === 'review' ? '待您验收' : '等您拍板'}${t.nextStep ? '：' + clip(t.nextStep, 110) : ''}`).join('；'))
  }
  if (b.todo.length) {
    blocked.push(`待排期 / 待开工（${b.todo.length}）：` + b.todo.map((t) => `id=${t.id}｜${clip(t.title, 55)}｜${clip(t.nextStep || t.nextNode || '还没排期', 110)}`).join('；'))
  }
  if (blocked.length && compact) {
    lines.push(`【只汇总、不要代选】等待你拍板/验收 ${b.waiting.length} 项、待排期/待开工 ${b.todo.length} 项（明细见任务页/任务快照；这些不能自动改状态或替你决定）。`)
  } else if (blocked.length) {
    lines.push('【只汇总、不要代选 · 这些不能自己改状态或替老板决定】')
    lines.push(...blocked)
    lines.push('以上等待项只能如实列给老板（等谁、等什么）；不要替老板选方案、不要擅自排期、不要标 doing，也不要自行改成 done。')
  }
  if (flagged.length) {
    lines.push('【待老板核对 · 每晚任务盘点留下的疑点（不要自行改状态或当成已完成/正常运行）】')
    for (const t of flagged) lines.push(`id=${t.id}｜${t.status}｜${clip(t.title, 60)}｜疑点：${clip(t.reviewNote || '证据不足，尚待核实', 160)}`)
    lines.push('这些疑点只提醒老板并等待核实；不要替老板决定，不要因为已标疑点就反复催。')
  }
  if (missing.length) {
    lines.push('【待老板核对 · 疑似看板漏项（盘点从旧台账/档案发现线索，看板当前无对应任务；线索不是事实）】')
    for (const c of missing) lines.push(`candidateId=${c.candidateId}｜${clip(c.title || '未命名工作项', 60)}｜来源：${c.sources || '旧资料'}｜疑点：${clip(c.reviewNote || '证据不足，尚待核实', 160)}`)
    lines.push('只提醒老板并等待核实/决定；不要仅凭旧台账或档案线索新建任务，也不要猜它是否还在进行。')
  }
  lines.push('【本轮回复要求】')
  if (manualPaused.length || structured.length || blocked.length || flagged.length || missing.length) {
    lines.push('最终回复不能只写「本轮无事」。若有恢复/推进或正式状态变化，按常驻【汇报规范】的卡片/清单版式汇报；即使没有恢复，也必须给老板一段核实后的结果和阻塞清单。')
    if (manualPaused.length) lines.push(`- 没有探针的 ${manualPaused.length} 个暂停任务：逐个写你本轮实测结论（满足已恢复并派回原会话 / 还缺什么没满足），不能漏。`)
    if (structured.length) lines.push(`- 结构化探针暂停任务：只按上面运行时已记录的状态和结论汇总（尚未检查就写等运行时自动检查），不要编造已实测或重复手查；即使仍未满足也要如实列出。`)
    if (blocked.length) lines.push('- 等老板拍板/验收或待排期的等待项：如实列出等谁/等什么，不替老板决定、不擅自排期。')
    if (flagged.length) lines.push(`- 每晚盘点标了待核对的 ${flagged.length} 项：在回复里列出疑点提醒老板核对，不要自行改状态或替老板决定。`)
    if (missing.length) lines.push(`- 看板漏项待核对的 ${missing.length} 条：如实提醒老板这些只是台账/档案线索，未核实前不要当成已存在任务或擅自补建。`)
  } else if (b.doing.length) {
    lines.push('当前没有暂停/等待项；按在跑任务与停滞规则处理，有实质动作或发现就按 REPORT_GUIDE 向老板汇报。')
  } else {
    lines.push('当前没有任何暂停、等待、待排期或在跑任务，确实没有事项要交代时才可简短回「本轮无事」。')
  }
  return {
    text: lines.join('\n'),
    paused: manualPaused.length,
    manualPausedTasks: manualPaused,
    structuredPaused: structured.length,
    waiting: b.waiting.length,
    todo: b.todo.length,
    reviewFlagged: flagged.length,
    missingReviewFlagged: missing.length,
    pausedIds,
    waitingIds,
    todoIds,
    hasWork: !!(b.paused.length || blocked.length || b.doing.length || flagged.length || missing.length),
  }
}

// 仅处理“复查记录/恢复”相关字段；业务状态变更仍由调用方 (index.js) 合并。
export function buildTaskUpdate(cur, args = {}, now = Date.now()) {
  const patch = {}
  const note = typeof args.resumeCheckNote === 'string' ? args.resumeCheckNote.trim() : ''
  if (note) {
    patch.resumeCheckNote = clip(note, 300)
    patch.resumeCheckedAt = now
  }
  const wasPaused = cur && cur.status === 'paused'
  if (wasPaused && args.status === 'doing') {
    patch.resumeCheckedAt = now
    patch.resumedAt = now
    if (!patch.resumeCheckNote) patch.resumeCheckNote = cur.resumeCheckNote || '已核实恢复条件满足，恢复推进'
  }
  let audit = null
  if (patch.resumeCheckNote !== undefined || (wasPaused && args.status === 'doing')) {
    const resumed = wasPaused && args.status === 'doing'
    audit = {
      type: resumed ? 'task_resumed' : 'task_resume_checked',
      taskId: cur.id,
      title: cur.title,
      status: resumed ? 'doing' : (args.status || cur.status),
      resumeCheckNote: patch.resumeCheckNote || cur.resumeCheckNote || '',
    }
  }
  return { patch, audit }
}

export function buildDispatchLink(cur, { agent = '', meshTaskId = '', session = '', nextStep = '', now = Date.now(), autoSession = false, explicitNewSession = false, cwd = '', messageHash = '', startedAt = 0, pendingSessionBind = false } = {}) {
  const resolved = String(session || '')
  const prior = String(cur.dispatchSession || '').trim() || String(cur.sessionId || '').trim()
  const patch = {
    meshTaskId: String(meshTaskId || ''),
    agent: agent || cur.agent || '',
    meshStatus: 'queued',
    dispatchSession: resolved || (explicitNewSession ? '' : prior),
    continued: explicitNewSession ? false : !!resolved,
    dispatchResumed: !explicitNewSession,
    sessionAuto: !!autoSession,
    explicitNewSession: !!explicitNewSession,
    dispatchCwd: String(cwd || cur.dispatchCwd || ''),
    dispatchMessageHash: messageHash || cur.dispatchMessageHash || '',
    dispatchStartedAt: Number(startedAt) || Number(cur.dispatchStartedAt) || now,
    pendingSessionBind: !resolved && !!pendingSessionBind,
    sessionBoundAt: resolved ? now : 0,
    trackedDone: false,
    notified: false,
    meshMissing: false,
    updatedAt: now,
  }
  if (explicitNewSession && prior) patch.previousDispatchSession = prior
  if (nextStep) patch.nextStep = clip(nextStep, 240)
  else if (!cur.nextStep) patch.nextStep = resolved ? '已回原会话续派，等新进展。' : '已派活，等新进展。'
  return patch
}
