// 旧大总管会话的口头线索：只读真实老板发言/助手文字，脱敏裁剪，交给受控 LLM 提炼未落盘小事。
import { findDshSessionLogFile, readDshLogText, parseDshSessionLog } from './dsh-session-log.js'

export function clipOwnerText(s, n) {
  const x = String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

export function redactOwnerSecrets(s) {
  return String(s || '')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[已隐藏凭据]')
    .replace(/((?:密码|密钥|私钥|令牌|验证码|password|passwd|passcode|secret|credential|token|api\s*key)\s*(?:是|为|is|[:：=])\s*)[^\s，。；;]{4,}/gi, '$1[已隐藏]')
}

// 返回按时间顺序的真实对话，最近 maxUser 个老板发言且总字符不超过 maxChars；已归档旧会话仍可按 id 读取。
export function readOwnerDialogue(sessionId, { dshHome = '', maxUser = 24, maxChars = 16000 } = {}) {
  const file = findDshSessionLogFile(sessionId, { dshHome })
  if (!file) return { messages: [], totalEntries: 0, totalUser: 0, truncated: false }
  let parsed
  try { parsed = parseDshSessionLog(readDshLogText(file)) } catch { return { messages: [], totalEntries: 0, totalUser: 0, truncated: false } }
  const entries = []
  for (const m of parsed.messages) {
    const limit = m.role === 'assistant' ? 900 : 700
    const text = clipOwnerText(redactOwnerSecrets(m.text), limit)
    if (text) entries.push({ role: m.role, text })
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
    ...activeTasks.map((t) => `- [${t.status || '?'}] ${clipOwnerText(t.title, 70)}｜下一步：${clipOwnerText(t.nextStep || t.nextNode || '', 80)}`),
    ...archivedTasks.map((t) => `- [已归档/${t.status || '?'}] ${clipOwnerText(t.title, 70)}`),
  ].join('\n') || '（无）'
  const habitLines = (Array.isArray(habits) ? habits : []).filter((h) => h && h.status !== 'retired').slice(0, 40).map((h) => `- ${clipOwnerText(h.statement || h.text || h.note || h, 120)}`).join('\n') || '（无）'
  const watchLines = (Array.isArray(watches) ? watches : []).filter((w) => w && w.enabled !== false).slice(0, 30).map((w) => `- ${clipOwnerText(w.topic || w.title || '', 80)}`).join('\n') || '（无）'
  const talk = (Array.isArray(dialogue) ? dialogue : []).map((m) => `${m.role === 'user' ? '老板' : '大总管'}：${clipOwnerText(m.text, m.role === 'assistant' ? 900 : 700)}`).join('\n') || '（没有老板实际发言）'
  return [
    '你是同一个大总管换新会话时的整理员。下面给你（A）已经落盘的配置索引，和（B）旧大总管会话里老板实际说过的话及大总管对老板的文字回复。',
    '任务：只从 B 里找出“老板口头提过、或双方刚形成共识，但在 A 里找不到对应记录”的小事/临时偏好/待办/未答问题。A 里已经有的任务、习惯、关注项不要重复提；普通寒暄、已完成汇报、重复确认、情绪和旧闻也不要提。',
    '不要把这些线索说成已批准/已分配/已完成的正式任务；不要编造或推断过头；不确定的写成“需向老板确认：…”。绝不转述密码、token、密钥、账号凭据。',
    '只输出严格 JSON，不要 markdown 代码块：{"items":["简短中文线索1","简短中文线索2"]}。每条≤50字，最多8条；没有就 {"items":[]}。',
    '【A1 当前任务看板（未归档 + 最近归档）】\n' + taskLines,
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
    const x = clipOwnerText(redactOwnerSecrets(raw.replace(/^[-*\d.、\s]+/, '').trim()), 120)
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
    const x = clipOwnerText(redactOwnerSecrets(m.text || ''), 180)
    if (x) out.push(x)
  }
  return out.slice(-Math.max(1, Number(maxItems) || 5))
}
