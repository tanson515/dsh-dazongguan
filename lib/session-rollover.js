// N17：同一个大总管换一个更干净的工作会话（不是换人/继任）。持久任务、档案、习惯不复制进上下文，新会话按需读取。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const OWNER_ROLLOVER_RATIO = 0.75
export const OWNER_ROLLOVER_COOLDOWN_MS = 10 * 60 * 1000
export const OWNER_ROLLOVER_WAIT_MAX_MS = 15 * 60 * 1000

export function ownerPressureRatio(sample) {
  const pressure = Number(sample?.pressureTokens)
  const window = Number(sample?.contextWindow)
  if (!Number.isFinite(pressure) || !Number.isFinite(window) || window <= 0 || pressure < 0) return 0
  return Math.max(0, Math.min(1, pressure / window))
}

// 旧会话“忙”只看真正还在跑的 turn / 等老板回答的输入 / 待处理的用户排队；纯 context 注入不算忙。
export function ownerSessionBusy(state) {
  if (!state) return true
  if (state.running) return true
  if (Array.isArray(state.pendingInput) && state.pendingInput.length > 0) return true
  if (Array.isArray(state.queue)) return state.queue.some((item) => item?.placement !== 'context')
  return false
}

export function shouldAutoRequestOwnerRollover(state, sample, now = Date.now()) {
  if (!state || typeof state !== 'object') return false
  // requested 等待执行 / failed（rename/投递失败）需老板手动重试，不每步重复触发；expired（等旧会话太久）下次高压力可再请求。
  if (state.ownerSessionRotation && state.ownerSessionRotation.status !== 'expired') return false
  const last = state.lastOwnerRotation
  if (last && now - (Number(last.at) || 0) < OWNER_ROLLOVER_COOLDOWN_MS) return false
  return ownerPressureRatio(sample) >= OWNER_ROLLOVER_RATIO
}

export function requestOwnerSessionRollover(store, { now = Date.now(), reason = 'manual', force = false, fromSessionId = '', requestedBy = 'owner', ratio = 0 } = {}) {
  const settings = store.loadSettings()
  const oldSid = String(fromSessionId || settings.channels?.sessionId || '').trim()
  if (!oldSid) return { ok: false, error: '当前没有大总管会话可切换。' }
  const st = store.loadState()
  const prev = st.ownerSessionRotation
  if (prev && prev.status === 'requested') return { ok: false, already: true, error: '已经安排换新会话，等当前回复结束、会话空闲后会自动执行。' }
  if (prev && prev.status === 'failed' && !force) return { ok: false, already: true, error: '上次换新会话失败，已保留旧会话；请老板明确要求后再重试。' }
  st.ownerSessionRotation = { status: 'requested', requestedAt: now, fromSessionId: oldSid, reason: String(reason || 'manual'), requestedBy: String(requestedBy || 'owner'), ratio: Number(ratio) || 0 }
  store.saveState(st)
  store.appendAudit({ type: 'owner_session_rollover_requested', from: oldSid, reason: st.ownerSessionRotation.reason, requestedBy: st.ownerSessionRotation.requestedBy, ratio: st.ownerSessionRotation.ratio })
  return { ok: true, request: st.ownerSessionRotation }
}

function clipText(s, n) {
  const x = String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

function redactOralSecrets(s) {
  return String(s || '')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[已隐藏凭据]')
    .replace(/((?:密码|密钥|私钥|令牌|验证码|password|passwd|passcode|secret|credential|token|api\s*key)\s*(?:是|为|is|[:：=])\s*)[^\s，。；;]{4,}/gi, '$1[已隐藏]')
}

// 只读旧会话日志里老板实际说过的话与大总管对老板的文字回复；系统提示/心跳/盘点注入/工具回执不算“口头聊天”。
export function readOwnerDialogue(sessionId, { dshHome = '', maxUser = 24, maxChars = 16000 } = {}) {
  const sid = String(sessionId || '').trim()
  if (!sid) return { messages: [], totalEntries: 0, totalUser: 0, truncated: false }
  const base = path.join(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  let file = ''
  try {
    for (const ws of fs.readdirSync(base, { withFileTypes: true })) {
      if (!ws.isDirectory()) continue
      const dir = path.join(base, ws.name, sid)
      if (!fs.existsSync(dir)) continue
      const entries = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl.zstd') || n.endsWith('.jsonl'))
      const fn = entries.find((n) => n.endsWith('.jsonl.zstd')) || entries.find((n) => n.endsWith('.jsonl'))
      if (fn) { file = path.join(dir, fn); break }
    }
  } catch { return { messages: [], totalEntries: 0, totalUser: 0, truncated: false } }
  if (!file) return { messages: [], totalEntries: 0, totalUser: 0, truncated: false }
  let text = ''
  try {
    const buf = fs.readFileSync(file)
    text = file.endsWith('.zstd') ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8')
  } catch { return { messages: [], totalEntries: 0, totalUser: 0, truncated: false } }
  const entries = []
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o?.type === 'user/message') {
      const kind = o.data?.source?.kind
      if (kind && kind !== 'user') continue
      const parts = Array.isArray(o.data?.content) ? o.data.content : (Array.isArray(o.data?.message?.content) ? o.data.message.content : [])
      const t = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n').trim()
      if (t) entries.push({ role: 'user', text: clipText(redactOralSecrets(t), 700) })
    } else if (o?.type === 'assistant/message') {
      const parts = Array.isArray(o.data?.message?.content) ? o.data.message.content : (Array.isArray(o.data?.content) ? o.data.content : [])
      const t = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n').trim()
      if (t) entries.push({ role: 'assistant', text: clipText(redactOralSecrets(t), 900) })
    }
  }
  const totalUser = entries.filter((m) => m.role === 'user').length
  let cut = 0; let seen = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].role !== 'user') continue
    seen += 1
    if (seen >= Math.max(1, Number(maxUser) || 24)) { cut = i; break }
  }
  let selected = entries.slice(cut)
  const kept = []; let used = 0
  for (let i = selected.length - 1; i >= 0; i--) {
    const e = selected[i]; const len = e.text.length + 8
    if (used + len > Math.max(1000, Number(maxChars) || 16000)) break
    kept.push(e); used += len
  }
  selected = kept.reverse()
  return { messages: selected, totalEntries: entries.length, totalUser, truncated: selected.length < entries.length }
}

export function buildOralClueExtractionPrompt({ dialogue = [], tasks = [], habits = [], watches = [] } = {}) {
  const allTasks = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === 'object') : []
  const activeTasks = allTasks.filter((t) => !t.archived).slice(0, 50)
  const archivedTasks = allTasks.filter((t) => t.archived).sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)).slice(0, 20)
  const taskLines = [
    ...activeTasks.map((t) => `- [${t.status || '?'}] ${clipText(t.title, 70)}｜下一步：${clipText(t.nextStep || t.nextNode || '', 80)}`),
    ...archivedTasks.map((t) => `- [已归档/${t.status || '?'}] ${clipText(t.title, 70)}`),
  ].join('\n') || '（无）'
  const habitLines = (Array.isArray(habits) ? habits : []).filter((h) => h && h.status !== 'retired').slice(0, 40).map((h) => `- ${clipText(h.statement || h.text || h.note || h, 120)}`).join('\n') || '（无）'
  const watchLines = (Array.isArray(watches) ? watches : []).filter((w) => w && w.enabled !== false).slice(0, 30).map((w) => `- ${clipText(w.topic || w.title || '', 80)}`).join('\n') || '（无）'
  const talk = (Array.isArray(dialogue) ? dialogue : []).map((m) => `${m.role === 'user' ? '老板' : '大总管'}：${clipText(m.text, m.role === 'assistant' ? 900 : 700)}`).join('\n') || '（没有老板实际发言）'
  return [
    '你是同一个大总管换新会话时的整理员。下面给你（A）已经落盘的配置索引，和（B）旧大总管会话里老板实际说过的话及大总管对老板的文字回复。',
    '任务：只从 B 里找出“老板口头提过、或双方刚形成共识，但在 A 里找不到对应记录”的小事/临时偏好/待办/未答问题。A 里已经有的任务、习惯、关注项不要重复提；普通寒暄、已完成汇报、重复确认、情绪和旧闻也不要提。',
    '不要把这些线索说成已批准/已分配/已完成的正式任务；不要编造或推断过头；不确定的写成“需向老板确认：…”。绝不转述密码、token、密钥、账号凭据。',
    '只输出严格 JSON，不要 markdown 代码块：{"items":["简短中文线索1","简短中文线索2"]}。每条≤50字，最多8条；没有就 {"items":[]}。',
    '【A1 当前任务看板（未归档）】\n' + taskLines,
    '【A2 了解我/用户习惯】\n' + habitLines,
    '【A3 关注项】\n' + watchLines,
    '【B 旧会话最近实际对话（可能不完整）】\n' + talk,
  ].join('\n\n')
}

export function parseOralClues(text, { maxItems = 8 } = {}) {
  const s = String(text || '')
  const m = s.match(/\{[\s\S]*\}/)
  if (!m) return []
  let arr = []
  try { const j = JSON.parse(m[0]); arr = Array.isArray(j?.items) ? j.items : [] } catch { return [] }
  const out = []; const seen = new Set()
  for (const raw of arr) {
    if (typeof raw !== 'string') continue
    const x = clipText(redactOralSecrets(raw.replace(/^[-*\d.、\s]+/, '').trim()), 120)
    if (!x || /^(无|没有|暂无|无新增|\[已隐藏凭据\])$/.test(x) || seen.has(x)) continue
    seen.add(x); out.push(x)
    if (out.length >= Math.max(1, Number(maxItems) || 8)) break
  }
  return out
}

export function fallbackOralClues(dialogue = [], { maxItems = 5 } = {}) {
  const out = []
  for (const m of Array.isArray(dialogue) ? dialogue : []) {
    if (!m || m.role !== 'user') continue
    const x = clipText(redactOralSecrets(m.text || ''), 180)
    if (x) out.push(x)
  }
  return out.slice(-Math.max(1, Number(maxItems) || 5))
}

export function buildOwnerRolloverBootstrap(oldSid, reason = '', oralClues = []) {
  const clues = (Array.isArray(oralClues) ? oralClues : []).map((x) => clipText(redactOralSecrets(String(x || '')), 160)).filter(Boolean).slice(0, 8)
  const lines = [
    '[大总管 · 新会话上岗]',
    '你还是同一个大总管，老板没有换人，不是新任或继任；只是原会话太长，换一个干净的工作上下文继续，职责、权限、工作方式都不变。',
    `旧会话 id=${oldSid || '（未记录）'}，系统已归档；只作为历史查证来源，不要把旧会话摘要或你记得的旧状态当成现在的任务事实。`,
    '',
    '不用把旧聊天或全部资料读一遍。先按需读自己的持久配置：',
    '1. 任务看板：dazongguan_task action=list（看状态、下一步、待核对）；需要核对怀疑项再读对应档案。',
    '2. 了解我：dazongguan_habits（用户习惯/偏好）；持久用户资料和偏好也按需查。',
    '3. 只对在跑、等老板决定、暂停、待办任务按需 dazongguan_dossier action=get taskId=<id>；已完成/归档没有疑点不必全读。',
    '4. 以后每次心跳、每晚盘点都会带最新看板摘要；任务、档案、工具回执才是事实，旧台账只是摘要线索。',
    '5. 以后又遇到上下文太长或老板说换会话，可用 dazongguan_session action=rotate 再请求换一个同样的新会话。',
  ]
  if (clues.length) {
    lines.push(
      '',
      '【旧会话口头线索（从旧会话最近实际对话临时提炼，尚未落盘；只是提醒，不是事实/不是已批准任务）】',
      ...clues.map((x, i) => `${i + 1}. ${x}`),
      '处理：逐条对照任务看板/档案/了解我——确属老板口头要求或新偏好的，用对应工具补记到持久任务/档案/习惯并确认内容；已经落盘或重复的忽略；不确定的向老板确认；不要凭线索擅自重启服务、动业务数据或假装已派活。',
    )
  }
  lines.push(
    '',
    '职责照旧：先了解/核实再判断，重要信息写入任务/档案，派活回原 agent 原会话；对老板说人话。',
    '先简短对老板说一句「还是我，大总管；新会话已就绪，后续照常」，不用重新做自我介绍、欢迎或历史汇报；然后照常等老板吩咐/心跳。',
  )
  return lines.join('\n')
}
