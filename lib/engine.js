// 大总管 event engine: scheduler → sources → gate → decision → action → audit.
import crypto from 'node:crypto'
import os from 'node:os'
import { fetchHackerNews, fetchRss, fetchMail, collectInsight, fetchSocial, hashId, scanSchedules, scanOpencodeSessions } from './sources.js'
import { inQuietHours, localDateString } from './store.js'
import { createLlm } from './llm.js'
import { createSync } from './sync.js'
import { likeBilibili, postWeibo } from './social-actions.js'
import { notifyWindows } from './notify.js'
import { prepareInsight, summarizeSessions, finalizeInsight, AGENT_LABEL, STATUS_LABEL, habitsBrief, syncTasksFromLedger, buildHabitsInjection } from './insight.js'
import { meshFetch, meshStatusToTaskStatus, meshResultText } from './mesh.js'
import { opencodeLastReplyText } from './insight.js'

export function createEngine({ ctx, store, log = () => {} }) {
  const llm = createLlm(ctx, store)
  const sync = createSync({ store })
  const get = (name) => { try { return ctx.get(name) } catch { return undefined } }
  let running = false
  let tickTimer = null
  let bootTimer = null
  let lastTickAt = 0

  // ── credentials ──────────────────────────────────────────────────────────
  // DSH credentials: plugin records are `<scope>/<id>` keys (api-key kind), see
  // @deepseek-ai/dsh-credentials. Refs (env-var names) don't accept dots.
  const CRED_SCOPE = 'dsh-dazongguan'
  const mailKey = (id) => `${CRED_SCOPE}/mail-pass${id ? '-' + id : ''}`
  const credKey = (name) => `${CRED_SCOPE}/${String(name || '').replace(/^dazongguan\./, '').replace(/[^A-Za-z0-9-]+/g, '-').toLowerCase()}`
  async function readApiKey(key) {
    try { const c = get('credentials'); const r = await c?.readRecord?.(key); return r?.kind === 'api-key' ? (r.key || '') : '' } catch {}
    return ''
  }
  async function writeApiKey(key, value) {
    try { const c = get('credentials'); if (c?.modifyRecord) { await c.modifyRecord(key, () => ({ kind: 'api-key', key: String(value || '') })); return true } } catch {}
    return false
  }
  async function hasRecord(key) {
    try { const c = get('credentials'); const d = await c?.describeRecord?.(key); return !!d?.configured } catch {}
    return false
  }
  async function getMailPass(id = '') { return readApiKey(mailKey(id)) }
  async function setMailPass(value, id = '') { return writeApiKey(mailKey(id), value) }
  async function hasMailPass(id = '') { return hasRecord(mailKey(id)) }
  async function getCred(name) { return readApiKey(credKey(name)) }
  async function setCred(name, value) { return writeApiKey(credKey(name), value) }

  function mailAccount(settings, id) {
    if (!id) return settings.sources.mail
    return (settings.sources.mailAccounts || []).find((a) => a.id === id) || settings.sources.mail
  }

  // ── actions ──────────────────────────────────────────────────────────────
  function eventText(ev) {
    return `${ev.title}${ev.summary ? `\n${ev.summary}` : ''}${ev.url ? `\n${ev.url}` : ''}\n（来自大总管 · ${ev.source || ''}）`
  }

  async function deliverToSession(sessionId, text) {
    const sc = get('sessionController')
    if (!sessionId) throw new Error('未配置投递会话 sessionId')
    const content = [{ type: 'text', text }]
    const request = { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content }
    // Deliver as a scheduler-style context message (source.kind = schedule), NOT as
    // the user's own words: the session agent then answers the boss in its reply.
    if (sc?.commands?.prompt) {
      await sc.commands.prompt(request, { kind: 'schedule' })
      return true
    }
    let diag = { hasCommands: !!sc?.commands?.prompt }
    try {
      const agents = get('agents')
      diag.hasAgentsSvc = !!agents?.get
      let agent = agents?.get?.(sessionId)
      diag.found = !!agent
      if (!agent && sc?.resolveAgent) { diag.hasResolve = true; agent = await sc.resolveAgent(sessionId); diag.resolved = !!agent }
      diag.hasFollowup = !!agent?.followup
      if (agent?.followup) {
        agent.followup({ id: crypto.randomUUID(), role: 'user', content, source: { kind: 'schedule' } })
        try { const sessions = get('sessions'); diag.hasSessions = !!sessions?.flush; if (sessions?.flush && agent.session) await sessions.flush(agent.session); diag.flushed = true } catch (e) { diag.flushErr = String(e?.message || e).slice(0, 80) }
        diag.ok = true
        store.appendAudit({ type: 'deliver_path', ...diag })
        return true
      }
    } catch (e) { diag.err = String(e?.message || e).slice(0, 120) }
    store.appendAudit({ type: 'deliver_path', fallbackPrompt: true, ...diag })
    if (!sc?.prompt) throw new Error('sessionController 不可用')
    await sc.prompt(request, AbortSignal.timeout(20000))
    return true
  }

  async function createSessionAndPrompt(text, title) {
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt) throw new Error('sessionController 不可用')
    const settings = store.loadSettings()
    const cwd = settings.channels.newSessionCwd || os.homedir()
    const created = await sc.create({ cwd })
    const sid = created?.sessionId
    if (!sid) throw new Error('创建会话失败')
    await sc.prompt({ requestId: crypto.randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(20000))
    const st = store.loadState()
    st.trackedSessions = { ...(st.trackedSessions || {}), [sid]: { sessionId: sid, title: title || '任务会话', startedAt: Date.now(), status: 'running' } }
    store.saveState(st)
    return sid
  }

  async function sendMailReply(ev, settings) {
    const mail = mailAccount(settings, ev.meta?.accountId)
    const pass = await getMailPass(ev.meta?.accountId || '')
    if (!mail.user || !pass) throw new Error('邮箱账号/授权码未配置')
    const to = ev.meta?.fromAddress
    if (!to) throw new Error('这条事件没有可回复的发件人地址')
    let text = ''
    try {
      const r = await llm.complete(`请用中文为下面这封邮件写一段简短、得体的回复正文（只输出正文，不要主题）：\n主题：${ev.meta?.subject || ev.title}\n发件人：${ev.meta?.from || ''}\n正文摘要：${(ev.summary || '').slice(0, 500)}`, { maxTokens: 300 })
      text = r.text
    } catch { text = '收到，我看过了，稍后回复你。' }
    const nodemailer = await import('nodemailer')
    const host = mail.smtpHost || String(mail.host || '').replace(/^imap\./, 'smtp.')
    const transport = nodemailer.createTransport({ host, port: mail.smtpPort || 465, secure: mail.smtpSecure !== false, auth: { user: mail.user, pass } })
    const subject = /^re:/i.test(ev.meta?.subject || '') ? ev.meta.subject : `Re: ${ev.meta?.subject || ev.title}`
    await transport.sendMail({ from: mail.user, to, subject, text, inReplyTo: ev.meta?.messageId || undefined })
    return { ok: true, detail: 'mail-reply:' + to }
  }

  async function saveMailDraft(ev, settings) {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const dir = path.join(store.dataDir, 'drafts')
    fs.mkdirSync(dir, { recursive: true })
    const to = ev.meta?.fromAddress || ''
    const subject = /^re:/i.test(ev.meta?.subject || '') ? ev.meta.subject : `Re: ${ev.meta?.subject || ev.title}`
    let body = ''
    try {
      const r = await llm.complete(`请用中文为下面这封邮件写一段简短的回复草稿（只输出正文）：\n主题：${ev.meta?.subject || ev.title}\n发件人：${ev.meta?.from || ''}\n摘要：${(ev.summary || '').slice(0, 500)}`, { maxTokens: 300 })
      body = r.text
    } catch { body = '（草稿：请在此填写回复内容）' }
    const file = path.join(dir, `${Date.now()}.md`)
    fs.writeFileSync(file, `To: ${to}\nSubject: ${subject}\n\n${body}\n`, 'utf8')
    return { ok: true, detail: 'draft:' + file }
  }

  async function executeAction(ev, trigger, settings) {
    const action = ev.action || trigger?.action || 'A0'
    if (action === 'A0') return { ok: true, detail: 'inbox' }
    const text = eventText(ev)
    try {
      if (action === 'A4' && trigger?.params?.tool === 'mail.reply') return await sendMailReply(ev, settings)
      if (action === 'A4' && trigger?.params?.tool === 'mail.draft') return await saveMailDraft(ev, settings)
      if (action === 'A4' && trigger?.params?.tool === 'bilibili.like') {
        const cookie = await getCred('dazongguan.bilibili.cookie')
        return await likeBilibili(ev.url, cookie)
      }
      if (action === 'A4' && trigger?.params?.tool === 'weibo.post') {
        const cookie = await getCred('dazongguan.weibo.cookie')
        const tpl = trigger?.params?.text ? String(trigger.params.text) : ''
        let text = tpl ? tpl.replace('{event}', text).replace('{title}', ev.title).replace('{url}', ev.url || '') : `${ev.title}${ev.url ? ' ' + ev.url : ''}`
        if (!tpl) {
          try {
            const out = await llm.complete(`用中文写一条不超过 140 字的微博，分享下面这条内容（只输出正文）：\n${ev.title}\n${ev.summary || ''}\n${ev.url || ''}`, { maxTokens: 200 })
            if (out.text) text = out.text
          } catch { /* fall back to title + url */ }
        }
        return await postWeibo(text, cookie)
      }
      if (action === 'A1') {
        const sid = trigger?.params?.sessionId || settings.channels.sessionId
        if (!sid) return { ok: false, error: '未配置投递会话 sessionId' }
        await deliverToSession(sid, text)
        return { ok: true, detail: 'session:' + sid }
      }
      if (action === 'A2' || action === 'A4') {
        const sid = await createSessionAndPrompt(trigger?.params?.promptTemplate ? String(trigger.params.promptTemplate).replace('{event}', text) : text, ev.title)
        return { ok: true, detail: 'newsession:' + sid }
      }
      if (action === 'A3') {
        const urls = [settings.channels.notifyWebhook, settings.channels.imWebhook].filter(Boolean)
        const parts = []
        const errs = []
        for (const u of urls) {
          try {
            const res = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'dazongguan', title: ev.title, text, url: ev.url }), signal: AbortSignal.timeout(10000) })
            if (!res.ok) throw new Error(`webhook HTTP ${res.status}`)
            parts.push('webhook')
          } catch (e) { errs.push(String(e?.message || e)) }
        }
        if (settings.channels.windowsToast !== false) {
          const t = await notifyWindows(ev.title, (ev.summary || '').slice(0, 120))
          if (t.ok) parts.push('windows-toast'); else errs.push(t.error || 'toast failed')
        }
        if (!parts.length) return { ok: false, error: errs.join('; ') || '未配置通知通道（Webhook / Windows 通知）' }
        return { ok: true, detail: parts.join('+') }
      }
      return { ok: false, error: 'unknown action ' + action }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  }

  // ── digest ───────────────────────────────────────────────────────────────
  function buildDigestText(events, now = Date.now()) {
    const d = new Date(now)
    const p = (n) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    const groups = { mail: [], read: [], social: [], insight: [], task: [], other: [] }
    for (const e of events) {
      if (e.kind === 'mail') groups.mail.push(e)
      else if (e.kind === 'feed' || e.kind === 'hn') groups.read.push(e)
      else if (e.kind === 'social') groups.social.push(e)
      else if (e.kind === 'insight') groups.insight.push(e)
      else if (e.kind === 'task') groups.task.push(e)
      else groups.other.push(e)
    }
    const lines = [`📡 大总管 · ${stamp}`, '', `这次扫到 ${events.length} 条值得说的：`, '']
    const section = (title, arr) => { if (!arr.length) return; lines.push(`${title}（${arr.length}）`); for (const x of arr.slice(0, 6)) lines.push(`• ${x.title}${x.summary ? `\n  ${x.summary.slice(0, 120)}` : ''}${x.url ? `\n  ${x.url}` : ''}`); lines.push('') }
    section('📬 邮件', groups.mail)
    section('👀 值得一看', groups.read)
    section('🔥 热搜 / 帖子', groups.social)
    section('🪞 关于你', groups.insight)
    section('🗂 任务', groups.task)
    section('📌 其他', groups.other)
    lines.push('（来自大总管；打开 插件 → 大总管 可查看详情或忽略）')
    return lines.join('\n')
  }

  // Session prompt: a scheduler-style instruction to the 大总管 session agent —
  // the agent's reply is what the boss reads; we never speak as the boss.
  function buildSessionMessage(events, now = Date.now()) {
    return `[大总管巡检 · ${new Date(now).toLocaleString('zh-CN')}] 这次发现 ${events.length} 条值得说的事项：\n\n${buildDigestText(events, now)}\n\n请以「大总管」的口吻向老板汇报这些事（挑重点、简洁），并问他打算怎么处理。不要替老板做决定，等他回复后再行动。`
  }

  // 每批投递后弹一条 Windows toast 汇总（A1 + toast；不逐条轰炸）
  async function toastBatch(added, settings, label = '大总管巡检') {
    try {
      if (!added || !added.length || settings.channels?.windowsToast === false) return
      const top = added.slice(0, 3).map((e) => e.title || '').filter(Boolean).join('；')
      const tr = await notifyWindows(`${label} · ${added.length} 条新事项`, top.slice(0, 180))
      store.appendAudit({ type: 'toast', label, count: added.length, ok: !!tr?.ok, error: tr && !tr.ok ? String(tr.error || '').slice(0, 120) : undefined })
    } catch (e) { store.appendAudit({ type: 'toast_error', error: String(e?.message || e).slice(0, 120) }) }
  }

  // Deliver one batch of newly added events to the bound 大总管 session (A1).
  async function deliverBatch(added, trigger, settings, now) {
    const sid = trigger.params?.sessionId || settings.channels.sessionId
    if (!sid) { store.appendAudit({ type: 'deliver_error', triggerId: trigger.id, error: '未配置投递会话 sessionId' }); return false }
    try {
      await deliverToSession(sid, buildSessionMessage(added, now))
      for (const ev of added) { store.updateEvent(ev.id, { delivered: true, delivery: 'session' }); ev.delivered = true }
      await toastBatch(added, settings, '大总管巡检')
      return true
    } catch (e) {
      store.appendAudit({ type: 'deliver_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) })
      return false
    }
  }

  // Create the long-lived 大总管 session once (first use after install). Every
  // later patrol / event notification is delivered into this same session (A1).
  async function ensureOwnerSession() {
    const settings = store.loadSettings()
    if (settings.channels.sessionId) return settings.channels.sessionId
    if (!settings.onboardingDone) return ''
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt) return ''
    const st = store.loadState()
    const now = Date.now()
    if (st.ownerSessionTryAt && now - st.ownerSessionTryAt < 10 * 60000) return ''
    st.ownerSessionTryAt = now
    store.saveState(st)
    try {
      const cwd = settings.channels.newSessionCwd || os.homedir()
      const created = await sc.create({ cwd })
      const sid = created?.sessionId
      if (!sid) throw new Error('create returned no sessionId')
      try { if (sc.rename) await sc.rename({ sessionId: sid, title: '大总管' }) } catch { /* optional */ }
      const welcome = '[大总管上线] 这是「大总管」的专属通知会话：以后每次巡检（邮件、订阅、热搜、任务等）发现值得说的事，都会把待处理清单发到这里。\n请以「大总管」的口吻向老板简单打个招呼，说明以后会在这个会话里汇报并询问他想怎么处理。'
      await deliverToSession(sid, welcome)
      const backlog = store.loadEvents().filter((e) => e.status === 'new' || e.status === 'awaiting_confirm')
      if (backlog.length) {
        const recent = backlog.slice(-30)
        try {
          await deliverToSession(sid, buildSessionMessage(recent, now))
          for (const ev of recent) store.updateEvent(ev.id, { delivered: true, delivery: 'session' })
        } catch { /* backlog delivery is best-effort */ }
      }
      store.saveSettings({ channels: { sessionId: sid } })
      store.appendAudit({ type: 'owner_session_created', sessionId: sid })
      return sid
    } catch (e) {
      store.appendAudit({ type: 'owner_session_error', error: String(e?.message || e).slice(0, 160) })
      return ''
    }
  }

  // ── source collection ────────────────────────────────────────────────────
  async function collectCandidates(scope, settings, opts = {}) {
    const errors = {}
    const items = []
    let insightNote = ''
    const s = settings.sources
    const wantAll = scope === 'all'
    if (wantAll || scope === 'mail') {
      const accounts = [{ id: '', ...s.mail }, ...(Array.isArray(s.mailAccounts) ? s.mailAccounts : [])]
      for (const acc of accounts) {
        if (!acc.enabled) continue
        const pass = await getMailPass(acc.id || '')
        const r = await fetchMail({ ...acc, enabled: true }, pass)
        if (!r.ok) errors[acc.id ? `mail:${acc.id}` : 'mail'] = r.error
        for (const it of r.items) it.meta = { ...(it.meta || {}), accountId: acc.id || '', accountName: acc.name || '' }
        items.push(...r.items)
      }
    }
    if (wantAll || scope === 'rss') {
      for (const feed of s.rss || []) {
        const r = await fetchRss(feed)
        if (!r.ok) errors[`feed:${feed.url}`] = r.error
        items.push(...r.items)
      }
    }
    if (wantAll || scope === 'hn') {
      if (s.hackerNews) {
        const r = await fetchHackerNews(8)
        if (!r.ok) errors.hn = r.error
        items.push(...r.items)
      }
    }
    if (scope === 'session' && s.session) {
      try {
        const now = Date.now()
        const lg = store.loadLedger()
        if (lg.job?.status === 'running') {
          insightNote = `行为洞察分析中（${lg.job.done || 0}/${lg.job.total || 0}）`
        } else {
          const prep = await prepareInsight(store, settings, now)
          for (const [k, v] of Object.entries(prep.errors || {})) errors[`insight:${k}`] = String(v)
          if (prep.need.length > 0) {
            const job = { status: 'running', phase: 'summarize', total: prep.need.length, done: 0, startedAt: now, updatedAt: now, queue: prep.need.map((s) => s.key) }
            store.saveLedger({ ...prep.ledger, sessions: prep.cache, job })
            store.appendAudit({ type: 'insight_job_started', total: prep.need.length, days: prep.days })
            insightNote = `开始分析 ${prep.need.length} 个会话（后台进行，可看进度）`
            void insightJobLoop()
          } else {
            const ledger = await finalizeInsight({ llm, settings, store, now, audit: (e) => store.appendAudit(e) })
            syncInsightTasks(ledger)
            await deliverInsightSummary(ledger, now)
            store.appendAudit({ type: 'insight_updated', items: (ledger.items || []).length, sessions: ledger.sessionCount })
            insightNote = `更新 ${(ledger.items || []).length} 个工作项（已发汇总到会话，不进收件箱）`
          }
        }
      } catch (e) {
        errors.insight = String(e?.message || e).slice(0, 160)
        store.appendAudit({ type: 'insight_error', error: String(e?.message || e).slice(0, 160) })
      }
    }
    if (wantAll || scope === 'social') {
      for (const kind of ['weibo', 'zhihu', 'bilibili', 'x']) {
        if (s.social?.[kind]) {
          const r = await fetchSocial(kind)
          if (!r.ok) errors[kind] = r.error
          items.push(...r.items)
        }
      }
    }
    return { items, errors, note: insightNote }
  }

  // ── 行为洞察：汇总投递（不进收件箱） + 后台任务（首次全量 / 增量） ─────────
  async function deliverInsightSummary(ledger, now) {
    try {
      const settings = store.loadSettings()
      const sid = settings.channels?.sessionId
      const list = ledger.items || []
      const cont = list.filter((x) => x.status === 'continue')
      const wait = list.filter((x) => x.status === 'waiting')
      const done = list.filter((x) => x.status === 'done')
      const habits = store.loadHabits()
      const active = (habits.habits || []).filter((h) => h.status !== 'retired')
      const lines = []
      lines.push(`[行为洞察 · ${new Date(now).toLocaleString('zh-CN')}] 台账已更新（不进收件箱）：需要继续推进 ${cont.length} 项 · 等待中 ${wait.length} 项 · 已完成 ${done.length} 项。`)
      if (cont.length) lines.push(`需要继续推进：${cont.map((x) => x.title).join('；')}`)
      if (wait.length) lines.push(`等待中：${wait.map((x) => x.title).join('；')}`)
      if (done.length) lines.push(`已完成（可归档）：${done.map((x) => x.title).join('；')}`)
      if (active.length) lines.push(`用户习惯 ${active.length} 条：${habitsBrief(habits, 5)}`)
      lines.push('详细台账见「行为洞察」页；任务看板已同步。请以「大总管」的口吻向老板简短汇报（挑重点，不要逐条复述）。')
      const text = lines.join('\n')
      if (!sid) { store.appendAudit({ type: 'insight_deliver_skip', reason: 'no sessionId' }); return false }
      await deliverToSession(sid, text)
      store.appendAudit({ type: 'insight_delivered', items: list.length })
      return true
    } catch (e) {
      store.appendAudit({ type: 'insight_deliver_error', error: String(e?.message || e).slice(0, 160) })
      return false
    }
  }

  function syncInsightTasks(ledger) {
    try {
      const r = syncTasksFromLedger(store.loadTasks(), ledger)
      if (r.changed) store.saveTasks(r.tasks)
      store.appendAudit({ type: 'insight_tasks_synced', items: (ledger.items || []).length, changed: r.changed })
    } catch (e) { store.appendAudit({ type: 'insight_tasks_error', error: String(e?.message || e).slice(0, 160) }) }
  }

  let insightJobActive = false
  async function insightJobLoop() {
    if (insightJobActive) return
    insightJobActive = true
    try {
      for (let i = 0; i < 1000; i++) {
        const settings = store.loadSettings()
        const lg = store.loadLedger()
        if (lg.job?.status !== 'running') break
        const now = Date.now()
        const prep = await prepareInsight(store, settings, now)
        let job0 = { ...(prep.ledger.job || {}) }
        if (!Array.isArray(job0.queue)) {
          // 兼容旧 job / 重载后续跑：用当前未摘要的会话重建队列
          job0.queue = prep.need.map((s) => s.key)
          job0.total = (Number(job0.done) || 0) + job0.queue.length
        }
        if (!job0.queue.length) {
          const job = { ...job0, phase: 'merge', updatedAt: now }
          store.saveLedger({ ...prep.ledger, sessions: prep.cache, job })
          const ledger = await finalizeInsight({ llm, settings, store, now, audit: (e) => store.appendAudit(e) })
          syncInsightTasks(ledger)
          await deliverInsightSummary(ledger, Date.now())
          store.appendAudit({ type: 'insight_updated', items: (ledger.items || []).length, sessions: ledger.sessionCount })
          break
        }
        const keys = job0.queue.slice(0, 8)
        const byKey = new Map(prep.sessions.map((s) => [s.key, s]))
        const batch = keys.map((k) => byKey.get(k)).filter(Boolean)
        const cache = prep.cache
        const n = batch.length ? await summarizeSessions({ llm, sessions: batch, cache, audit: (e) => store.appendAudit(e) }) : 0
        if (batch.length && n === 0) {
          const cur0 = store.loadLedger()
          store.saveLedger({ ...cur0, job: { ...(cur0.job || {}), status: 'error', error: '会话摘要失败（LLM 无输出）', updatedAt: Date.now() } })
          store.appendAudit({ type: 'insight_job_error', error: 'summary failed' })
          break
        }
        const rest = job0.queue.slice(keys.length)
        const job = { ...job0, status: 'running', phase: 'summarize', queue: rest, done: Math.max(0, (Number(job0.total) || 0) - rest.length), updatedAt: Date.now() }
        store.saveLedger({ ...prep.ledger, sessions: { ...(prep.ledger.sessions || {}), ...cache }, job })
        await new Promise((r) => setTimeout(r, 200))
      }
    } catch (e) {
      store.appendAudit({ type: 'insight_job_error', error: String(e?.message || e).slice(0, 160) })
      try { const lg = store.loadLedger(); store.saveLedger({ ...lg, job: { ...(lg.job || {}), status: 'error', error: String(e?.message || e).slice(0, 160), updatedAt: Date.now() } }) } catch { /* ignore */ }
    } finally {
      insightJobActive = false
    }
  }

  async function checkPendingSessions() {
    const sc = get('sessionController')
    if (!sc?.list) return []
    let list = []
    try { const r = await sc.list({}, AbortSignal.timeout(8000)); list = r?.items || [] } catch { return [] }
    const sorted = [...list].filter((x) => !x.blank && x.updatedAt).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 15)
    const out = []
    for (const s of sorted) {
      try {
        const st = await sc.state({ sessionId: s.sessionId }, AbortSignal.timeout(5000))
        if (st?.pendingInput?.length) {
          out.push({ id: hashId('pending', `${s.sessionId}:${st.pendingInput.join(',')}:${Math.floor(s.updatedAt / 60000)}`), kind: 'task', title: `会话在等你：${s.sessionId}`, summary: `待处理：${st.pendingInput.join('、')} · ${new Date(s.updatedAt).toLocaleString('zh-CN')}`, url: '', source: '会话状态', createdAt: Date.now(), score: 2.5 })
        }
      } catch { /* ignore one session */ }
    }
    return out
  }

  async function checkTrackedSessions() {
    const sc = get('sessionController')
    if (!sc?.state) return []
    const state = store.loadState()
    const tracked = state.trackedSessions || {}
    const out = []
    let changed = false
    for (const [sid, info] of Object.entries(tracked)) {
      try {
        const st = await sc.state({ sessionId: sid }, AbortSignal.timeout(5000))
        if (!st.running && info.status === 'running') {
          info.status = 'done'
          changed = true
          out.push({ id: hashId('job', sid + ':done'), kind: 'task', title: `任务会话结束：${info.title}`, summary: '会话已停止运行（可能完成或中断），点开查看结果。', url: '', source: '任务会话', createdAt: Date.now(), score: 2.2 })
        }
      } catch { /* ignore */ }
    }
    if (changed) { state.trackedSessions = tracked; store.saveState(state) }
    return [...out, ...scanSchedules()]
  }

  // ── ingest ───────────────────────────────────────────────────────────────
  async function ingest(candidates, trigger, settings, opts = {}) {
    const now = opts.now || Date.now()
    const state = store.loadState()
    const existing = store.loadEvents()
    const seen = new Set(existing.filter((e) => now - (e.foundAt || e.createdAt || 0) < 7 * 86400000).map((e) => e.dedupeKey))
    const today = localDateString(new Date(now))
    let sentToday = state.sentDate === today ? state.sentCount : 0
    const interests = (settings.interests || []).map((k) => k.toLowerCase()).filter(Boolean)
    const sorted = [...(candidates || [])].filter((c) => c && c.title).sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
    const added = []
    let llmUsed = 0

    for (const c of sorted) {
      const key = c.id || hashId('cand', (c.title || '') + (c.url || ''))
      if (seen.has(key)) continue
      if (inQuietHours(new Date(now), settings.quiet) && !opts.manual) continue
      if (settings.dailyLimit > 0 && sentToday >= settings.dailyLimit) continue
      let score = Number(c.score) || 1
      const hay = `${c.title} ${c.summary || ''}`.toLowerCase()
      let hits = 0
      for (const k of interests) if (hay.includes(k)) hits += 1
      score += Math.min(3, hits * 1.2)
      const age = now - (c.createdAt || now)
      if (age <= 86400000) score += 0.8
      else if (age <= 3 * 86400000) score += 0.3
      c.score = Math.round(score * 100) / 100

      // LLM judgement for the top few candidates per run.
      let llmJudge = null
      if (settings.llm.enabled && opts.useLlm !== false && llmUsed < 3 && !c.noJudge && llm.budgetLeft(settings, store.loadState())) {
        try {
          llmJudge = await llm.judge(c)
          llmUsed += 1
          if (llmJudge && llmJudge.worth === false) {
            store.appendAudit({ type: 'llm_skip', triggerId: trigger.id, title: c.title, reason: llmJudge.reason })
            continue
          }
          if (llmJudge && llmJudge.score != null) c.score = Math.round((c.score + llmJudge.score / 10) * 100) / 100
        } catch (e) {
          store.appendAudit({ type: 'llm_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 120) })
        }
      }

      const level = trigger.level || 'L1'
      const mode = settings.levels[level] || 'auto'
      let status = mode === 'deny' ? 'denied' : mode === 'confirm' ? 'awaiting_confirm' : 'new'
      const ev = {
        id: hashId('ev', `${key}:${trigger.id}`),
        dedupeKey: key,
        triggerId: trigger.id,
        kind: c.kind || 'watch',
        title: String(c.title).slice(0, 200),
        summary: String(c.summary || '').slice(0, 600),
        url: String(c.url || ''),
        source: String(c.source || ''),
        score: c.score,
        createdAt: c.createdAt || now,
        foundAt: now,
        status,
        level,
        action: opts.forceAction || trigger.action || 'A0',
        llm: llmJudge || undefined,
        meta: c.meta || undefined,
      }
      if (!store.addEvent(ev)) continue
      seen.add(key)
      added.push(ev)
      if (status === 'new' && ev.action !== 'A0' && opts.execute !== false && !opts.deferAction) {
        const r = await executeAction(ev, trigger, settings)
        store.updateEvent(ev.id, r.ok ? { delivered: true, delivery: r.detail } : { deliveryError: r.error })
        ev.delivered = r.ok; ev.delivery = r.detail; ev.deliveryError = r.error
      }
      store.appendAudit({ type: 'event_added', triggerId: trigger.id, eventId: ev.id, kind: ev.kind, title: ev.title, score: ev.score, status })
    }

    if (added.length) {
      const st = store.loadState()
      if (st.sentDate !== today) { st.sentDate = today; st.sentCount = 0 }
      st.sentCount += added.length
      store.saveState(st)
    }
    return added
  }

  // ── trigger runner ───────────────────────────────────────────────────────
  function dueForTrigger(trigger, settings, state, now) {
    const last = Number(state.triggerLastRun?.[trigger.id]) || 0
    const sch = trigger.schedule
    if (trigger.kind === 'schedule') {
      if (!sch) return false
      if (sch.type === 'interval') return now - last >= sch.minutes * 60000
      if (sch.type === 'daily') {
        const [h, m] = String(sch.time || '09:00').split(':').map(Number)
        const t = new Date(now)
        const target = new Date(t.getFullYear(), t.getMonth(), t.getDate(), h, m, 0, 0).getTime()
        return now >= target && last < target
      }
      return false
    }
    const defaultPoll = { mail: 5, rss: 30, session: 1440, task: 5, social: 30, hn: 30, watch: 30 }
    const minutes = sch?.type === 'interval' ? sch.minutes : (defaultPoll[trigger.kind] || 30)
    return now - last >= minutes * 60000
  }

  // E9 任务看板巡检：到期（due）提醒 + 卡住（stallDays 天没变化）提醒 → 投递会话 + toast
  async function runTaskBoardWatch(trigger, settings, now = Date.now()) {
    const stallDays = Number(settings.tasks?.stallDays) || 3
    const day = localDateString(new Date(now))
    const tasks = store.loadTasks()
    const hits = []
    for (const tk of tasks) {
      if (!tk || tk.status === 'done') continue
      if (tk.due) {
        const due = String(tk.due).trim().slice(0, 10)
        if (/^\d{4}-\d{2}-\d{2}$/.test(due) && due <= day && tk.dueRemindedDate !== day) hits.push({ t: tk, kind: 'due', due })
      }
      const last = Number(tk.updatedAt || tk.createdAt || 0)
      if (last && now - last > stallDays * 86400000) {
        const lr = Number(tk.stallRemindedAt || 0)
        if (!lr || now - lr > stallDays * 86400000) hits.push({ t: tk, kind: 'stall', stale: Math.max(1, Math.floor((now - last) / 86400000)) })
      }
    }
    if (!hits.length) return '任务看板巡检：无到期/卡住'
    const lines = hits.map((h) => h.kind === 'due' ? `⏰ 到期（${h.due}）：${h.t.title}` : `⏳ 卡住 ${h.stale} 天：${h.t.title}${h.t.nextStep ? '（下一步：' + h.t.nextStep + '）' : ''}`)
    for (const h of hits) { if (h.kind === 'due') h.t.dueRemindedDate = day; else h.t.stallRemindedAt = now }
    store.saveTasks(tasks)
    store.appendAudit({ type: 'task_board_reminder', count: hits.length, kinds: hits.map((h) => h.kind).join(',') })
    const sid = trigger.params?.sessionId || settings.channels.sessionId
    if (sid) {
      const text = `[大总管 · 任务看板巡检] 有 ${hits.length} 条任务要提醒老板：\n${lines.join('\n')}\n\n请以「大总管」的口吻向老板简短汇报并建议下一步。`
      try { await deliverToSession(sid, text) } catch (e) { store.appendAudit({ type: 'deliver_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) }) }
    }
    try {
      if (settings.channels?.windowsToast !== false) {
        const tr = await notifyWindows(`大总管 · ${hits.length} 条任务到期/卡住`, lines.join('；').slice(0, 180))
        store.appendAudit({ type: 'toast', label: '任务看板巡检', count: hits.length, ok: !!tr?.ok })
      }
    } catch (e) { store.appendAudit({ type: 'toast_error', error: String(e?.message || e).slice(0, 120) }) }
    return `任务看板巡检：提醒 ${hits.length} 条（到期 ${hits.filter((h) => h.kind === 'due').length}、卡住 ${hits.filter((h) => h.kind === 'stall').length}）`
  }

  async function runTrigger(trigger, opts = {}) {
    const settings = store.loadSettings()
    const now = opts.now || Date.now()
    store.appendAudit({ type: 'trigger_start', triggerId: trigger.id, kind: trigger.kind, manual: !!opts.manual })
    let summary = ''
    try {
      if (trigger.kind === 'task' && trigger.params?.watch === 'board') {
        summary = await runTaskBoardWatch(trigger, settings, now)
      } else if (trigger.kind === 'task') {
        let items
        if (trigger.params?.watch === 'pending') {
          items = await checkPendingSessions()
          try { const oc = await scanOpencodeSessions(); if (oc.ok) items.push(...oc.items); else store.appendAudit({ type: 'opencode_scan_error', error: oc.error }) } catch (e) { store.appendAudit({ type: 'opencode_scan_error', error: String(e?.message || e).slice(0, 120) }) }
        } else {
          items = await checkTrackedSessions()
        }
        const defer = trigger.action === 'A1'
        const added = await ingest(items, trigger, settings, { manual: opts.manual, now, deferAction: defer })
        if (defer && added.length) await deliverBatch(added, trigger, settings, now)
        summary = `任务巡检：发现 ${added.length} 条`
      } else if (trigger.kind === 'schedule') {
        const { items, errors } = await collectCandidates(trigger.params?.scope || 'all', settings)
        const added = await ingest(items, trigger, settings, { manual: opts.manual, now, execute: false, forceAction: 'A0' })
        summary = `巡检：新增 ${added.length} 条${Object.keys(errors).length ? `；来源错误：${Object.keys(errors).join(',')}` : ''}`
        if (added.length) {
          const text = buildDigestText(added, now)
          const digest = { id: `digest:${now}`, at: now, text, itemIds: added.map((e) => e.id), count: added.length, triggerId: trigger.id }
          if (trigger.action === 'A1') {
            const sid = trigger.params?.sessionId || settings.channels.sessionId
            if (sid) {
            try { await deliverToSession(sid, buildSessionMessage(added, now)); digest.delivered = true } catch (e) { digest.deliveryError = String(e?.message || e) }
            }
          }
          store.addDigest(digest)
          await toastBatch(added, settings, '大总管巡检')
        }
      } else if (trigger.kind === 'watch') {
        const { items, errors } = await collectCandidates('all', settings)
        const kws = (trigger.params?.keywords || []).map((k) => String(k).toLowerCase()).filter(Boolean)
        const filtered = kws.length ? items.filter((c) => kws.some((k) => `${c.title} ${c.summary || ''}`.toLowerCase().includes(k))) : items
        const defer = trigger.action === 'A1'
        const added = await ingest(filtered, trigger, settings, { manual: opts.manual, now, deferAction: defer })
        if (defer && added.length) await deliverBatch(added, trigger, settings, now)
        summary = `自定义 watch：命中 ${added.length} 条`
      } else {
        const scope = trigger.kind === 'mail' ? 'mail' : trigger.kind === 'rss' ? 'rss' : trigger.kind === 'hn' ? 'hn' : trigger.kind === 'session' ? 'session' : trigger.kind === 'social' ? 'social' : 'all'
        const { items, errors, note } = await collectCandidates(scope, settings, { llmInsight: trigger.kind === 'session' })
        let filtered = items
        if (trigger.kind === 'social' && trigger.params?.platform) {
          const p = String(trigger.params.platform).toLowerCase()
          filtered = items.filter((c) => String(c.platform || '').toLowerCase() === p || (c.source || '').toLowerCase().includes(p) || (c.id || '').includes(p))
        }
        const defer = trigger.action === 'A1'
        const added = await ingest(filtered, trigger, settings, { manual: opts.manual, now, deferAction: defer })
        if (defer && added.length) await deliverBatch(added, trigger, settings, now)
        summary = note ? `${trigger.name}：${note}` : `${trigger.name}：新增 ${added.length} 条${Object.keys(errors).length ? `；来源错误：${Object.keys(errors).join(',')}` : ''}`
      }
    } catch (e) {
      summary = `出错：${String(e?.message || e).slice(0, 160)}`
      store.appendAudit({ type: 'trigger_error', triggerId: trigger.id, error: String(e?.message || e) })
    }
    const st = store.loadState()
    st.triggerLastRun = { ...(st.triggerLastRun || {}), [trigger.id]: Date.now() }
    st.lastRunAt = Date.now()
    st.lastRunSummary = summary
    store.saveState(st)
    store.appendAudit({ type: 'trigger_done', triggerId: trigger.id, summary })
    return { ok: true, summary }
  }

  // ── 派活任务跟踪（mesh → 任务看板：状态 / 结果 / 完成后通知大总管会话） ──
  let lastMeshTrackAt = 0
  async function trackDispatchTasks(now = Date.now()) {
    if (now - lastMeshTrackAt < 60000) return { checked: 0 }
    lastMeshTrackAt = now
    const tasks = store.loadTasks()
    const pending = tasks.filter((t) => t.source === 'dispatch' && t.meshTaskId && !t.trackedDone)
    if (!pending.length) return { checked: 0 }
    const finals = []
    let changed = 0
    for (const t of pending) {
      try {
        const mt = await meshFetch('/tasks/' + encodeURIComponent(t.meshTaskId), { timeoutMs: 8000 })
        const mapped = meshStatusToTaskStatus(mt.status)
        const patch = {}
        if (t.status !== mapped) patch.status = mapped
        if (t.meshStatus !== mt.status) patch.meshStatus = mt.status
        let resText = meshResultText(mt).slice(0, 800)
        if (!resText && mt.status === 'done' && t.agent === 'opencode' && mt.result && mt.result.sessionId) {
          try { resText = (await opencodeLastReplyText(mt.result.sessionId)).slice(0, 800) } catch { /* ignore */ }
        }
        if (resText && t.resultSummary !== resText) patch.resultSummary = resText
        if (mt.error && t.error !== String(mt.error).slice(0, 300)) patch.error = String(mt.error).slice(0, 300)
        let nextStep = t.nextStep
        if (mt.status === 'running') nextStep = `正在执行（${t.agent}）`
        else if (mt.status === 'done') nextStep = ''
        else if (mt.status === 'error') nextStep = `派活失败：${String(mt.error || '未知错误').slice(0, 120)}（可在会话里让大总管重试）`
        if (nextStep !== t.nextStep) patch.nextStep = nextStep
        if (mt.status === 'done' || mt.status === 'error') {
          if (!t.notified) { finals.push(t); patch.notified = true }
          patch.trackedDone = true
        }
        if (Object.keys(patch).length) { Object.assign(t, patch); t.updatedAt = now; changed += 1 }
      } catch (e) {
        store.appendAudit({ type: 'mesh_track_error', taskId: t.meshTaskId, error: String(e?.message || e).slice(0, 160) })
      }
    }
    if (changed) store.saveTasks(tasks)
    if (finals.length) {
      try {
        const sid = store.loadSettings().channels?.sessionId
        if (sid) {
          const lines = finals.map((t) => `- [${t.status === 'done' ? '完成' : '失败'}] ${t.title}（${t.agent} · ${t.meshTaskId}）${t.resultSummary ? '：' + t.resultSummary.slice(0, 300) : ''}${t.error ? '：' + t.error.slice(0, 200) : ''}`)
          await deliverToSession(sid, `【大总管派活 · 任务有结果了】\n${lines.join('\n')}\n请在「任务」页确认，并简要向老板汇报。`)
          store.appendAudit({ type: 'dispatch_notified', tasks: finals.map((t) => t.meshTaskId) })
        }
      } catch (e) { store.appendAudit({ type: 'dispatch_notify_error', error: String(e?.message || e).slice(0, 160) }) }
    }
    if (changed) store.appendAudit({ type: 'dispatch_tracked', changed })
    return { checked: pending.length, changed }
  }

  async function tick() {
    if (running) return { skipped: true }
    running = true
    try {
      let settings = store.loadSettings()
      if (!settings.enabled) return { disabled: true }
      if (!settings.channels.sessionId) { const sid = await ensureOwnerSession(); if (sid) settings = store.loadSettings() }
      // One-time housekeeping: archive the superseded 大总管 sessions recorded in state.
      {
        const st0 = store.loadState()
        const olds = Array.isArray(st0.previousOwnerSessions) ? st0.previousOwnerSessions : []
        if (olds.length) {
          const wr = get('workspaceRegistry')
          const done = []
          for (const id of olds) {
            if (id === settings.channels.sessionId) continue
            try { await wr?.archiveSession?.(id); done.push(id) } catch { /* ignore */ }
          }
          if (done.length) { st0.previousOwnerSessions = olds.filter((x) => !done.includes(x)); store.saveState(st0); store.appendAudit({ type: 'owner_sessions_archived', ids: done }) }
        }
      }
      const state = store.loadState()
      const now = Date.now()
      try { if (store.loadLedger().job?.status === 'running' && !insightJobActive) void insightJobLoop() } catch { /* ignore */ }
      const list = store.loadTriggers().filter((t) => t.enabled !== false)
      let ran = 0
      for (const t of list) {
        if (!dueForTrigger(t, settings, state, now)) continue
        await runTrigger(t)
        ran += 1
        if (t.kind === 'schedule') break // schedule sweep already covers all sources
      }
      try { await trackDispatchTasks(now) } catch (e) { store.appendAudit({ type: 'mesh_track_error', error: String(e?.message || e).slice(0, 160) }) }
      lastTickAt = Date.now()
      if (settings.sync?.enabled && settings.sync.url && now - (Number(state.lastSyncAt) || 0) >= (settings.sync.intervalMinutes || 5) * 60000) {
        try { await sync.syncNow(settings); store.appendAudit({ type: 'sync_done' }) }
        catch (e) { store.appendAudit({ type: 'sync_error', error: String(e?.message || e).slice(0, 160) }) }
      }
      return { ran }
    } finally {
      running = false
    }
  }

  function start() {
    if (tickTimer) return
    tickTimer = setInterval(() => { void tick() }, 30000)
    bootTimer = setTimeout(() => { void tick() }, 15000)
  }
  function stop() {
    if (tickTimer) clearInterval(tickTimer)
    if (bootTimer) clearTimeout(bootTimer)
    tickTimer = null
    bootTimer = null
  }

  async function confirmEvent(eventId) {
    const ev = store.loadEvent ? store.loadEvent(eventId) : store.loadEvents().find((x) => x.id === eventId)
    if (!ev) return { ok: false, error: 'not found' }
    if (ev.status !== 'awaiting_confirm') return { ok: false, error: '该事件不在待确认状态' }
    const settings = store.loadSettings()
    const trigger = store.loadTriggers().find((t) => t.id === ev.triggerId) || { id: ev.triggerId, action: ev.action, level: ev.level, params: {} }
    const r = await executeAction(ev, trigger, settings)
    const updated = store.updateEvent(ev.id, r.ok ? { status: 'new', confirmedAt: Date.now(), delivered: true, delivery: r.detail } : { deliveryError: r.error })
    store.appendAudit({ type: 'event_confirm', eventId: ev.id, ok: r.ok, detail: r.detail || r.error })
    return { ok: r.ok, error: r.error, event: updated }
  }

  async function runAllNow() {
    const settings = store.loadSettings()
    const triggers = store.loadTriggers().filter((t) => t.enabled !== false && t.kind !== 'watch')
    const results = []
    for (const t of triggers) results.push({ id: t.id, ...(await runTrigger(t, { manual: true })) })
    return { results }
  }

  // ── 用户习惯提示词注入（只给「大总管」会话；agent/pre-step） ──────────────
  const HABITS_SOURCE = 'dazongguan-habits'
  function habitsInjectionText() {
    try { return buildHabitsInjection(store.loadLedger(), store.loadHabits()) } catch { return '' }
  }
  async function habitInjectionPreStep(payload, next) {
    const decision = await next()
    try {
      const sid = payload?.agent?.session?.id
      const owner = store.loadSettings().channels?.sessionId
      if (!sid || !owner || sid !== owner) return decision
      if (!decision || decision.kind === 'reject' || !Array.isArray(decision.messages)) return decision
      const text = habitsInjectionText()
      if (!text) return decision
      const mine = decision.messages.filter((m) => m?.source?.kind === HABITS_SOURCE)
      const same = mine.length === 1 && Array.isArray(mine[0].content) && mine[0].content.some((c) => c && c.type === 'text' && c.text === text)
      if (same) return decision
      const rest = decision.messages.filter((m) => m?.source?.kind !== HABITS_SOURCE)
      rest.push({ id: crypto.randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: HABITS_SOURCE } })
      return { ...decision, messages: rest }
    } catch (e) {
      try { store.appendAudit({ type: 'habits_inject_error', error: String(e?.message || e).slice(0, 160) }) } catch {}
      return decision
    }
  }
  try { ctx.on('agent/pre-step', habitInjectionPreStep) } catch (e) { try { store.appendAudit({ type: 'habits_inject_register_error', error: String(e?.message || e).slice(0, 160) }) } catch {} }

  return { start, stop, tick, runTrigger, runAllNow, confirmEvent, executeAction, ingest, deliverToSession, getMailPass, setMailPass, hasMailPass, getCred, setCred, llm, sync, buildDigestText, ensureOwnerSession, getRunning: () => running, getLastTickAt: () => lastTickAt }
}
