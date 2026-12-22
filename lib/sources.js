// 大总管 sources: IMAP mail (read-only), RSS/Atom feeds, Hacker News,
// local DSH session behaviour, and public social hot lists.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import { execFile, execSync } from 'node:child_process'

const UA = 'dsh-dazongguan/0.2 (+https://github.com/)'

export function hashId(prefix, key) {
  return `${prefix}:${createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}`
}

export async function fetchWithTimeout(url, options = {}, ms = 15000) {
  const signal = AbortSignal.timeout(ms)
  const res = await fetch(url, { ...options, signal, headers: { 'user-agent': UA, ...(options.headers || {}) } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)) } catch { return '' } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(Number(d)) } catch { return '' } })
    .replace(/&amp;/g, '&')
}

function stripTags(s) {
  const unwrapped = String(s ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ' ')
  return decodeEntities(unwrapped).replace(/\s+/g, ' ').trim()
}

function tag(block, names) {
  for (const n of names) {
    const m = block.match(new RegExp(`<${n}\\b[^>]*>([\\s\\S]*?)</${n}>`, 'i'))
    if (m) return m[1]
  }
  return ''
}

function atomLink(block) {
  const m = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i)
  if (m) return decodeEntities(m[1])
  return stripTags(tag(block, ['link']))
}

export function parseFeed(xml) {
  const items = []
  const blocks = String(xml).match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || []
  for (const block of blocks) {
    const title = stripTags(tag(block, ['title']))
    const link = atomLink(block)
    const dateRaw = stripTags(tag(block, ['pubDate', 'published', 'updated', 'dc:date']))
    const desc = stripTags(tag(block, ['description', 'summary', 'content'])).slice(0, 240)
    if (!title && !link) continue
    let date = 0
    if (dateRaw) { const t = Date.parse(dateRaw); if (Number.isFinite(t)) date = t }
    items.push({ title: title || link, link, summary: desc, date })
  }
  return items
}

export async function fetchRss(feed) {
  const url = typeof feed === 'string' ? feed : feed?.url
  const name = typeof feed === 'string' ? '' : (feed?.name || '')
  if (!url) return { ok: false, items: [], error: 'empty url' }
  try {
    const res = await fetchWithTimeout(url)
    const xml = await res.text()
    const items = parseFeed(xml).slice(0, 30).map((it) => ({
      id: hashId('feed', it.link || it.title),
      kind: 'feed',
      title: it.title.slice(0, 200),
      summary: it.summary,
      url: it.link,
      source: name ? `RSS · ${name}` : `RSS · ${new URL(url).hostname}`,
      createdAt: it.date || Date.now(),
      score: 1,
    }))
    return { ok: true, items, error: '' }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e) }
  }
}

export async function fetchHackerNews(limit = 8) {
  try {
    const top = await (await fetchWithTimeout('https://hacker-news.firebaseio.com/v0/topstories.json', {}, 15000)).json()
    const ids = Array.isArray(top) ? top.slice(0, 40) : []
    const items = []
    const queue = [...ids]
    async function worker() {
      while (queue.length) {
        const id = queue.shift()
        try {
          const it = await (await fetchWithTimeout(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, {}, 12000)).json()
          if (!it || it.type !== 'story' || !it.title) continue
          items.push({
            id: hashId('hn', String(id)),
            kind: 'hn',
            title: String(it.title).slice(0, 200),
            summary: `${it.score ?? 0} 分 · ${it.descendants ?? 0} 条评论${it.by ? ` · ${it.by}` : ''}`,
            url: it.url || `https://news.ycombinator.com/item?id=${id}`,
            source: 'Hacker News',
            createdAt: (Number(it.time) || Math.floor(Date.now() / 1000)) * 1000,
            score: 1.4 + Math.min(1, (Number(it.score) || 0) / 500),
          })
        } catch { /* skip one bad item */ }
      }
    }
    await Promise.all(Array.from({ length: 5 }, () => worker()))
    items.sort((a, b) => b.score - a.score)
    return { ok: true, items: items.slice(0, Math.max(1, limit)), error: '' }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e) }
  }
}

function fromLine(env) {
  const from = env?.from
  if (!Array.isArray(from) || !from.length) return ''
  const f = from[0]
  return f.name ? `${f.name} <${f.address ?? ''}>` : String(f.address ?? '')
}

function fmtShortDate(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function roughBody(source) {
  if (!source) return ''
  let text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source)
  // Strip headers and most MIME noise; keep readable text lines.
  const idx = text.indexOf('\n\n')
  if (idx >= 0) text = text.slice(idx)
  text = text.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  text = text.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ')
  return decodeEntities(text).replace(/\s+/g, ' ').trim().slice(0, 1200)
}

export async function fetchMail(mailSettings, pass) {
  const s = mailSettings || {}
  if (!s.enabled) return { ok: true, skipped: true, items: [], error: '' }
  if (!s.user || !pass) return { ok: false, items: [], error: '邮箱账号或授权码未配置' }
  let ImapFlow
  try { ({ ImapFlow } = await import('imapflow')) } catch (e) { return { ok: false, items: [], error: `imapflow 不可用：${String(e?.message || e)}` } }
  const client = new ImapFlow({
    host: s.host, port: s.port, secure: s.secure !== false, auth: { user: s.user, pass },
    logger: false, connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 40000,
    tls: { rejectUnauthorized: true },
  })
  client.on('error', () => {})
  let lock = null
  try {
    await client.connect()
    lock = await client.getMailboxLock(s.mailbox || 'INBOX')
    const since = new Date(Date.now() - (Number(s.lookbackDays) || 3) * 86400000)
    const keywords = (s.keywords || []).map((k) => String(k).toLowerCase()).filter(Boolean)
    const bodyMode = s.readMode === 'body'
    const rows = []
    const query = { uid: true, envelope: true, flags: true, internalDate: true }
    if (bodyMode) query.source = true
    for await (const msg of client.fetch({ since }, query)) {
      const env = msg.envelope || {}
      const subject = String(env.subject || '(无主题)')
      const from = fromLine(env)
      const unread = !(msg.flags && typeof msg.flags.has === 'function' && msg.flags.has('\\Seen'))
      const hay = `${subject} ${from}`.toLowerCase()
      const keyword = keywords.find((k) => hay.includes(k)) || ''
      const dateMs = env.date ? new Date(env.date).getTime() : (msg.internalDate ? new Date(msg.internalDate).getTime() : Date.now())
      const body = bodyMode ? roughBody(msg.source) : ''
      rows.push({
        id: hashId('mail', env.messageId || `${msg.uid}:${subject}:${dateMs}`),
        kind: 'mail',
        title: `${unread ? '[未读] ' : ''}${subject}`.slice(0, 200),
        summary: `来自 ${from || '未知发件人'} · ${fmtShortDate(dateMs)}${keyword ? ` · 命中「${keyword}」` : ''}${body ? ` · ${body.slice(0, 120)}` : ''}`,
        url: '',
        source: `邮件 · ${s.user}`,
        createdAt: Number.isFinite(dateMs) ? dateMs : Date.now(),
        score: 3 + (unread ? 0.4 : 0) + (keyword ? 1.2 : 0),
        meta: { from, fromAddress: env.from?.[0]?.address || '', subject, messageId: env.messageId || '', unread, keyword, body: body || undefined, uid: msg.uid },
      })
    }
    rows.sort((a, b) => b.createdAt - a.createdAt)
    return { ok: true, items: rows.slice(0, Number(s.maxMessages) || 20), error: '' }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e).slice(0, 200) }
  } finally {
    try { lock?.release() } catch {}
    try { await client.logout() } catch {}
  }
}

// ── Behaviour insight from local DSH session logs ──────────────────────────

const STOP_WORDS = new Set((
  'the and for you with this that have from are was will not but can all any how what when where which who why use using used please help want need make made get got just like more most some than then them they their there here been being into over also only very much should would could about after before while does done each other such your our its let lets dsh agent agents plugin plugins session sessions file files code test tests true false null undefined const let var function return import export async await error errors article url news http https www com html read comment comments points show new ' +
  '我们 你们 他们 她们 它们 帮我 这个 那个 一下 什么 怎么 没有 一个 就是 还是 然后 但是 因为 所以 需要 应该 已经 现在 如果 这些 那些 这样 那样 不是 是不 有没 的话 时候 东西 事情 问题 看看 知道 觉得 希望 能够 进行 使用 通过 以及 或者 而且 之后 之前 以后 以前 今天 明天 昨天 每天 一些 一点 多少 几个 这里 那里 自己 大家 别人 方式 方法 样子 感觉 真的 非常 比较 特别 直接 具体 主要 其实 可能 一般 经常 总是 一直 马上 接着 同时 另外 比如 例如 包括 关于 对于 根据 按照 由于 为了 除了 只是 只有 不仅 并且 不过 虽然 即使 无论 只要 除非 能不能 可不可以 要不要 是不是 有没有 怎么样 为什么 在哪里 哪个 哪些 帮我看看 帮我查 帮我做 帮我写 帮我找 告诉我 请问 谢谢 你好 老板 目前 可以 我们 你们 他们 不要 不会 不能 不用 不行 不了 想要 必须 愿意 认为 表示 说明 出现 发现 看到 听到 想到 打算 准备 开始 继续 完成 结束 处理 解决 支持 提供 实现 出来 起来 过来 下来 上去 进去 回去 一点 一次 一条 两个 三个 四个 五个 全部 部分 内容 输出 输入 要做 去做 来做 看一下 给我 给你 你看 我想 我要 帮我把 告诉 写一个 做一个 任何 当前 其它 是否 简短 不要做 请勿 尽量 本次 本轮 类似 相关 有关 以下 如下 上面 下面 前面 后面 文件 代码 时间 工具 功能 任务 方法 方式 问题 需求 结果 过程 用户 系统 数据 信息 文字 页面 接口 项目 产品 设计 开发 测试 修改 更新 调整 检查 确认 看看 试试 使用 运行 执行 调用 返回 报错 错误 成功 失败'
).split(/\s+/).filter(Boolean))

export function extractKeywords(text) {
  const out = new Set()
  const lower = String(text || '').toLowerCase()
  const en = lower.match(/[a-z][a-z0-9_-]{2,}/g) || []
  for (const w of en) if (w.length >= 3 && !STOP_WORDS.has(w)) out.add(w)
  const runs = lower.match(/[\u4e00-\u9fff]{2,}/g) || []
  for (const run of runs) {
    for (let i = 0; i + 2 <= run.length; i++) {
      const bg = run.slice(i, i + 2)
      if (!STOP_WORDS.has(bg)) out.add(bg)
    }
    for (let i = 0; i + 3 <= run.length; i++) {
      const tg = run.slice(i, i + 3)
      if (!STOP_WORDS.has(tg)) out.add(tg)
    }
  }
  return out
}

function walkSessionFiles(root) {
  const files = []
  if (!root || !fs.existsSync(root)) return files
  let workspaces = []
  try { workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return files }
  for (const ws of workspaces) {
    const wsDir = path.join(root, ws.name)
    let sessions = []
    try { sessions = fs.readdirSync(wsDir, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { continue }
    for (const s of sessions) {
      const sDir = path.join(wsDir, s.name)
      let entries = []
      try { entries = fs.readdirSync(sDir) } catch { continue }
      const f = entries.find((n) => n.endsWith('.jsonl.zstd')) || entries.find((n) => n.endsWith('.jsonl'))
      if (f) {
        const full = path.join(sDir, f)
        try { const st = fs.statSync(full); files.push({ file: full, mtimeMs: st.mtimeMs }) } catch {}
      }
    }
  }
  return files
}

function readSessionText(file) {
  const buf = fs.readFileSync(file)
  if (file.endsWith('.zstd')) return zlib.zstdDecompressSync(buf).toString('utf8')
  return buf.toString('utf8')
}

export function parseSession(file) {
  let text
  try { text = readSessionText(file) } catch { return null }
  const lines = text.split('\n').filter(Boolean)
  let header = null
  let title = ''
  const userTexts = []
  for (const line of lines) {
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.type === 'session' && !header) header = o
    else if (o.type === 'session/title' && o.data?.title) title = String(o.data.title)
    else if (o.type === 'user/message') {
      const kind = o.data?.source?.kind
      if (kind && kind !== 'user') continue
      const parts = Array.isArray(o.data?.content) ? o.data.content : []
      const t = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ')
      if (t) userTexts.push(t)
    }
  }
  return { header, title, userTexts }
}

export function scanSessions({ days = 7, maxFiles = 150, now = Date.now(), sessionsRoot } = {}) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const root = sessionsRoot || path.join(home, 'sessions')
  const all = walkSessionFiles(root)
  const windowMs = days * 86400000
  const recent = all.filter((f) => now - f.mtimeMs <= windowMs).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles)
  const sessions = []
  const kwSessions = new Map()
  const kwCount = new Map()
  for (let i = 0; i < recent.length; i++) {
    const parsed = parseSession(recent[i].file)
    if (!parsed) continue
    const cwd = parsed.header?.cwd || ''
    const ws = cwd ? path.basename(cwd) : '(未知工作区)'
    sessions.push({ id: parsed.header?.id || path.basename(path.dirname(recent[i].file)), title: parsed.title || '(未命名会话)', ws, cwd, mtimeMs: recent[i].mtimeMs })
    const seen = new Set()
    for (const t of parsed.userTexts) for (const kw of extractKeywords(t)) seen.add(kw)
    for (const kw of seen) {
      if (!kwSessions.has(kw)) kwSessions.set(kw, new Set())
      kwSessions.get(kw).add(i)
      kwCount.set(kw, (kwCount.get(kw) || 0) + 1)
    }
  }
  const wsCounts = new Map()
  for (const s of sessions) wsCounts.set(s.ws, (wsCounts.get(s.ws) || 0) + 1)
  const topWs = [...wsCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
  const topKw = [...kwSessions.entries()]
    .filter(([kw, set]) => set.size >= 2 && kw.length >= 2)
    .sort((a, b) => (b[1].size - a[1].size) || ((kwCount.get(b[0]) || 0) - (kwCount.get(a[0]) || 0)))
    .slice(0, 12)
    .map(([kw, set]) => ({ kw, sessions: set.size }))
  return { totalFiles: all.length, recent: sessions.length, sessions, topWorkspaces: topWs, topKeywords: topKw, days }
}

export function rangeToDays(range) {
  if (range === 'all') return 365
  if (range === '14d') return 14
  if (range === '30d') return 30
  return 7
}

export function buildInsightFindings(ins, now = Date.now()) {
  const items = []
  if (!ins || !ins.recent) return items
  const wsText = ins.topWorkspaces.map(([n, c]) => `${n}（${c} 个）`).join('、')
  const kwText = ins.topKeywords.slice(0, 6).map((k) => `${k.kw}（${k.sessions}）`).join('、')
  items.push({
    id: hashId('insight', `activity:${new Date(now).toISOString().slice(0, 10)}:${ins.recent}:${ins.topKeywords.slice(0, 3).map((k) => k.kw).join(',')}`),
    kind: 'insight',
    title: `最近 ${ins.days} 天你活跃在 ${ins.recent} 个会话里`,
    summary: `最常待：${wsText || '暂无'}。${kwText ? `反复提到：${kwText}。` : ''}`,
    url: '',
    source: '行为洞察 · 本地会话',
    createdAt: now,
    score: 2.2,
  })
  for (const k of ins.topKeywords.slice(0, 3)) {
    if (k.sessions < 3) continue
    items.push({
      id: hashId('insight', `kw:${k.kw}:${new Date(now).toISOString().slice(0, 10)}`),
      kind: 'insight',
      title: `「${k.kw}」在 ${k.sessions} 个会话里都出现过`,
      summary: `看起来最近你在反复处理和「${k.kw}」有关的事。`,
      url: '',
      source: '行为洞察 · 本地会话',
      createdAt: now,
      score: 1.8,
    })
  }
  return items.slice(0, 4)
}

export function collectInsight(settings, now = Date.now()) {
  try {
    const days = rangeToDays(settings?.analysisRange || '7d')
    const ins = scanSessions({ days, now })
    return { ok: true, items: buildInsightFindings(ins, now), error: '', stats: { recent: ins.recent, totalFiles: ins.totalFiles, ins } }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e) }
  }
}

// ── Public social hot lists ─────────────────────────────────────────────────

export async function fetchWeiboHot() {
  try {
    const res = await fetchWithTimeout('https://weibo.com/ajax/side/hotSearch', { headers: { referer: 'https://weibo.com/', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } }, 15000)
    const j = await res.json()
    if (j && j.ok !== 1) return { ok: false, items: [], error: 'weibo: unexpected response' }
    const list = j?.data?.realtime || []
    const items = list.slice(0, 20).map((x) => ({
      id: hashId('weibo', x.word || x.note || JSON.stringify(x)),
      kind: 'social',
      title: String(x.word || x.note || '').slice(0, 120),
      summary: `微博热搜${x.num ? ` · 热度 ${x.num}` : ''}${x.category ? ` · ${x.category}` : ''}`,
      url: `https://s.weibo.com/weibo?q=${encodeURIComponent(x.word || '')}`,
      source: '微博热搜',
      platform: 'weibo',
      createdAt: Date.now(),
      score: 1.6,
    })).filter((x) => x.title)
    return { ok: true, items, error: '' }
  } catch (e) { return { ok: false, items: [], error: String(e?.message || e) } }
}

// zhihu-cli (npm: zhihu-cli) stores its logged-in cookies in ~/.zhihu-cli/config.json.
// When present, use them for the web hot-list API; without them it returns 401.
function readZhihuCliCookie() {
  try {
    const p = process.env.ZHIHU_CLI_CONFIG || path.join(os.homedir(), '.zhihu-cli', 'config.json')
    if (!fs.existsSync(p)) return null
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    const ck = j.cookies && typeof j.cookies === 'object' ? j.cookies : null
    if (!ck || !ck.z_c0) return null
    return { cookie: Object.entries(ck).map(([k, v]) => `${k}=${v}`).join('; '), userAgent: j.userAgent || '' }
  } catch { return null }
}

export async function fetchZhihuHot() {
  try {
    const ck = readZhihuCliCookie()
    const headers = ck ? { cookie: ck.cookie, referer: 'https://www.zhihu.com/hot', ...(ck.userAgent ? { 'user-agent': ck.userAgent } : {}) } : {}
    const res = await fetchWithTimeout('https://www.zhihu.com/api/v3/feed/topstory/hot-lists/total?limit=30&desktop=true', { headers }, 15000)
    const j = await res.json()
    const list = Array.isArray(j?.data) ? j.data : []
    const items = list.slice(0, 20).map((x) => {
      const t = x?.target || {}
      return {
        id: hashId('zhihu', t.id || t.title || JSON.stringify(x)),
        kind: 'social',
        title: String(t.title || '').slice(0, 120),
        summary: `知乎热榜${x.detail_text ? ` · ${String(x.detail_text).slice(0, 80)}` : ''}`,
        url: t.url || (t.id ? `https://www.zhihu.com/question/${t.id}` : ''),
        source: '知乎热榜',
        platform: 'zhihu',
        createdAt: Date.now(),
        score: 1.6,
      }
    }).filter((x) => x.title)
    return { ok: true, items, error: '' }
  } catch (e) { return { ok: false, items: [], error: String(e?.message || e) } }
}

export async function fetchBilibiliHot() {
  try {
    const res = await fetchWithTimeout('https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1', { headers: { referer: 'https://www.bilibili.com/', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } }, 15000)
    const j = await res.json()
    if (j && j.code !== 0) return { ok: false, items: [], error: `bilibili code ${j.code}: ${j.message || ''}` }
    const list = j?.data?.list || []
    const items = list.slice(0, 20).map((x) => ({
      id: hashId('bili', String(x.bvid || x.aid || x.title)),
      kind: 'social',
      title: String(x.title || '').slice(0, 120),
      summary: `B站热门 · UP ${x.owner?.name || ''} · ${x.stat?.view ?? 0} 播放`,
      url: x.short_link_v2 || (x.bvid ? `https://www.bilibili.com/video/${x.bvid}` : ''),
      source: 'B站热门',
      platform: 'bilibili',
      createdAt: Date.now(),
      score: 1.5,
    })).filter((x) => x.title)
    return { ok: true, items, error: '' }
  } catch (e) { return { ok: false, items: [], error: String(e?.message || e) } }
}

export async function fetchSocial(kind) {
  if (kind === 'weibo') return fetchWeiboHot()
  if (kind === 'zhihu') return fetchZhihuHot()
  if (kind === 'bilibili') return fetchBilibiliHot()
  if (kind === 'x') return fetchXTimeline()
  return { ok: false, items: [], error: `unsupported social source: ${kind}` }
}

// X (Twitter) home timeline via the `xreach-cli` (npm: xreach-cli) cookie-based CLI.
// Auth lives in ~/.config/xfetch/session.json (written by `xreach auth set`).
let _xreachCli
function findXreachCli() {
  if (_xreachCli !== undefined) return _xreachCli
  const cands = []
  if (process.env.XREACH_CLI) cands.push(process.env.XREACH_CLI)
  try {
    const root = execSync('npm root -g', { timeout: 20000, windowsHide: true }).toString().trim()
    if (root) cands.push(path.join(root, 'xreach-cli', 'dist', 'cli.js'))
  } catch { /* ignore */ }
  try { cands.push(path.join(path.dirname(process.execPath), 'node_modules', 'xreach-cli', 'dist', 'cli.js')) } catch { /* ignore */ }
  for (const p of cands) { if (p && fs.existsSync(p)) { _xreachCli = p; return p } }
  _xreachCli = null
  return null
}

export async function fetchXTimeline(limit = 20) {
  try {
    const cli = findXreachCli()
    if (!cli) return { ok: false, items: [], error: '未安装 xreach-cli（npm i -g xreach-cli）' }
    if (!fs.existsSync(path.join(os.homedir(), '.config', 'xfetch', 'session.json'))) return { ok: false, items: [], error: 'X 未登录（xreach auth set）' }
    const args = [cli, 'home', '-n', String(limit), '--format', 'json']
    let stdout = ''
    const run = (nodeExe) => new Promise((resolve, reject) => {
      execFile(nodeExe, args, { timeout: 90000, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, out, serr) => {
        if (err) reject(new Error(String(serr || err.message || err).slice(0, 200)))
        else resolve(out)
      })
    })
    try { stdout = await run(process.env.XREACH_NODE || 'node') }
    catch { stdout = await run(process.execPath) }
    const j = JSON.parse(stdout)
    const list = Array.isArray(j?.items) ? j.items : (Array.isArray(j) ? j : [])
    const items = list.map((t) => {
      const u = t.user || {}
      const text = String(t.text || '').replace(/\s+/g, ' ').trim()
      const handle = u.screenName || ''
      return {
        id: hashId('x', String(t.id || text)),
        kind: 'social',
        platform: 'x',
        title: text.slice(0, 90) || '(图片/视频)',
        summary: `${u.name ? `${u.name}${handle ? ' @' + handle : ''}` : ''}${u.name ? ' · ' : ''}赞 ${t.likeCount || 0} · 转 ${t.retweetCount || 0} · 评 ${t.replyCount || 0}${text.length > 90 ? ' · ' + text.slice(90, 190) : ''}`,
        url: handle ? `https://x.com/${handle}/status/${t.id}` : `https://x.com/i/status/${t.id}`,
        source: 'X 时间线',
        createdAt: Date.parse(t.createdAt) || Date.now(),
        score: 1.6,
      }
    }).filter((x) => x.title)
    return { ok: true, items, error: '' }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e).slice(0, 160) }
  }
}

// DSH scheduled tasks (the host's own schedule store) — upcoming / overdue.
export function scanSchedules(now = Date.now()) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const file = path.join(home, 'storages', 'schedule.json')
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const tasks = j?.tables?.tasks || {}
    const out = []
    for (const k of Object.keys(tasks)) {
      const r = tasks[k]?.record
      if (!r?.id) continue
      const at = Date.parse(r.scheduledAt)
      if (!Number.isFinite(at)) continue
      const diff = at - now
      if (diff < -15 * 60000) {
        out.push({ id: hashId('sched-overdue', `${r.id}:${r.scheduledAt}`), kind: 'task', title: `定时任务已过期：${r.title || r.id}`, summary: `原定 ${new Date(at).toLocaleString('zh-CN')}，可能没跑。`, url: '', source: 'DSH 定时任务', createdAt: now, score: 2.4 })
      } else if (diff > 0 && diff <= 60 * 60000) {
        out.push({ id: hashId('sched-soon', `${r.id}:${r.scheduledAt}`), kind: 'task', title: `定时任务即将执行：${r.title || r.id}`, summary: `预计 ${new Date(at).toLocaleString('zh-CN')}（约 ${Math.max(1, Math.round(diff / 60000))} 分钟后）`, url: '', source: 'DSH 定时任务', createdAt: now, score: 2.0 })
      }
    }
    return out
  } catch { return [] }
}

// opencode sessions (SQLite) — failed / unfinished sessions in the last N days.
export async function scanOpencodeSessions(now = Date.now(), days = 7) {
  const dbPath = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db')
  if (!fs.existsSync(dbPath)) return { ok: false, items: [], error: 'opencode.db not found' }
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const since = now - days * 86400000
    const rows = db.prepare('select id, title, directory, time_updated, idle_outcome from session_v2 where time_archived is null and time_updated > ? order by time_updated desc limit 200').all(since)
    db.close()
    const items = []
    for (const r of rows) {
      const title = String(r.title || r.id || '').slice(0, 80)
      const when = new Date(Number(r.time_updated) || now).toLocaleString('zh-CN')
      if (r.idle_outcome === 'failed') {
        items.push({ id: hashId('oc-failed', `${r.id}:${r.time_updated}`), kind: 'task', title: `opencode 会话失败：${title}`, summary: `目录 ${r.directory || ''} · ${when}`, url: '', source: 'opencode', createdAt: Number(r.time_updated) || now, score: 2.3 })
      } else if (r.idle_outcome == null) {
        items.push({ id: hashId('oc-idle', `${r.id}:${r.time_updated}`), kind: 'task', title: `opencode 会话未收尾：${title}`, summary: `目录 ${r.directory || ''} · ${when}`, url: '', source: 'opencode', createdAt: Number(r.time_updated) || now, score: 2.0 })
      }
    }
    return { ok: true, items, error: '' }
  } catch (e) {
    return { ok: false, items: [], error: String(e?.message || e).slice(0, 120) }
  }
}
