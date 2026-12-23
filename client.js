// dsh-dazongguan — Client half. Renders 「大总管」 panel in the Plugin Manager
// bundle page (plugins.bundle.config slot): 收件箱 / 事件 / 任务 / 设置 + 首次使用引导.
window.__ModuleLoader__.load({
  id: 'dsh-dazongguan',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React
    const T = (zh, en) => (typeof navigator !== 'undefined' && navigator.language && navigator.language.toLowerCase().startsWith('zh') ? zh : en)

    const S = {
      wrap: { padding: '4px 0 20px', color: 'var(--dsw-alias-label-primary)', fontSize: 13, lineHeight: 1.6 },
      hero: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, margin: '0 0 4px' },
      title: { fontSize: 17, fontWeight: 650 },
      h2: { fontSize: 14, fontWeight: 600, margin: '0 0 6px' },
      sub: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', margin: '0 0 12px' },
      tabs: { display: 'flex', gap: 6, margin: '0 0 12px', borderBottom: '1px solid var(--dsw-alias-border-l2)', paddingBottom: 8, flexWrap: 'wrap' },
      tab: { height: 28, padding: '0 13px', borderRadius: 9, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5, cursor: 'pointer' },
      tabOn: { background: '#339CFF', border: '1px solid #339CFF', color: '#fff' },
      card: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12, padding: '10px 12px', margin: '0 0 10px' },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      btn: { height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid #339CFF', background: '#339CFF', color: '#fff', fontSize: 12.5, cursor: 'pointer' },
      btnGhost: { height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5, cursor: 'pointer' },
      input: { height: 30, padding: '0 9px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: 12.5, boxSizing: 'border-box' },
      area: { width: '100%', minHeight: 70, padding: '8px 9px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: 12.5, boxSizing: 'border-box', resize: 'vertical' },
      label: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', display: 'block', margin: '8px 0 3px' },
      badge: { fontSize: 11, padding: '1px 7px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
      itemTitle: { fontSize: 13.5, fontWeight: 600, margin: '0 0 2px', wordBreak: 'break-word' },
      itemSum: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      meta: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)', marginTop: 3 },
      ok: { color: '#1a9c62', fontSize: 12 },
      err: { color: '#d9534f', fontSize: 12 },
      hint: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)' },
      field: { display: 'flex', flexDirection: 'column', minWidth: 140, flex: '1 1 160px' },
      grid: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' },
    }
    const KIND_LABEL = { mail: T('邮件', 'Mail'), feed: 'RSS', hn: 'HN', social: T('热搜', 'Trending'), insight: T('关于你', 'About you'), task: T('任务', 'Task'), watch: T('自定义', 'Watch'), digest: T('摘要', 'Digest') }
    const STATUS_LABEL = { new: T('未读', 'New'), awaiting_confirm: T('待确认', 'Awaiting confirm'), read: T('已读', 'Read'), dismissed: T('已忽略', 'Dismissed'), done: T('已完成', 'Done'), denied: T('已拒绝', 'Denied') }
    const ACTIONS = ['A0', 'A1', 'A2', 'A3', 'A4']
    const ACTION_LABEL = { A0: 'A0 收件箱', A1: 'A1 投递会话', A2: 'A2 新建会话执行', A3: 'A3 通知/IM', A4: 'A4 工具动作' }

    function fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms); const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }

    function Panel() {
      const [data, setData] = useState(null)
      const [err, setErr] = useState('')
      const [loading, setLoading] = useState(true)
      const [tab, setTab] = useState('config')
      const [filter, setFilter] = useState('open')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const [form, setForm] = useState(null)
      const [onboard, setOnboard] = useState(null)
      const [newTrig, setNewTrig] = useState({ name: '', kind: 'watch', keywords: '', platform: 'weibo', interval: 30, action: 'A0' })
      const [newTask, setNewTask] = useState({ title: '', status: 'todo', nextStep: '', due: '' })
      const [audit, setAudit] = useState(null)

      const getConn = () => { try { return ctxRef.get('connection') } catch { return undefined } }
      const rpc = async (endpoint, payload) => {
        const conn = getConn()
        if (!conn || !conn.rpc || typeof conn.rpc.call !== 'function') throw new Error(T('宿主连接不可用', 'Host connection unavailable'))
        const result = await conn.rpc.call('/api', 'dazongguan', { endpoint, ...(payload || {}) }, undefined)
        if (!result || result.ok !== true) throw new Error((result && result.error && result.error.message) || T('调用失败', 'Call failed'))
        return result.value
      }

      const applyData = (v) => {
        setData(v)
        const s = v.settings
        setForm((prev) => prev || ({
          enabled: s.enabled, intervalMinutes: s.intervalMinutes, dailyLimit: s.dailyLimit,
          quietEnabled: s.quiet.enabled, quietStart: s.quiet.start, quietEnd: s.quiet.end,
          llmEnabled: s.llm.enabled, llmBudget: s.llm.dailyBudget,
          interests: (s.interests || []).join(', '),
          rss: (s.sources.rss || []).map((f) => f.url).join('\n'),
          hackerNews: s.sources.hackerNews, session: s.sources.session,
          mailEnabled: s.sources.mail.enabled, mailHost: s.sources.mail.host, mailPort: s.sources.mail.port,
          mailSecure: s.sources.mail.secure, mailUser: s.sources.mail.user, mailPass: '', mailHasPass: s.sources.mail.hasPass,
          mailMailbox: s.sources.mail.mailbox, mailMax: s.sources.mail.maxMessages, mailLookback: s.sources.mail.lookbackDays,
          mailKeywords: (s.sources.mail.keywords || []).join(', '), mailReadMode: s.sources.mail.readMode,
          mailSmtpHost: s.sources.mail.smtpHost || '', mailSmtpPort: s.sources.mail.smtpPort || 465, mailSmtpSecure: s.sources.mail.smtpSecure !== false,
          weibo: s.sources.social.weibo, zhihu: s.sources.social.zhihu, bilibili: s.sources.social.bilibili, x: s.sources.social.x,
          sessionId: s.channels.sessionId, notifyWebhook: s.channels.notifyWebhook, imWebhook: s.channels.imWebhook, newSessionCwd: s.channels.newSessionCwd,
          l0: s.levels.L0, l1: s.levels.L1, l2: s.levels.L2, l3: s.levels.L3, l4: s.levels.L4,
          analysisRange: s.analysisRange, defaultAction: s.defaultAction,
          syncEnabled: s.sync.enabled, syncUrl: s.sync.url, syncUser: s.sync.user, syncToken: '', syncHasToken: !!s.sync.token, syncInterval: s.sync.intervalMinutes,
          biliCookie: '', weiboCookie: '',
        }))
        if (!s.onboardingDone && !onboard) setOnboard({ analysisRange: s.analysisRange, defaultAction: s.defaultAction, interests: (s.interests || []).join(', ') })
      }

      const load = useCallback(async () => {
        try {
          setErr('')
          const v = await rpc('overview')
          applyData(v)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) } finally { setLoading(false) }
      }, [])

      useEffect(() => { void load() }, [load])
      const jobStatus = data && data.ledger && data.ledger.job ? data.ledger.job.status : ''
      useEffect(() => {
        if (jobStatus !== 'running') return undefined
        const t = setInterval(() => { void load() }, 3000)
        return () => clearInterval(t)
      }, [jobStatus, load])
      const loadAudit = async () => { try { const a = await rpc('audit.list', { limit: 80 }); setAudit(a.items) } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
      useEffect(() => { if (tab === 'logs' && !audit) { void loadAudit() } }, [tab])

      const run = async (triggerId) => {
        setBusy(true); setNotice('')
        try {
          const r = await rpc('run', triggerId ? { triggerId } : {})
          setNotice(triggerId ? `已运行：${r.summary}` : T('巡检完成', 'Scan finished'))
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const ack = async (id, status) => { try { await rpc('events.ack', { id, status }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
      const confirm = async (id) => { setBusy(true); try { await rpc('events.confirm', { id }); setNotice(T('已确认并执行', 'Confirmed')); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) } }
      const toggleTrigger = async (t) => { try { await rpc('triggers.save', { trigger: { ...t, enabled: !t.enabled } }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
      const removeTrigger = async (id) => { try { await rpc('triggers.remove', { id }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
      const addTrigger = async () => {
        try {
          const t = newTrig.kind === 'social'
            ? { name: newTrig.name || `盯 ${newTrig.platform} 热搜`, kind: 'social', params: { platform: newTrig.platform, keywords: [] }, schedule: { type: 'interval', minutes: Number(newTrig.interval) || 30 }, action: newTrig.action, level: 'L1', enabled: true }
            : { name: newTrig.name || '自定义 watch', kind: 'watch', params: { keywords: newTrig.keywords.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean) }, schedule: { type: 'interval', minutes: Number(newTrig.interval) || 30 }, action: newTrig.action, level: 'L1', enabled: true }
          await rpc('triggers.save', { trigger: t })
          setNewTrig({ name: '', kind: 'watch', keywords: '', platform: 'weibo', interval: 30, action: 'A0' })
          await load(); setNotice(T('已添加事件规则', 'Trigger added'))
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) }
      }
      const addTask = async () => {
        if (!newTask.title.trim()) return
        try { await rpc('tasks.save', { task: { ...newTask, title: newTask.title.trim(), source: 'user' } }); setNewTask({ title: '', status: 'todo', nextStep: '', due: '' }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) }
      }
      const updateTask = async (t, patch) => { try { await rpc('tasks.save', { task: { ...t, ...patch } }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
      const removeTask = async (id) => { try { await rpc('tasks.remove', { id }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
      const setInsightStatus = async (id, status) => { try { await rpc('insight.setStatus', { id, status }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
      const setInsightRange = async (v) => {
        setBusy(true); setNotice('')
        try {
          await rpc('settings.save', { patch: { analysisRange: v } })
          await load()
          const r = await rpc('run', { triggerId: 'E5' })
          setNotice(`洞察范围已改为「${v}」，${r.summary || ''}`)
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }

      const save = async () => {
        if (!form) return
        setBusy(true); setNotice('')
        try {
          const patch = {
            enabled: !!form.enabled, intervalMinutes: Number(form.intervalMinutes) || 60, dailyLimit: Number(form.dailyLimit) || 0,
            quiet: { enabled: !!form.quietEnabled, start: form.quietStart, end: form.quietEnd },
            llm: { enabled: !!form.llmEnabled, dailyBudget: Number(form.llmBudget) || 0 },
            interests: String(form.interests || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean),
            sources: {
              hackerNews: !!form.hackerNews, session: !!form.session,
              rss: String(form.rss || '').split(/\n/).map((x) => x.trim()).filter(Boolean),
              mail: { enabled: !!form.mailEnabled, host: form.mailHost, port: Number(form.mailPort) || 993, secure: !!form.mailSecure, user: form.mailUser, mailbox: form.mailMailbox || 'INBOX', maxMessages: Number(form.mailMax) || 20, lookbackDays: Number(form.mailLookback) || 3, keywords: String(form.mailKeywords || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean), readMode: form.mailReadMode || 'headers', smtpHost: form.mailSmtpHost || '', smtpPort: Number(form.mailSmtpPort) || 465, smtpSecure: !!form.mailSmtpSecure },
            social: { weibo: !!form.weibo, zhihu: !!form.zhihu, bilibili: !!form.bilibili, x: !!form.x },
            },
            channels: { sessionId: form.sessionId || '', notifyWebhook: form.notifyWebhook || '', imWebhook: form.imWebhook || '', newSessionCwd: form.newSessionCwd || '' },
            levels: { L0: form.l0, L1: form.l1, L2: form.l2, L3: form.l3, L4: form.l4 },
            defaultAction: form.defaultAction,
            sync: { enabled: !!form.syncEnabled, url: form.syncUrl || '', user: form.syncUser || '', intervalMinutes: Number(form.syncInterval) || 5 },
          }
          if (form.mailPass) patch.sources.mail.pass = form.mailPass
          if (form.syncToken) patch.sync.token = form.syncToken
          const v = await rpc('settings.save', { patch })
          setData((prev) => prev ? { ...prev, settings: v.settings } : prev)
          setNotice(T('设置已保存', 'Settings saved'))
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const testMail = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await rpc('settings.testMail', { mail: { host: form.mailHost, port: Number(form.mailPort) || 993, secure: !!form.mailSecure, user: form.mailUser, pass: form.mailPass || '', mailbox: form.mailMailbox || 'INBOX', maxMessages: Number(form.mailMax) || 20, lookbackDays: Number(form.mailLookback) || 3, keywords: [], readMode: form.mailReadMode || 'headers' } })
          setNotice(r.ok ? `邮件连接成功，读到 ${r.count} 封` : `邮件连接失败：${r.error}`)
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const testLlm = async () => {
        setBusy(true); setNotice('')
        try { const r = await rpc('llm.test'); setNotice(`LLM 可用（${r.provider}/${r.model}，${r.tokens} tokens）：${r.text.slice(0, 80)}`) }
        catch (e) { setNotice(`LLM 测试失败：${String(e && e.message ? e.message : e)}`) } finally { setBusy(false) }
      }
      const finishOnboarding = async () => {
        try {
          await rpc('onboarding.complete', { analysisRange: onboard.analysisRange, defaultAction: onboard.defaultAction, interests: String(onboard.interests || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean) })
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) }
      }

      const set = (k, v) => setForm((prev) => prev ? { ...prev, [k]: v } : prev)
      const input = (value, onChange, extra) => h('input', { style: S.input, value: value ?? '', onChange: (e) => onChange(e.target.value), ...(extra || {}) })
      const field = (label, node) => h('div', { style: S.field }, h('label', { style: S.label }, label), node)

      if (loading) return h('div', { style: S.wrap }, T('正在加载大总管…', 'Loading…'))
      if (err) return h('div', { style: S.wrap }, h('div', { style: S.err }, T('加载失败：', 'Load failed: ') + err), h('button', { style: S.btnGhost, onClick: () => { setLoading(true); void load() } }, T('重试', 'Retry')))

      // ── onboarding ──
      if (onboard && data && !data.settings.onboardingDone) {
        return h('div', { style: S.wrap },
          h('div', { style: S.title }, '👋 ' + T('欢迎使用大总管', 'Welcome to Dazongguan')),
          h('div', { style: S.sub }, T('三步完成首次设置，之后它会自己醒来、看邮件、刷帖子、读会话、盯任务。', 'Three quick choices; then it works on its own.')),
          h('div', { style: S.card },
            h('div', { style: S.h2 }, T('1. 行为分析看多久的会话？', '1. How far back should it analyse your sessions?')),
            h('div', { style: S.row }, [['all', T('全部', 'All')], ['30d', T('最近 1 个月', 'Last month')], ['14d', T('最近 2 周', '2 weeks')], ['7d', T('最近 1 周', '1 week')]].map(([v, label]) => h('button', { key: v, style: onboard.analysisRange === v ? { ...S.btn, padding: '0 10px' } : { ...S.btnGhost, padding: '0 10px' }, onClick: () => setOnboard({ ...onboard, analysisRange: v }) }, label)))),
          h('div', { style: S.card },
            h('div', { style: S.h2 }, T('2. 发现之后默认做什么？', '2. Default action after a finding?')),
            h('div', { style: S.row }, ACTIONS.map((a) => h('button', { key: a, style: onboard.defaultAction === a ? { ...S.btn, padding: '0 10px' } : { ...S.btnGhost, padding: '0 10px' }, onClick: () => setOnboard({ ...onboard, defaultAction: a }) }, ACTION_LABEL[a]))),
            h('div', { style: { style: { ...S.hint, marginTop: 4 } } }, T('之后每条事件也可以单独选动作。', 'Each trigger can override this later.'))),
          h('div', { style: S.card },
            h('div', { style: S.h2 }, T('3. 兴趣关键词（可选）', '3. Interest keywords (optional)')),
            h('textarea', { style: S.area, value: onboard.interests, onChange: (e) => setOnboard({ ...onboard, interests: e.target.value }), placeholder: 'AI, 开源, 游戏, 数码' })),
          h('div', { style: S.row },
            h('button', { style: S.btn, onClick: () => { void finishOnboarding() } }, T('完成，开始使用', 'Done, start')),
            h('span', { style: S.hint }, T('之后可在「设置」里改任何一项。', 'Everything can be changed later in Settings.'))),
          notice ? h('div', { style: { ...S.err, marginTop: 6 } }, notice) : null)
      }

      const s = data.settings; const st = data.state; const counts = data.counts || {}
      const events = data.events || []
      const shown = events.filter((e) => {
        if (filter === 'open') return e.status === 'new' || e.status === 'awaiting_confirm'
        if (filter === 'mail') return e.kind === 'mail'
        if (filter === 'read') return e.kind === 'feed' || e.kind === 'hn'
        if (filter === 'social') return e.kind === 'social'
        if (filter === 'insight') return e.kind === 'insight'
        if (filter === 'task') return e.kind === 'task'
        return true
      })
      const tabBtn = (id, label) => h('button', { key: id, style: tab === id ? { ...S.tab, ...S.tabOn } : S.tab, onClick: () => setTab(id) }, label)
      const eventCard = (e) => h('div', { key: e.id, style: S.card },
        h('div', { style: S.row },
          h('span', { style: S.badge }, KIND_LABEL[e.kind] || e.kind),
          h('span', { style: { ...S.badge, color: e.status === 'awaiting_confirm' ? '#d9534f' : (e.status === 'new' ? '#339CFF' : undefined) } }, STATUS_LABEL[e.status] || e.status),
          h('span', { style: { ...S.hint, marginLeft: 'auto' } }, fmtTime(e.foundAt || e.createdAt))),
        h('div', { style: { ...S.itemTitle, marginTop: 6 } }, e.title),
        e.summary ? h('div', { style: S.itemSum }, e.summary) : null,
        e.url ? h('div', { style: { ...S.meta, wordBreak: 'break-all' } }, e.url) : null,
        e.llm ? h('div', { style: S.meta }, `🤖 ${e.llm.reason || ''}`) : null,
        h('div', { style: { ...S.row, marginTop: 6 } },
          h('span', { style: S.meta }, `${e.source || ''}${e.score ? ` · ${e.score}` : ''}`),
          e.status === 'awaiting_confirm' ? h('button', { style: { ...S.btn, height: 24, fontSize: 12 }, disabled: busy, onClick: () => confirm(e.id) }, T('确认执行', 'Confirm')) : null,
          e.status === 'new' || e.status === 'awaiting_confirm' ? h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => ack(e.id, 'read') }, T('已读', 'Read')) : null,
          e.status === 'new' || e.status === 'awaiting_confirm' ? h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => ack(e.id, 'dismissed') }, T('忽略', 'Dismiss')) : null,
          e.status !== 'done' ? h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => ack(e.id, 'done') }, T('完成', 'Done')) : null))

      const inboxTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.row },
            h('span', { style: S.title }, T('收件箱', 'Inbox')),
            h('span', { style: S.badge }, `${counts.inbox ?? 0} ${T('条待处理', 'open')}`),
            h('span', { style: { ...S.hint, marginLeft: 'auto' } }, st.lastRunAt ? `上次巡检 ${fmtTime(st.lastRunAt)}` : '还没巡检过'),
            h('button', { style: S.btn, disabled: busy, onClick: () => run() }, busy ? T('巡检中…', 'Scanning…') : T('立即巡检', 'Scan now'))),
          h('div', { style: { style: { ...S.hint, marginTop: 4 } } }, st.lastRunSummary || ''),
          notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null),
        h('div', { style: S.tabs }, ['open', 'all', 'mail', 'read', 'social', 'insight', 'task'].map((f) => h('button', { key: f, style: filter === f ? { ...S.tab, ...S.tabOn } : S.tab, onClick: () => setFilter(f) }, f === 'open' ? T('待处理', 'Open') : f === 'all' ? T('全部', 'All') : f === 'mail' ? T('邮件', 'Mail') : f === 'read' ? T('资讯', 'Feeds') : f === 'social' ? T('热搜', 'Trending') : f === 'insight' ? T('关于你', 'About you') : T('任务', 'Task')))),
        shown.length ? shown.map(eventCard) : h('div', { style: S.hint }, T('收件箱是空的。点「立即巡检」或等下一次自动巡检。', 'Nothing here yet. Click "Scan now" or wait for the next scan.')),
        (data.digests && data.digests.length) ? h('details', { style: { marginTop: 8 } }, h('summary', { style: { ...S.hint, cursor: 'pointer' } }, `最近一次摘要 · ${fmtTime(data.digests[0].at)}`), h('pre', { style: { whiteSpace: 'pre-wrap', fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' } }, data.digests[0].text)) : null)

      const triggersTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.h2 }, T('事件规则（默认 E1–E8 全开）', 'Event triggers')),
          (data.triggers || []).map((t) => h('div', { key: t.id, style: { ...S.row, padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
            h('span', { style: S.badge }, t.id),
            h('span', { style: { flex: 1 } }, `${t.name} · ${t.kind}${t.schedule ? ` · ${t.schedule.type === 'interval' ? `每 ${t.schedule.minutes} 分钟` : `每天 ${t.schedule.time}`}` : ''} · ${t.action}`),
            h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => toggleTrigger(t) }, t.enabled ? T('停用', 'Disable') : T('启用', 'Enable')),
            t.builtin ? null : h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => removeTrigger(t.id) }, T('删除', 'Delete'))))),
        h('div', { style: S.card },
          h('div', { style: S.h2 }, T('添加自定义事件', 'Add a custom trigger')),
          h('div', { style: S.grid },
            field(T('名称', 'Name'), input(newTrig.name, (v) => setNewTrig({ ...newTrig, name: v }), { placeholder: '帮我盯着 X' })),
            field(T('类型', 'Type'), h('select', { style: S.input, value: newTrig.kind, onChange: (e) => setNewTrig({ ...newTrig, kind: e.target.value }) }, h('option', { value: 'watch' }, T('关键词 watch', 'Keyword watch')), h('option', { value: 'social' }, T('社交平台热搜', 'Social hot list')))),
            newTrig.kind === 'watch'
              ? field(T('关键词（逗号分隔）', 'Keywords'), input(newTrig.keywords, (v) => setNewTrig({ ...newTrig, keywords: v }), { placeholder: 'AI, 开源' }))
            : field(T('平台', 'Platform'), h('select', { style: S.input, value: newTrig.platform, onChange: (e) => setNewTrig({ ...newTrig, platform: e.target.value }) }, ['weibo', 'zhihu', 'bilibili', 'x'].map((p) => h('option', { key: p, value: p }, p)))),
            field(T('间隔（分钟）', 'Interval (min)'), input(newTrig.interval, (v) => setNewTrig({ ...newTrig, interval: v }), { type: 'number' })),
            field(T('动作', 'Action'), h('select', { style: S.input, value: newTrig.action, onChange: (e) => setNewTrig({ ...newTrig, action: e.target.value }) }, ACTIONS.map((a) => h('option', { key: a, value: a }, ACTION_LABEL[a])))),
            h('button', { style: S.btn, onClick: () => { void addTrigger() } }, T('添加', 'Add'))),
          h('div', { style: { style: { ...S.hint, marginTop: 4 } } }, T('也可以在对话里对大总管说「帮我盯着 XX」来创建。', 'You can also ask Dazongguan in chat to watch something.'))),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      const taskCols = [['todo', T('待办', 'To do')], ['doing', T('进行中', 'Doing')], ['waiting', T('等待中', 'Waiting')], ['review', T('待验收', 'Review')], ['done', T('已完成', 'Done')]]
      const tasksTab = h('div', null,
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('任务看板（只读 · 在会话里让大总管改）', 'Tasks (read-only — ask 大总管 in chat)')),
          h('div', { style: S.hint }, T('行为洞察会同步「需要继续推进 / 等待中 / 已完成」到任务看板；手动改状态请在会话里跟大总管说。', 'Insight syncs work items here; change status in chat.'))),
        taskCols.map(([status, label]) => {
          const list = (data.tasks || []).filter((t) => t.status === status)
          return h('div', { key: status, style: S.card },
            h('div', { style: { ...S.h2 } }, `${label}（${list.length}）`),
            list.length ? list.map((t) => h('div', { key: t.id, style: { padding: '3px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
              h('div', { style: S.row },
                h('span', { style: { flex: 1 } }, t.title, t.nextStep ? h('span', { style: S.hint }, ` → ${t.nextStep}`) : null),
                t.source === 'insight' ? h('span', { style: S.badge }, T('来自行为洞察', 'from insight')) : null,
                t.source === 'dispatch' ? h('span', { style: S.badge }, T('大总管派活', 'dispatched')) : null,
                t.agent ? h('span', { style: S.hint }, t.agent) : null,
                t.meshTaskId ? h('span', { style: S.hint }, t.meshTaskId) : null),
              (t.resultSummary || t.error) ? h('div', { style: { ...S.meta, marginTop: 2 } }, t.error ? `失败：${t.error}` : `结果：${String(t.resultSummary).slice(0, 300)}`) : null)) : h('div', { style: S.hint }, '—'))
        }),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      const lg = data.ledger || { items: [] }
      const lgItems = lg.items || []
      const lgStat = { continue: lgItems.filter((x) => x.status === 'continue' || !x.status), waiting: lgItems.filter((x) => x.status === 'waiting'), done: lgItems.filter((x) => x.status === 'done') }
      const LG_LABEL = { continue: T('需要继续推进', 'Continue'), waiting: T('等待中', 'Waiting'), done: T('已完成', 'Done') }
      const LG_BTN = { continue: T('继续推进', 'Continue'), waiting: T('等待中', 'Waiting'), done: T('已完成', 'Done') }
      const AGENT_NAME = { dsh: 'DSH', opencode: 'opencode', hermes: 'Hermes' }
      const job = lg.job
      const jobPhase = job ? ({ summarize: T('逐会话摘要', 'Summarizing'), merge: T('归并工作项 + 提炼习惯', 'Merging'), habits: T('提炼习惯', 'Habits') }[job.phase] || job.phase) : ''
      const jobPct = job && job.total ? Math.min(100, Math.round((Number(job.done) || 0) / job.total * 100)) : 0
      const habits = (data.habits && data.habits.habits || []).filter((x) => x.status !== 'retired')
      const insightTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.row }, h('span', { style: S.h2, margin: 0 }, T('行为洞察', 'Behavior insight')),
            h('span', { style: { ...S.hint, marginLeft: 'auto' } }, lg.generatedAt ? `${T('更新', 'Updated')} ${fmtTime(lg.generatedAt)} · ${lg.days || 7} 天 · ${lg.sessionCount || 0} 个会话` : T('还没有分析结果', 'No insight yet')),
            h('button', { style: S.btn, disabled: busy, onClick: () => { void run('E5') } }, busy ? T('开始中…', 'Starting…') : T('运行行为洞察', 'Run insight'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('调研你在用 DSH / opencode / Hermes 干什么：工作台账（继续推进 / 已完成 / 可归档，谁在执行）+ 用户习惯。', 'Researches what you use each agent for: work ledger + habits.')),
          h('div', { style: { ...S.row, marginTop: 6 } },
            h('span', { style: S.hint }, T('洞察范围', 'Range')),
            h('select', { style: { ...S.input, width: 140 }, value: (data.settings && data.settings.analysisRange) || '7d', onChange: (e) => { void setInsightRange(e.target.value) } },
              [['7d', T('最近 1 周', '1 week')], ['14d', T('最近 2 周', '2 weeks')], ['30d', T('最近 1 个月', '30 days')], ['all', T('全部', 'All')]].map(([v, l]) => h('option', { key: v, value: v }, l))),
            h('span', { style: S.hint }, T('改完会自动按新范围重跑（新增会话后台逐批摘要，带进度条）', 'Changing it re-runs the insight in the background'))),
          job && job.status === 'running' ? h('div', { style: { marginTop: 8 } },
            h('div', { style: S.hint }, `${jobPhase} · ${job.done || 0}/${job.total || 0}（${jobPct}%）`),
            h('div', { style: { height: 8, borderRadius: 4, background: 'var(--dsw-alias-border-l2)', marginTop: 4, overflow: 'hidden' } },
              h('div', { style: { height: 8, width: `${jobPct}%`, background: '#339CFF', transition: 'width .3s' } }))) : null,
          job && job.status === 'error' ? h('div', { style: { ...S.err, marginTop: 4 } }, `行为洞察出错：${job.error || ''}`) : null),
        (lg.roster && lg.roster.agents && lg.roster.agents.length) ? h('div', { style: S.card },
          h('div', { style: S.h2 }, T(`Agent 一览（${lg.roster.agents.length} 个）`, `Agents (${lg.roster.agents.length})`)),
          lg.roster.agents.map((a) => h('div', { key: a.id, style: { padding: '5px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
            h('div', { style: S.row },
              h('span', { style: { fontWeight: 600 } }, a.label || a.id),
              h('span', { style: S.badge }, `${a.sessions} ${T('会话', 'sessions')}`),
              a.usedFor ? h('span', { style: { flex: 1, marginLeft: 6 } }, a.usedFor) : null,
              a.lastAt ? h('span', { style: S.hint, marginLeft: 'auto' }, fmtTime(a.lastAt)) : null),
            (a.roles || []).length ? h('div', { style: { ...S.meta, marginLeft: 8, marginTop: 2 } },
              (a.roles || []).map((r) => h('div', { key: r.id, style: { padding: '1px 0' } },
                `└ ${r.id}（${r.sessions}${r.isSub ? '，子 agent' : ''}）${r.usedFor ? ' — ' + r.usedFor : ''}${r.note ? '（' + r.note + '）' : ''}`))) : null,
            (a.projects || []).length ? h('div', { style: { ...S.meta, marginLeft: 8 } }, `项目：${a.projects.join('、')}`) : null))) : null,
        habits.length ? h('div', { style: S.card },
          h('div', { style: S.h2 }, T(`用户习惯（${habits.length} 条）`, `User habits (${habits.length})`)),
          habits.map((x) => h('div', { key: x.id, style: { padding: '4px 0' } },
            h('div', { style: { ...S.row } },
              h('span', { style: S.badge }, x.kind || 'habit'),
              h('span', { style: { flex: 1, marginLeft: 6 } }, x.statement),
              h('span', { style: S.hint }, `${x.confidence || ''}${x.lastSeen ? ' · ' + fmtTime(x.lastSeen) : ''}`)),
            x.evidence ? h('div', { style: { ...S.meta, marginLeft: 6 } }, `依据：${x.evidence}`) : null))) : h('div', { style: S.card }, h('div', { style: S.h2 }, T('用户习惯', 'User habits')), h('div', { style: S.hint }, T('还没有用户习惯（首次分析完成前先按没有习惯来）。', 'No habits yet.'))),
        ['continue', 'waiting', 'done'].map((st) => {
          const list = lgStat[st]
          return h('div', { key: st, style: S.card },
            h('div', { style: S.h2 }, `${LG_LABEL[st]}（${list.length}）`),
            list.length ? list.map((it) => h('div', { key: it.id, style: { padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
              h('div', { style: S.row },
                h('span', { style: { fontWeight: 600 } }, it.title),
                st === 'done' ? h('span', { style: { ...S.badge, color: '#2e7d32' } }, T('可归档', 'Archivable')) : null,
                h('span', { style: { ...S.hint, marginLeft: 'auto' } }, `${(it.agents || []).map((a) => AGENT_NAME[a] || a).join('/')}${(it.roles || []).length ? ' · ' + it.roles.slice(0, 3).join('/') : ''} · ${it.sessionCount} ${T('个会话', 'sessions')} · ${fmtTime(it.recentAt)}`)),
              it.summary ? h('div', { style: S.itemSum }, it.summary) : null,
              it.suggestion ? h('div', { style: { ...S.meta, marginTop: 2 } }, `💡 ${it.suggestion}`) : null,
              (it.nextSteps || []).length ? h('div', { style: { ...S.meta, marginTop: 2 } }, `下一步：${it.nextSteps.join(' ／ ').slice(0, 200)}`) : null,
              h('div', { style: { ...S.row, marginTop: 4 } },
                null))) : h('div', { style: S.hint }, '—'))
        }),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      const settingsTab = form ? h('div', null,
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('巡检节律', 'Rhythm')),
          h('div', { style: S.grid },
            field(T('开启自动巡检', 'Auto scan'), h('input', { type: 'checkbox', checked: !!form.enabled, onChange: (e) => set('enabled', e.target.checked) })),
            field(T('间隔（分钟）', 'Interval (min)'), input(form.intervalMinutes, (v) => set('intervalMinutes', v), { type: 'number' })),
            field(T('每日条数上限（0=无限）', 'Daily limit (0=unlimited)'), input(form.dailyLimit, (v) => set('dailyLimit', v), { type: 'number' })),
            field(T('静默开启', 'Quiet hours'), h('input', { type: 'checkbox', checked: !!form.quietEnabled, onChange: (e) => set('quietEnabled', e.target.checked) })),
            field(T('静默开始', 'Quiet from'), input(form.quietStart, (v) => set('quietStart', v))),
            field(T('静默结束', 'Quiet to'), input(form.quietEnd, (v) => set('quietEnd', v))))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('LLM 分析', 'LLM')),
          h('div', { style: S.grid },
            field(T('启用 LLM', 'Enable LLM'), h('input', { type: 'checkbox', checked: !!form.llmEnabled, onChange: (e) => set('llmEnabled', e.target.checked) })),
            field(T('每日 token 预算（0=无限）', 'Daily token budget (0=unlimited)'), input(form.llmBudget, (v) => set('llmBudget', v), { type: 'number' })),
            h('button', { style: S.btnGhost, disabled: busy, onClick: () => { void testLlm() } }, T('测试 LLM', 'Test LLM'))),
          h('div', { style: { style: { ...S.hint, marginTop: 4 } } }, `当前模型：${data.llm?.provider || '?'} / ${data.llm?.model || '?'}（默认用 DSH 默认模型）`)),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('兴趣与来源', 'Interests & sources')),
          h('label', { style: S.label }, T('兴趣关键词（逗号分隔）', 'Interest keywords')),
          h('textarea', { style: S.area, value: form.interests, onChange: (e) => set('interests', e.target.value) }),
          h('label', { style: S.label }, T('RSS / Atom 订阅（每行一个 URL）', 'RSS / Atom feeds')),
          h('textarea', { style: S.area, value: form.rss, onChange: (e) => set('rss', e.target.value), placeholder: 'https://example.com/feed.xml' }),
          h('div', { style: { ...S.grid, marginTop: 8 } },
            field('Hacker News', h('input', { type: 'checkbox', checked: !!form.hackerNews, onChange: (e) => set('hackerNews', e.target.checked) })),
            field(T('本地会话洞察', 'Local session insight'), h('input', { type: 'checkbox', checked: !!form.session, onChange: (e) => set('session', e.target.checked) })),
            field('微博热搜', h('input', { type: 'checkbox', checked: !!form.weibo, onChange: (e) => set('weibo', e.target.checked) })),
            field('知乎热榜', h('input', { type: 'checkbox', checked: !!form.zhihu, onChange: (e) => set('zhihu', e.target.checked) })),
            field('B站热门', h('input', { type: 'checkbox', checked: !!form.bilibili, onChange: (e) => set('bilibili', e.target.checked) })),
            field(T('X 时间线', 'X timeline'), h('input', { type: 'checkbox', checked: !!form.x, onChange: (e) => set('x', e.target.checked) })))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('邮件（只读 IMAP）', 'Mail (IMAP)')),
          h('div', { style: S.grid },
            field(T('启用', 'Enable'), h('input', { type: 'checkbox', checked: !!form.mailEnabled, onChange: (e) => set('mailEnabled', e.target.checked) })),
            field('IMAP 主机', input(form.mailHost, (v) => set('mailHost', v))),
            field(T('端口', 'Port'), input(form.mailPort, (v) => set('mailPort', v), { type: 'number' })),
            field('SSL', h('input', { type: 'checkbox', checked: !!form.mailSecure, onChange: (e) => set('mailSecure', e.target.checked) })),
            field(T('账号', 'User'), input(form.mailUser, (v) => set('mailUser', v))),
            field(T('授权码（留空不改）', 'Auth code'), input(form.mailPass, (v) => set('mailPass', v), { type: 'password', placeholder: form.mailHasPass ? T('已保存在 DSH credentials', 'Stored in DSH credentials') : '' })),
            field(T('文件夹', 'Mailbox'), input(form.mailMailbox, (v) => set('mailMailbox', v))),
            field(T('最多读取', 'Max messages'), input(form.mailMax, (v) => set('mailMax', v), { type: 'number' })),
            field(T('回看天数', 'Lookback days'), input(form.mailLookback, (v) => set('mailLookback', v), { type: 'number' })),
            field(T('读取程度', 'Read mode'), h('select', { style: S.input, value: form.mailReadMode, onChange: (e) => set('mailReadMode', e.target.value) }, h('option', { value: 'headers' }, T('只读邮件头', 'Headers only')), h('option', { value: 'body' }, T('读正文', 'Headers + body')))),
            field(T('SMTP 主机（回复用）', 'SMTP host (reply)'), input(form.mailSmtpHost, (v) => set('mailSmtpHost', v), { placeholder: 'smtp.qq.com' })),
            field(T('SMTP 端口', 'SMTP port'), input(form.mailSmtpPort, (v) => set('mailSmtpPort', v), { type: 'number' })),
            field(T('SMTP SSL', 'SMTP SSL'), h('input', { type: 'checkbox', checked: !!form.mailSmtpSecure, onChange: (e) => set('mailSmtpSecure', e.target.checked) }))),
          h('label', { style: S.label }, T('关注关键词', 'Watch keywords')),
          h('textarea', { style: S.area, value: form.mailKeywords, onChange: (e) => set('mailKeywords', e.target.value) }),
          h('div', { style: { ...S.row, marginTop: 6 } }, h('button', { style: S.btnGhost, disabled: busy, onClick: () => { void testMail() } }, T('测试连接', 'Test connection')))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('社交平台登录态（Cookie，可选）', 'Social cookies (optional)')),
          h('div', { style: S.grid },
            field('B站 Cookie', input(form.biliCookie, (v) => set('biliCookie', v), { type: 'password', placeholder: T('用于 bilibili.like 动作', 'for bilibili.like') })),
            field('微博 Cookie', input(form.weiboCookie, (v) => set('weiboCookie', v), { type: 'password', placeholder: T('用于 weibo.post 动作', 'for weibo.post') })),
            h('button', { style: S.btnGhost, disabled: busy, onClick: async () => { setBusy(true); try { if (form.biliCookie) await rpc('cred.set', { name: 'bilibili.cookie', value: form.biliCookie }); if (form.weiboCookie) await rpc('cred.set', { name: 'weibo.cookie', value: form.weiboCookie }); setForm((p) => p ? { ...p, biliCookie: '', weiboCookie: '' } : p); setNotice(T('登录态已保存到 DSH credentials', 'Cookies saved')) } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) } } }, T('保存登录态', 'Save cookies'))),
          h('div', { style: { style: { ...S.hint, marginTop: 4 } } }, T('Cookie 只存 DSH credentials，不进 settings.json。动作 A4 的 tool 选 bilibili.like / weibo.post 时使用。', 'Cookies go to DSH credentials; used by A4 tools bilibili.like / weibo.post.'))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('动作与投递', 'Actions & channels')),
          h('div', { style: S.grid },
            field(T('默认动作', 'Default action'), h('select', { style: S.input, value: form.defaultAction, onChange: (e) => set('defaultAction', e.target.value) }, ACTIONS.map((a) => h('option', { key: a, value: a }, ACTION_LABEL[a])))),
            field(T('投递会话 Session ID', 'Deliver session ID'), input(form.sessionId, (v) => set('sessionId', v), { placeholder: 'session-...' })),
            field(T('通知 Webhook', 'Notify webhook'), input(form.notifyWebhook, (v) => set('notifyWebhook', v))),
            field(T('IM Webhook', 'IM webhook'), input(form.imWebhook, (v) => set('imWebhook', v))),
            field(T('新建会话工作目录', 'New session cwd'), input(form.newSessionCwd, (v) => set('newSessionCwd', v), { placeholder: 'D:\\DSH Workspace' }))),
          h('div', { style: { ...S.grid, marginTop: 8 } },
            [['l0', 'L0'], ['l1', 'L1'], ['l2', 'L2'], ['l3', 'L3'], ['l4', 'L4']].map(([k, label]) => h('div', { key: k, style: S.field }, h('label', { style: S.label }, `${label} 授权`), h('select', { style: S.input, value: form[k], onChange: (e) => set(k, e.target.value) }, h('option', { value: 'auto' }, T('自动', 'Auto')), h('option', { value: 'confirm' }, T('逐次确认', 'Confirm')), h('option', { value: 'deny' }, T('禁止', 'Deny'))))))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('跨设备同步 / 多用户', 'Cross-device sync / multi-user')),
          h('div', { style: S.grid },
            field(T('启用同步', 'Enable sync'), h('input', { type: 'checkbox', checked: !!form.syncEnabled, onChange: (e) => set('syncEnabled', e.target.checked) })),
            field(T('同步地址', 'Sync URL'), input(form.syncUrl, (v) => set('syncUrl', v), { placeholder: 'http://127.0.0.1:8787' })),
            field(T('用户', 'User'), input(form.syncUser, (v) => set('syncUser', v), { placeholder: 'alice' })),
            field(T('令牌（留空不改）', 'Token'), input(form.syncToken, (v) => set('syncToken', v), { type: 'password', placeholder: form.syncHasToken ? T('已保存', 'Saved') : '' })),
            field(T('同步间隔（分钟）', 'Sync interval (min)'), input(form.syncInterval, (v) => set('syncInterval', v), { type: 'number' })),
            h('button', { style: S.btnGhost, disabled: busy, onClick: async () => { setBusy(true); try { const r = await rpc('sync.run'); setNotice(r.skipped ? T('同步未启用', 'Sync disabled') : T('同步完成', 'Synced')) } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) } } }, T('立即同步', 'Sync now'))),
          h('div', { style: { style: { ...S.hint, marginTop: 4 } } }, T('同步用户创建的事件、任务和画像；内置事件与设置（含凭据）不上传。服务端可用 scripts/sync-server.mjs 自建。', 'Syncs user triggers, tasks and profile; built-in triggers and settings are not uploaded. Self-host with scripts/sync-server.mjs.'))),
        h('div', { style: S.row },
          h('button', { style: S.btn, disabled: busy, onClick: () => { void save() } }, busy ? T('保存中…', 'Saving…') : T('保存设置', 'Save settings')),
          notice ? h('span', { style: S.ok }, notice) : null),
        h('div', { style: { ...S.hint, marginTop: 8 } }, `数据目录：${data.dataDir}`)) : null

      const logsTab = h('div', null,
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('运行状态', 'Status')),
          h('div', { style: S.hint }, `上次巡检：${st.lastRunAt ? fmtTime(st.lastRunAt) : '还没跑过'}${st.lastRunSummary ? ` · ${st.lastRunSummary}` : ''}`),
          Object.keys(st.sourceErrors || {}).length ? h('div', { style: { ...S.err, marginTop: 4 } }, `来源错误：${JSON.stringify(st.sourceErrors).slice(0, 400)}`) : null,
          h('div', { style: { ...S.hint, marginTop: 4 } }, `LLM 今日 ${st.llmTokensToday || 0} tokens · 累计 ${st.llmTotalTokens || 0} tokens`),
          job && job.status === 'running' ? h('div', { style: { ...S.hint, marginTop: 4 } }, `行为洞察：${jobPhase} ${job.done || 0}/${job.total || 0}（${jobPct}%）`) : null,
          job && job.status === 'error' ? h('div', { style: { ...S.err, marginTop: 4 } }, `行为洞察出错：${job.error || ''}`) : null),
        h('div', { style: S.card }, h('div', { style: S.row }, h('span', { style: S.h2, margin: 0 }, T('最近审计', 'Recent audit')),
          h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12, marginLeft: 'auto' }, onClick: () => { void loadAudit() } }, T('刷新', 'Refresh'))),
          (audit && audit.length) ? audit.map((a, i) => h('div', { key: i, style: { ...S.hint, padding: '2px 0' } }, `${fmtTime(a.ts)} · ${a.type}${a.triggerId ? ` · ${a.triggerId}` : ''}${a.title ? ` · ${a.title}` : ''}${a.summary ? ` · ${a.summary}` : ''}${a.error ? ` · ${a.error}` : ''}${a.reason ? ` · ${a.reason}` : ''}`)) : h('div', { style: S.hint }, T('点「刷新」加载最近审计', 'Click refresh to load recent audit'))))

      return h('div', { style: S.wrap },
        h('div', { style: S.hero }, h('span', { style: S.title }, '🏛️ ' + T('大总管', 'Dazongguan')), h('div', { style: S.row },
          h('button', { style: S.btnGhost, onClick: () => { void load() } }, T('刷新', 'Refresh')),
          h('button', { style: S.btn, disabled: busy, onClick: () => { void run() } }, busy ? T('巡检中…', 'Scanning…') : T('立即巡检', 'Scan now')))),
        h('div', { style: S.sub }, T('贾维斯式的主动管家：自己醒来，看邮件、刷帖子、读会话、盯任务；该提醒的提醒，该做的做。', 'A Jarvis-style proactive butler.')),
        h('div', { style: { ...S.row, marginTop: 4, flexWrap: 'wrap' } },
          h('span', { style: S.badge }, s.enabled ? T('已开启', 'On') : T('已暂停', 'Paused')),
          h('span', { style: S.hint }, st.lastRunAt ? `上次巡检 ${fmtTime(st.lastRunAt)}${st.lastRunSummary ? ' · ' + st.lastRunSummary : ''}` : T('还没巡检过', 'Not scanned yet')),
          h('span', { style: S.hint }, `LLM 今日 ${st.llmTokensToday || 0} tokens`),
          job && job.status === 'running' ? h('span', { style: S.hint }, `行为洞察 ${job.done || 0}/${job.total || 0}`) : null),
        h('div', { style: S.tabs }, tabBtn('config', T('配置', 'Config')), tabBtn('logs', T('运行日志', 'Logs')), tabBtn('insight', T('行为洞察', 'Insight')), tabBtn('tasks', T('任务', 'Tasks'))),
        tab === 'config' ? h('div', null, settingsTab, triggersTab) : tab === 'logs' ? logsTab : tab === 'insight' ? insightTab : tasksTab)
    }

    let ctxRef = null
    function PanelIcon({ size }) {
      const s = size || 18
      return h('svg', { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block' } },
        h('circle', { cx: 12, cy: 12, r: 8.5 }),
        h('circle', { cx: 12, cy: 12, r: 4.5, opacity: 0.6 }),
        h('path', { d: 'M12 12V3.5A8.5 8.5 0 0 1 18.5 6' }),
        h('path', { d: 'M12 12l5.5-5.5' }),
        h('circle', { cx: 15.5, cy: 8, r: 1.1, fill: 'currentColor', stroke: 'none' }))
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctxRef = ctx
        for (const key of ['dsh-dazongguan']) {
          try { ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key }, Panel)) }
          catch (e) { console.warn('[dsh-dazongguan] failed to register panel: ' + ((e && e.message) || e)) }
        }
        // Global panel entry: same left-hand panel list as 插件市场 / 自动化任务 / 代码评审.
        try { ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dazongguan' }, Panel)) }
        catch (e) { console.warn('[dsh-dazongguan] failed to register main panel: ' + ((e && e.message) || e)) }
        try { ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'dazongguan', order: 30, label: () => T('大总管', 'Dazongguan') }, PanelIcon)) }
        catch (e) { console.warn('[dsh-dazongguan] failed to register sidebar entry: ' + ((e && e.message) || e)) }
      },
    }
  },
})
