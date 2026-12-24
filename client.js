// dsh-dazongguan — Client half. Renders 「大总管」 panel in the Plugin Manager
// bundle page (plugins.bundle.config slot) + main panel / sidebar entry.
// v4 界面：任务看板 + 任务档案 / 行为洞察 / 触发规则 / 运行日志 / 设置 + 首次使用引导。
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
      label: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', display: 'block', margin: '8px 0 3px' },
      badge: { fontSize: 11, padding: '1px 7px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
      itemSum: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      meta: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)', marginTop: 3 },
      ok: { color: '#1a9c62', fontSize: 12 },
      err: { color: '#d9534f', fontSize: 12 },
      hint: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)' },
      field: { display: 'flex', flexDirection: 'column', minWidth: 140, flex: '1 1 160px' },
      grid: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' },
    }

    const RANGES = [['7d', '最近 1 周', '1 week'], ['14d', '最近 2 周', '2 weeks'], ['30d', '最近 1 个月', '30 days'], ['all', '全部', 'All']]
    const TASK_COLS = [
      ['doing', '在跑', 'Doing'],
      ['waiting', '等待中 · 待你决定', 'Waiting · needs you'],
      ['paused', '已暂停（等条件/等硬件/等结果）', 'Paused'],
      ['review', '待你验收', 'To review'],
      ['todo', '待办', 'To do'],
      ['done', '已完成', 'Done'],
    ]
    const TRIGGER_INFO = {
      E2: ['心跳巡检', '唤醒大总管：自己判断这一轮推进什么（派活 / 核实 / 跟进 / 收尾）', 'Heartbeat — wake 大总管 to pick and do the next useful thing'],
      E5: ['行为洞察', '扫 DSH / opencode / Hermes 会话 → 工作项 / 习惯 / Agent 一览；新任务交大总管深入调研写任务档案', 'Insight — scan sessions; hand new tasks to 大总管 for dossiers'],
      E6: ['会话卡在等确认', '扫 DSH / opencode 会话：卡在等确认 / 失败 / 未收尾', 'Pending sessions check'],
      E7: ['任务完成 / 失败', '跟踪的会话与 DSH 定时任务结果', 'Job results check'],
      E9: ['任务看板巡检', '任务到期 / 卡住提醒（投递会话 + toast）', 'Task board due/stall reminder'],
    }

    function fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms); const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }
    function parseStartMs(s) {
      const m = String(s || '').match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/)
      if (!m) return 0
      return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0)).getTime()
    }
    function durText(ms) {
      const mins = Math.floor(Math.max(0, ms) / 60000)
      if (mins < 1) return '不到 1 分钟'
      const h = Math.floor(mins / 60), m = mins % 60
      const d = Math.floor(h / 24), hh = h % 24
      if (d >= 1) return `${d} 天${hh ? ' ' + hh + ' 小时' : ''}`
      if (h >= 1) return `${h} 小时${m ? ' ' + m + ' 分' : ''}`
      return `${m} 分钟`
    }
    function elapsedOf(t) {
      const st = parseStartMs(t.startedAt)
      if (!st) return ''
      const end = t.status === 'done' ? Math.max(Number(t.updatedAt) || 0, st) : Date.now()
      return durText(end - st)
    }
    function triggerDesc(t) {
      const info = TRIGGER_INFO[t.id]
      return info ? `${info[0]} — ${T(info[1], info[2])}` : (t.name || t.id)
    }
    function triggerWhen(t) {
      const sc = t.schedule || {}
      if (sc.type === 'interval') return T(`每 ${sc.minutes} 分钟`, `every ${sc.minutes} min`)
      if (sc.type === 'daily') return T(`每天 ${sc.time}`, `daily ${sc.time}`)
      return ''
    }

    function Panel() {
      const [data, setData] = useState(null)
      const [err, setErr] = useState('')
      const [loading, setLoading] = useState(true)
      const [tab, setTab] = useState('tasks')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const [form, setForm] = useState(null)
      const [onboard, setOnboard] = useState(null)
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
          enabled: s.enabled,
          llmEnabled: s.llm.enabled, llmBudget: s.llm.dailyBudget,
          sessionId: s.channels.sessionId, newSessionCwd: s.channels.newSessionCwd,
          notifyWebhook: s.channels.notifyWebhook || '', imWebhook: s.channels.imWebhook || '',
          syncEnabled: s.sync.enabled, syncUrl: s.sync.url, syncUser: s.sync.user, syncToken: '', syncHasToken: !!s.sync.token, syncInterval: s.sync.intervalMinutes,
        }))
        if (!s.onboardingDone && !onboard) setOnboard({ analysisRange: s.analysisRange || '7d' })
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
      const toggleTrigger = async (t) => { try { await rpc('triggers.save', { trigger: { ...t, enabled: !t.enabled } }); await load() } catch (e) { setNotice(String(e && e.message ? e.message : e)) } }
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
            enabled: !!form.enabled,
            llm: { enabled: !!form.llmEnabled, dailyBudget: Number(form.llmBudget) || 0 },
            channels: { sessionId: form.sessionId || '', notifyWebhook: form.notifyWebhook || '', imWebhook: form.imWebhook || '', newSessionCwd: form.newSessionCwd || '' },
            sync: { enabled: !!form.syncEnabled, url: form.syncUrl || '', user: form.syncUser || '', intervalMinutes: Number(form.syncInterval) || 5 },
          }
          if (form.syncToken) patch.sync.token = form.syncToken
          const v = await rpc('settings.save', { patch })
          setData((prev) => prev ? { ...prev, settings: v.settings } : prev)
          setNotice(T('设置已保存', 'Settings saved'))
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const testLlm = async () => {
        setBusy(true); setNotice('')
        try { const r = await rpc('llm.test'); setNotice(`LLM 可用（${r.provider}/${r.model}，${r.tokens} tokens）：${r.text.slice(0, 80)}`) }
        catch (e) { setNotice(`LLM 测试失败：${String(e && e.message ? e.message : e)}`) } finally { setBusy(false) }
      }
      const finishOnboarding = async () => {
        try {
          await rpc('onboarding.complete', { analysisRange: onboard.analysisRange || '7d', defaultAction: 'A1' })
          setNotice('')
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) }
      }

      const set = (k, v) => setForm((prev) => prev ? { ...prev, [k]: v } : prev)
      const input = (value, onChange, extra) => h('input', { style: S.input, value: value ?? '', onChange: (e) => onChange(e.target.value), ...(extra || {}) })
      const field = (label, node) => h('div', { style: S.field }, h('label', { style: S.label }, label), node)

      if (loading) return h('div', { style: S.wrap }, T('正在加载大总管…', 'Loading…'))
      if (err) return h('div', { style: S.wrap }, h('div', { style: S.err }, T('加载失败：', 'Load failed: ') + err), h('button', { style: S.btnGhost, onClick: () => { setLoading(true); void load() } }, T('重试', 'Retry')))

      // ── onboarding（v4）──
      if (onboard && data && !data.settings.onboardingDone) {
        return h('div', { style: S.wrap },
          h('div', { style: S.title }, '👋 ' + T('欢迎使用大总管', 'Welcome to Dazongguan')),
          h('div', { style: S.sub }, T('大总管是你的个人助理：先做「行为洞察」读懂你在用各个 agent 做什么，再对每个任务深入调研、写下任务档案（初衷 / 需求 / 设计 / 变动 / 完成标准 / 出处），之后主动推进——派活给合适的 agent、跟进、核实；只在需要你拍板或验收时找你。', 'Your personal assistant: insight finds tasks, it researches and writes a dossier for each, then proactively pushes work forward — only bothering you for decisions or acceptance.')),
          h('div', { style: S.card },
            h('div', { style: S.h2 }, T('1. 先看多久的会话？', 'How far back should it look?')),
            h('div', { style: S.row }, RANGES.map(([v, zh, en]) => h('button', { key: v, style: onboard.analysisRange === v ? { ...S.btn, padding: '0 10px' } : { ...S.btnGhost, padding: '0 10px' }, onClick: () => setOnboard({ ...onboard, analysisRange: v }) }, T(zh, en)))),
            h('div', { style: { ...S.hint, marginTop: 6 } }, T('选完就开始：大总管会先在后台跑一遍行为洞察，再为发现的每个任务调研建档。之后可在「行为洞察」页随时改范围。', 'Starts insight in the background, then researches every task it finds.'))),
          h('div', { style: S.row },
            h('button', { style: S.btn, onClick: () => { void finishOnboarding() } }, T('开始使用', 'Start')),
            h('span', { style: S.hint }, T('数据都在本机（~/.dsh/dazongguan）。', 'All data stays local (~/.dsh/dazongguan).'))),
          notice ? h('div', { style: { ...S.err, marginTop: 6 } }, notice) : null)
      }

      const s = data.settings; const st = data.state || {}; const tasks = data.tasks || []; const doss = data.dossiers || {}
      const job = data.ledger && data.ledger.job
      const jobPhase = job ? ({ summarize: T('逐会话摘要', 'Summarizing'), merge: T('归并工作项 + 提炼习惯', 'Merging'), habits: T('提炼习惯', 'Habits') }[job.phase] || job.phase) : ''
      const jobPct = job && job.total ? Math.min(100, Math.round((Number(job.done) || 0) / job.total * 100)) : 0
      const tabBtn = (id, label) => h('button', { key: id, style: tab === id ? { ...S.tab, ...S.tabOn } : S.tab, onClick: () => setTab(id) }, label)

      // ── 任务看板 + 任务档案 ──────────────────────────────────────────────────
      const dossierView = (t) => {
        const d = doss[t.id]
        if (!d) return h('div', { style: { ...S.hint, marginTop: 2 } }, T('📄 未建档 — 等大总管深入调研后写入', '📄 No dossier yet'))
        return h('details', { style: { marginTop: 2 } },
          h('summary', { style: { ...S.hint, cursor: 'pointer' } }, `📄 任务档案 · 更新 ${fmtTime(d.updatedAt)}`),
          h('div', { style: { ...S.meta, marginTop: 2, whiteSpace: 'pre-wrap', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' } },
            `【初衷】${d.origin}\n【需求】${d.requirements}\n【设计】${d.design}\n【变动】${d.changes}\n【时间节点】起 ${d.startedAt || '—'} · 已用 ${elapsedOf({ startedAt: d.startedAt, status: t.status, updatedAt: t.updatedAt }) || '—'} · 截止 ${d.due || '—'} · 下一节点 ${d.nextAt || '—'} ${d.nextNode || ''}\n【完成标准】${(d.criteria || []).map((c) => `[${c.check}] ${c.text}`).join('；') || '—'}\n【出处】${(d.sources || []).join('；') || '—'}`))
      }

      const tasksTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.h2 }, T('任务看板', 'Task board')),
          h('div', { style: S.hint }, T('大总管在会话里维护。行为洞察发现任务后会先由它深入调研并写「任务档案」（初衷 / 需求 / 设计 / 变动 / 完成标准 / 出处），没建档不会下结论；点开每条可看档案。', 'Maintained by 大总管; each task gets a researched dossier (origin / requirements / design / changes / criteria / sources).'))),
        TASK_COLS.map(([status, zh, en]) => {
          const list = tasks.filter((t) => (t.status || 'todo') === status)
          return h('div', { key: status, style: S.card },
            h('div', { style: S.h2 }, `${T(zh, en)}（${list.length}）`),
            list.length ? list.map((t) => h('div', { key: t.id, style: { padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
              h('div', { style: S.row },
                h('span', { style: { flex: 1, fontWeight: 600 } }, t.title, t.nextStep ? h('span', { style: { ...S.hint, fontWeight: 400 } }, ` → ${t.nextStep}`) : null),
                t.source === 'insight' ? h('span', { style: S.badge }, T('来自行为洞察', 'from insight')) : null,
                t.source === 'dispatch' ? h('span', { style: S.badge }, T('大总管派活', 'dispatched')) : null,
                t.agent ? h('span', { style: S.hint }, t.agent) : null,
                t.meshTaskId ? h('span', { style: S.hint }, t.meshTaskId) : null),
              h('div', { style: S.meta }, elapsedOf(t) ? `⏱ ${t.status === 'done' ? '耗时共 ' : '已 '}${elapsedOf(t)}${t.startedAt ? ' · 起 ' + String(t.startedAt).slice(0, 16) : ''}` : '⏱ 无时间节点'),
              t.status === 'paused' ? h('div', { style: S.meta }, `⏸ 恢复条件：${t.resumeWhen || '待大总管补（等条件满足/老板恢复）'}`) : null,
              dossierView(t),
              (t.resultSummary || t.error) ? h('div', { style: { ...S.meta, marginTop: 2 } }, t.error ? `失败：${t.error}` : `结果：${String(t.resultSummary).slice(0, 400)}`) : null)) : h('div', { style: S.hint }, '—'))
        }),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      // ── 行为洞察 ──────────────────────────────────────────────────────────
      const lg = data.ledger || { items: [] }
      const lgItems = lg.items || []
      const lgStat = { continue: lgItems.filter((x) => x.status === 'continue' || !x.status), waiting: lgItems.filter((x) => x.status === 'waiting'), done: lgItems.filter((x) => x.status === 'done') }
      const LG_LABEL = { continue: T('需要推进', 'Continue'), waiting: T('等待中', 'Waiting'), done: T('已完成（可归档）', 'Done') }
      const AGENT_NAME = { dsh: 'DSH', opencode: 'opencode', hermes: 'Hermes' }
      const habits = (data.habits && data.habits.habits || []).filter((x) => x.status !== 'retired')
      const insightTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.row }, h('span', { style: { ...S.h2, margin: 0 } }, T('行为洞察', 'Behavior insight')),
            h('span', { style: { ...S.hint, marginLeft: 'auto' } }, lg.generatedAt ? `${T('更新', 'Updated')} ${fmtTime(lg.generatedAt)} · ${lg.days || 7} 天 · ${lg.sessionCount || 0} 个会话` : T('还没有分析结果', 'No insight yet')),
            h('button', { style: S.btn, disabled: busy, onClick: () => { void run('E5') } }, busy ? T('开始中…', 'Starting…') : T('运行行为洞察', 'Run insight'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('扫 DSH / opencode / Hermes 会话 → 工作项 + 用户习惯 + Agent 一览。发现新任务或有变动时，会交给大总管深入调研并写任务档案（任务页可看）。', 'Scans sessions for work items, user habits and the agent roster; new/changed tasks are handed to 大总管 for dossiers.')),
          h('div', { style: { ...S.row, marginTop: 6 } },
            h('span', { style: S.hint }, T('洞察范围', 'Range')),
            h('select', { style: { ...S.input, width: 140 }, value: (data.settings && data.settings.analysisRange) || '7d', onChange: (e) => { void setInsightRange(e.target.value) } },
              RANGES.map(([v, zh, en]) => h('option', { key: v, value: v }, T(zh, en)))),
            h('span', { style: S.hint }, T('改完会自动按新范围重跑（后台逐批摘要，带进度条）', 'Changing it re-runs the insight in the background'))),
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
              a.lastAt ? h('span', { style: { ...S.hint, marginLeft: 'auto' } }, fmtTime(a.lastAt)) : null),
            (a.roles || []).length ? h('div', { style: { ...S.meta, marginLeft: 8, marginTop: 2 } },
              (a.roles || []).map((r) => h('div', { key: r.id, style: { padding: '1px 0' } },
                `└ ${r.id}（${r.sessions}${r.isSub ? '，子 agent' : ''}）${r.usedFor ? ' — ' + r.usedFor : ''}${r.note ? '（' + r.note + '）' : ''}`))) : null,
            (a.projects || []).length ? h('div', { style: { ...S.meta, marginLeft: 8 } }, `项目：${a.projects.join('、')}`) : null))) : null,
        habits.length ? h('div', { style: S.card },
          h('div', { style: S.h2 }, T(`用户习惯（${habits.length} 条）`, `User habits (${habits.length})`)),
          habits.map((x) => h('div', { key: x.id, style: { padding: '4px 0' } },
            h('div', { style: S.row },
              h('span', { style: S.badge }, x.kind || 'habit'),
              h('span', { style: { flex: 1, marginLeft: 6 } }, x.statement),
              h('span', { style: S.hint }, `${x.confidence || ''}${x.lastSeen ? ' · ' + fmtTime(x.lastSeen) : ''}`)),
            x.evidence ? h('div', { style: { ...S.meta, marginLeft: 6 } }, `依据：${x.evidence}`) : null))) : h('div', { style: S.card }, h('div', { style: S.h2 }, T('用户习惯', 'User habits')), h('div', { style: S.hint }, T('还没有用户习惯（首次分析完成前先按没有习惯来）。', 'No habits yet.'))),
        h('div', { style: S.h2, marginTop: 4 }, T('洞察台账（工作项）', 'Work items')),
        ['continue', 'waiting', 'done'].map((stt) => {
          const list = lgStat[stt]
          return h('div', { key: stt, style: S.card },
            h('div', { style: S.h2 }, `${LG_LABEL[stt]}（${list.length}）`),
            list.length ? list.map((it) => h('div', { key: it.id, style: { padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
              h('div', { style: S.row },
                h('span', { style: { fontWeight: 600 } }, it.title),
                h('span', { style: { ...S.hint, marginLeft: 'auto' } }, `${(it.agents || []).map((a) => AGENT_NAME[a] || a).join('/')}${(it.roles || []).length ? ' · ' + it.roles.slice(0, 3).join('/') : ''} · ${it.sessionCount} ${T('个会话', 'sessions')} · ${fmtTime(it.recentAt)}`)),
              it.summary ? h('div', { style: S.itemSum }, it.summary) : null,
              it.suggestion ? h('div', { style: { ...S.meta, marginTop: 2 } }, `💡 ${it.suggestion}`) : null,
              (it.nextSteps || []).length ? h('div', { style: { ...S.meta, marginTop: 2 } }, `下一步：${it.nextSteps.join(' ／ ').slice(0, 200)}`) : null)) : h('div', { style: S.hint }, '—'))
        }),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      // ── 触发规则 ──────────────────────────────────────────────────────────
      const triggers = data.triggers || []
      const lastRun = st.triggerLastRun || {}
      const triggersTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.h2 }, T('触发规则', 'Triggers')),
          h('div', { style: { ...S.hint, marginBottom: 4 } }, T('到点唤醒大总管或跑巡检（内置 5 条）。大总管也会因「任务调研」「派活结果」等消息被唤醒。', 'Built-in schedules wake 大总管; it also wakes on task-research and dispatch-result messages.')),
          triggers.length ? triggers.map((t) => h('div', { key: t.id, style: { padding: '5px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
            h('div', { style: S.row },
              h('span', { style: S.badge }, t.id),
              h('span', { style: { fontWeight: 600 } }, triggerDesc(t)),
              h('span', { style: S.hint }, triggerWhen(t)),
              h('span', { style: { ...S.hint, marginLeft: 'auto' } }, lastRun[t.id] ? `${T('上次 ', 'last ')}${fmtTime(lastRun[t.id])}` : ''),
              h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => { void toggleTrigger(t) } }, t.enabled ? T('停用', 'Disable') : T('启用', 'Enable'))))) : h('div', { style: S.hint }, '—')),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      // ── 运行日志 ──────────────────────────────────────────────────────────
      const logsTab = h('div', null,
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('运行状态', 'Status')),
          h('div', { style: S.hint }, `上次运行：${st.lastRunAt ? fmtTime(st.lastRunAt) : '还没跑过'}${st.lastRunSummary ? ` · ${st.lastRunSummary}` : ''}`),
          h('div', { style: { ...S.hint, marginTop: 4 } }, `LLM 今日 ${st.llmTokensToday || 0} tokens · 累计 ${st.llmTotalTokens || 0} tokens`),
          job && job.status === 'running' ? h('div', { style: { ...S.hint, marginTop: 4 } }, `行为洞察：${jobPhase} ${job.done || 0}/${job.total || 0}（${jobPct}%）`) : null,
          job && job.status === 'error' ? h('div', { style: { ...S.err, marginTop: 4 } }, `行为洞察出错：${job.error || ''}`) : null),
        h('div', { style: S.card }, h('div', { style: S.row }, h('span', { style: { ...S.h2, margin: 0 } }, T('最近审计', 'Recent audit')),
          h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12, marginLeft: 'auto' }, onClick: () => { void loadAudit() } }, T('刷新', 'Refresh'))),
          (audit && audit.length) ? audit.map((a, i) => h('div', { key: i, style: { ...S.hint, padding: '2px 0' } }, `${fmtTime(a.ts)} · ${a.type}${a.triggerId ? ` · ${a.triggerId}` : ''}${a.title ? ` · ${a.title}` : ''}${a.summary ? ` · ${a.summary}` : ''}${a.error ? ` · ${a.error}` : ''}${a.reason ? ` · ${a.reason}` : ''}`)) : h('div', { style: S.hint }, T('点「刷新」加载最近审计', 'Click refresh to load recent audit'))))

      // ── 设置 ──────────────────────────────────────────────────────────────
      const settingsTab = form ? h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.h2 }, T('大总管', 'Dazongguan')),
          h('label', { style: { ...S.row, gap: 6, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: !!form.enabled, onChange: (e) => set('enabled', e.target.checked) }),
            h('span', null, T('启用大总管（自动巡检 / 行为洞察 / 提醒 / 派活）', 'Enable Dazongguan'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('关闭后不再唤醒、不再运算；任务看板与任务档案保留。', 'When off, no triggers run; tasks and dossiers stay.'))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('模型 / LLM', 'Model / LLM')),
          h('div', { style: S.grid },
            field(T('启用 LLM', 'Enable LLM'), h('input', { type: 'checkbox', checked: !!form.llmEnabled, onChange: (e) => set('llmEnabled', e.target.checked) })),
            field(T('每日 token 预算（0=无限）', 'Daily token budget (0=unlimited)'), input(form.llmBudget, (v) => set('llmBudget', v), { type: 'number' })),
            h('button', { style: S.btnGhost, disabled: busy, onClick: () => { void testLlm() } }, T('测试 LLM', 'Test LLM'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, `当前模型：${data.llm?.provider || '?'} / ${data.llm?.model || '?'}（默认用 DSH 默认模型）`)),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('会话', 'Session')),
          h('div', { style: S.grid },
            field(T('大总管会话 Session ID', 'Owner session'), input(form.sessionId, (v) => set('sessionId', v), { placeholder: 'session-...' })),
            field(T('新建会话工作目录', 'New session cwd'), input(form.newSessionCwd, (v) => set('newSessionCwd', v), { placeholder: 'D:\\DSH Workspace' }))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('大总管的汇报、提醒、任务调研都投递到它的专属会话；会话不存在时会在首次引导完成时自动新建。', 'Reports, reminders and task-research requests go to its owner session.'))),
        h('details', { style: S.card }, h('summary', { style: { ...S.h2, cursor: 'pointer' } }, T('高级（可选）', 'Advanced')),
          h('div', { style: { ...S.h2, marginTop: 8 } }, T('通知 Webhook', 'Notify webhooks')),
          h('div', { style: S.grid },
            field(T('通知 Webhook', 'Notify webhook'), input(form.notifyWebhook, (v) => set('notifyWebhook', v))),
            field(T('IM Webhook', 'IM webhook'), input(form.imWebhook, (v) => set('imWebhook', v)))),
          h('div', { style: { ...S.h2, marginTop: 10 } }, T('跨设备同步（可选）', 'Cross-device sync')),
          h('div', { style: S.grid },
            field(T('启用同步', 'Enable sync'), h('input', { type: 'checkbox', checked: !!form.syncEnabled, onChange: (e) => set('syncEnabled', e.target.checked) })),
            field(T('同步地址', 'Sync URL'), input(form.syncUrl, (v) => set('syncUrl', v), { placeholder: 'http://127.0.0.1:8787' })),
            field(T('用户', 'User'), input(form.syncUser, (v) => set('syncUser', v), { placeholder: 'alice' })),
            field(T('令牌（留空不改）', 'Token'), input(form.syncToken, (v) => set('syncToken', v), { type: 'password', placeholder: form.syncHasToken ? T('已保存', 'Saved') : '' })),
            field(T('同步间隔（分钟）', 'Sync interval (min)'), input(form.syncInterval, (v) => set('syncInterval', v), { type: 'number' })),
            h('button', { style: S.btnGhost, disabled: busy, onClick: async () => { setBusy(true); try { const r = await rpc('sync.run'); setNotice(r.skipped ? T('同步未启用', 'Sync disabled') : T('同步完成', 'Synced')) } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) } } }, T('立即同步', 'Sync now'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('同步用户创建的事件、任务和画像；内置事件与设置（含凭据）不上传。', 'Syncs user triggers, tasks and profile; built-in triggers and settings are not uploaded.'))),
        h('div', { style: S.row },
          h('button', { style: S.btn, disabled: busy, onClick: () => { void save() } }, busy ? T('保存中…', 'Saving…') : T('保存设置', 'Save settings')),
          notice ? h('span', { style: S.ok }, notice) : null),
        h('div', { style: { ...S.hint, marginTop: 8 } }, `数据目录：${data.dataDir}`)) : null

      return h('div', { style: S.wrap },
        h('div', { style: S.hero }, h('span', { style: S.title }, '🏛️ ' + T('大总管', 'Dazongguan')), h('div', { style: S.row },
          h('button', { style: S.btnGhost, onClick: () => { void load() } }, T('刷新', 'Refresh')),
          h('button', { style: S.btn, disabled: busy, onClick: () => { void run() } }, busy ? T('巡检中…', 'Scanning…') : T('立即巡检', 'Scan now')))),
        h('div', { style: S.sub }, T('个人助理：行为洞察找任务 → 调研建档 → 主动推进（派活 / 跟进 / 核实）→ 只在要你拍板或验收时找你。', 'Personal assistant: insight finds tasks, dossiers are researched, work is pushed forward — only pinging you for decisions or acceptance.')),
        h('div', { style: { ...S.row, marginTop: 4, flexWrap: 'wrap' } },
          h('span', { style: S.badge }, s.enabled ? T('已开启', 'On') : T('已暂停', 'Paused')),
          h('span', { style: S.hint }, st.lastRunAt ? `上次运行 ${fmtTime(st.lastRunAt)}${st.lastRunSummary ? ' · ' + st.lastRunSummary : ''}` : T('还没跑过', 'Not run yet')),
          h('span', { style: S.hint }, `LLM 今日 ${st.llmTokensToday || 0} tokens`),
          job && job.status === 'running' ? h('span', { style: S.hint }, `行为洞察 ${job.done || 0}/${job.total || 0}`) : null),
        h('div', { style: S.tabs }, tabBtn('tasks', T('任务', 'Tasks')), tabBtn('insight', T('行为洞察', 'Insight')), tabBtn('triggers', T('触发规则', 'Triggers')), tabBtn('logs', T('运行日志', 'Logs')), tabBtn('config', T('设置', 'Settings'))),
        tab === 'tasks' ? tasksTab : tab === 'insight' ? insightTab : tab === 'triggers' ? triggersTab : tab === 'logs' ? logsTab : settingsTab)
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
        try { ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dazongguan' }, Panel)) }
        catch (e) { console.warn('[dsh-dazongguan] failed to register main panel: ' + ((e && e.message) || e)) }
        try { ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'dazongguan', order: 30, label: () => T('大总管', 'Dazongguan') }, PanelIcon)) }
        catch (e) { console.warn('[dsh-dazongguan] failed to register sidebar entry: ' + ((e && e.message) || e)) }
      },
    }
  },
})
