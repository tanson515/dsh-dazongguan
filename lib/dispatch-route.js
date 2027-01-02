// 派活路由守卫（2026-12-29 事故复盘）：
// 同一任务必须回到原负责 agent 的原会话；不能因为调用时漏传 session 就静默新建一个 DSH headless 会话。
// 纯函数，供 dazongguan_dispatch 工具与回归测试共用。

export function normalizeAgentName(agent = '') {
  const s = String(agent || '').trim().toLowerCase()
  if (!s) return ''
  // 兼容 "dsh · cordis"、"d70/opencode"、"opencode/game-build" 这类带角色/机器的写法
  const head = s.split(/[\s·,，]+/).filter(Boolean)[0] || ''
  if (!head.includes('/')) return head
  const parts = head.split('/').filter(Boolean)
  return parts[0] === 'd70' ? (parts[parts.length - 1] || '') : (parts[0] || '')
}

// 从任务记录里找原会话 id。顺序：dispatchSession（上次成功续派会话）、sessionId、唯一 sessionIds/sessionKeys。
export function originalSessionOfTask(task) {
  if (!task || typeof task !== 'object') return { session: '', source: '', candidates: [], ambiguous: false }
  const map = new Map()
  const add = (value, source) => {
    const s = String(value || '').trim()
    if (s && !map.has(s)) map.set(s, source)
  }
  add(task.dispatchSession, 'dispatchSession')
  add(task.sessionId, 'sessionId')
  for (const id of Array.isArray(task.sessionIds) ? task.sessionIds : []) add(id, 'sessionIds')
  for (const raw of Array.isArray(task.sessionKeys) ? task.sessionKeys : []) {
    const s = String(raw || '').trim()
    if (!s) continue
    const i = s.indexOf(':')
    add(i > 0 ? s.slice(i + 1) : s, 'sessionKeys')
  }
  const candidates = [...map.keys()]
  let primary = String(task.dispatchSession || '').trim() || String(task.sessionId || '').trim()
  if (!primary && Array.isArray(task.sessionIds) && task.sessionIds.length === 1) primary = String(task.sessionIds[0] || '').trim()
  if (!primary && candidates.length === 1) primary = candidates[0]
  return { session: primary, source: map.get(primary) || '', candidates, ambiguous: !primary && candidates.length > 1 }
}

// 从了解你的会话索引列近期会话（agent-mesh 的 /agents/dsh/sessions 目前不支持 DSH，用它兜底找回"大总管开发和维护"等原会话）。
export function recentAgentSessions(ledger, agent, limit = 12, excludeIds = []) {
  const target = normalizeAgentName(agent)
  const exclude = excludeIds instanceof Set ? excludeIds : new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String))
  const meta = ledger && ledger.sessionMeta && typeof ledger.sessionMeta === 'object' ? ledger.sessionMeta : {}
  return Object.values(meta)
    .filter((m) => m && normalizeAgentName(m.agent) === target && !exclude.has(String(m.id || '')))
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .slice(0, Math.max(1, Math.min(50, Number(limit) || 12)))
}

// 统一格式化 action=sessions 的行：兼容 agent-mesh 0.3.0 原生 DSH 列表（updatedAt 毫秒/running/cwd）与旧 mesh 字段。
export function formatDispatchSessions(sessions = []) {
  const fmtTime = (v) => {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return new Date(n).toLocaleString('zh-CN', { hour12: false })
    if (typeof v === 'string' && v.trim()) return v.trim()
    return ''
  }
  return (Array.isArray(sessions) ? sessions : []).map((s) => {
    const parts = [String(s?.id || ''), String(s?.title || s?.name || '(无标题)')]
    const time = fmtTime(s?.updatedAt ?? s?.updated)
    if (time) parts.push(time)
    if (s?.cwd) parts.push(String(s.cwd))
    if (s?.running === true) parts.push('运行中')
    else if (s?.running === false) parts.push('空闲')
    return parts.filter(Boolean).join(' · ')
  }).join('\n')
}

// DSH 原生会话列表也包含 mnemon 插件的内部运行会话（如 mnemon-run-v1-*、mnemon-review-v1-*），
// 它们不是用户/大总管可续接的原会话；派活查会话时隐藏，避免把真正的维护会话挤出前 12 条。
export function isInternalDshSession(s) {
  return /^mnemon-(?:run|review|review-owner|task)-v\d+-/i.test(String(s?.id || ''))
}
export function visibleDshSessions(sessions = [], limit = 12) {
  const max = Math.max(1, Math.min(50, Number(limit) || 12))
  return (Array.isArray(sessions) ? sessions : []).filter((s) => s && !isInternalDshSession(s)).slice(0, max)
}

// agent-mesh 0.3.0 取消成功（status=cancelled）时同步本地看板：活动卡改 waiting 并停止跟踪/通知；已完成/暂停卡只更新 mesh 元数据。
export function taskCancelPatch(task, meshTask, now = Date.now()) {
  if (!task || !task.meshTaskId) return null
  const mtId = String(meshTask?.id || meshTask?.taskId || '')
  if (mtId && mtId !== task.meshTaskId) return null
  const patch = {
    meshStatus: 'cancelled',
    cancelledAt: meshTask?.cancelledAt || new Date(now).toISOString(),
    cancelReason: meshTask?.cancelReason || 'user',
    trackedDone: true,
    notified: true,
    pendingSessionBind: false,
    updatedAt: now,
  }
  if (['todo', 'doing'].includes(task.status)) {
    patch.status = 'waiting'
    patch.nextStep = '本次派活已取消；如需继续请重新派活。'
  }
  return patch
}

function changed(existingTask, agent) {
  const taskAgent = normalizeAgentName(existingTask?.agent)
  const targetAgent = normalizeAgentName(agent)
  return !!taskAgent && !!targetAgent && taskAgent !== targetAgent
}

// 决定本次 send 的目标会话。返回 { ok, session, autoSession, isNewSession, explicitNewSession, priorSession, warning } 或 { ok:false, error }。
export function planDispatchRoute({ existingTask = null, agent = '', session = '', newSession = false, cwd = '' } = {}) {
  const targetAgent = normalizeAgentName(agent)
  const wanted = String(session || '').trim()
  const wantNew = newSession === true
  if (wanted && wantNew) return { ok: false, error: '不能同时传 session 和 newSession:true：续接原会话请带 session；明确要新开会话请只传 newSession:true（不要带 session）。' }
  if (existingTask) {
    if (changed(existingTask, agent)) {
      return { ok: false, error: `任务 ${existingTask.id} 原负责 agent 是 ${existingTask.agent}，不能改派给 ${agent}（同一任务不得跨 agent 改派；如老板确需换人，由老板决定并另立任务）。` }
    }
    const orig = originalSessionOfTask(existingTask)
    if (wantNew) {
      if (targetAgent === 'dsh' && !String(cwd || '').trim()) return { ok: false, error: '明确给 dsh 新开会话（newSession:true）时必须传 cwd（工作目录），否则会落到默认目录。' }
      return { ok: true, session: '', autoSession: false, isNewSession: true, explicitNewSession: true, priorSession: orig.session || '', warning: `已按 newSession 明确在原负责 agent 新开会话（不是续接）；请在 message 附交接总结/目录/已有文档${orig.session ? `，并说明原会话 ${orig.session}` : ''}。` }
    }
    if (wanted) {
      if (orig.session && wanted !== orig.session) {
        return { ok: false, error: `任务 ${existingTask.id} 的原会话是 ${orig.session}，不是传入的 ${wanted}；同一任务必须回原会话。若原会话确已过长/不可用，请显式传 newSession:true 并在 message 附总结/目录/文档。` }
      }
      return { ok: true, session: wanted, autoSession: false, isNewSession: false, explicitNewSession: false, priorSession: orig.session || '' }
    }
    if (orig.session) {
      return { ok: true, session: orig.session, autoSession: true, isNewSession: false, explicitNewSession: false, priorSession: orig.session, warning: `已自动续接任务记录的原会话 ${orig.session}。` }
    }
    if (orig.ambiguous) {
      return { ok: false, error: `任务 ${existingTask.id} 关联多个会话（${orig.candidates.join(', ')}），无法自动确定原会话。请先用 dazongguan_dispatch action=sessions agent=${agent} 核对，并带 session 续接。` }
    }
    if (existingTask.meshTaskId || existingTask.dispatchResumed || existingTask.continued) {
      return { ok: false, error: `任务 ${existingTask.id} 已有派活记录但查不到原会话，不能静默新建会话。请先 dazongguan_dispatch action=sessions agent=${agent} 查原会话并带 session 续派；若确认原会话过长/不可用，显式传 newSession:true 并在 message 附总结/目录/文档。` }
    }
    if (targetAgent === 'dsh') {
      return { ok: false, error: `任务 ${existingTask.id} 还没绑定原会话；派给 dsh 前必须先 dazongguan_dispatch action=sessions agent=dsh 查原维护/负责会话，再带 session 续接。若这是全新任务、确认要新开 DSH 会话，请显式传 newSession:true 并带 cwd（message 附任务总结）。` }
    }
    return { ok: true, session: '', autoSession: false, isNewSession: true, explicitNewSession: false, priorSession: '' }
  }
  // 没有 existingTask：带 session 续接明确；不带 session 仅创建新会话
  if (wanted) return { ok: true, session: wanted, autoSession: false, isNewSession: false, explicitNewSession: false, priorSession: '' }
  if (targetAgent === 'dsh' && !wantNew) {
    return { ok: false, error: '派活给 dsh 但没带 session：DSH 不带 session 会新建一个独立的 headless 会话，容易把活派错会话。请先用 dazongguan_dispatch action=sessions agent=dsh 查看近期 DSH 会话并带 session；若确属全新任务要新开会话，请显式传 newSession:true 并带 cwd。' }
  }
  if (targetAgent === 'dsh' && !String(cwd || '').trim()) return { ok: false, error: '明确给 dsh 新开会话（newSession:true）时必须传 cwd（工作目录），否则会落到默认目录。' }
  return { ok: true, session: '', autoSession: false, isNewSession: true, explicitNewSession: wantNew, priorSession: '' }
}
