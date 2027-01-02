// dsh-dazongguan — Client half. Renders 「大总管」 panel in the Plugin Manager
// bundle page (plugins.bundle.config slot) + main panel / sidebar entry.
// v4 界面：任务看板 + 任务档案 / 了解你 / 触发规则 / 运行日志 / 设置 + 首次使用引导。
window.__ModuleLoader__.load({
  id: 'dsh-dazongguan',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React
    const T = (zh, en) => (typeof navigator !== 'undefined' && navigator.language && navigator.language.toLowerCase().startsWith('zh') ? zh : en)
    const clip = (value, max) => {
      const s = String(value ?? '').replace(/\s+/g, ' ').trim()
      return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s
    }
    // 主色沿用大总管/DSH 的蓝色强调；主题 token 的 brand-primary 在浅色主题是近似黑色，翻转时白字对比会不可控。
    const ACCENT = '#339CFF'

    // N13：面板视觉规范。全部使用宿主主题 token（浅/深色自适应），不引入外部资源。
    const PANEL_CSS = `
.dzg-panel{box-sizing:border-box;-webkit-font-smoothing:antialiased}
.dzg-panel *{box-sizing:border-box}
.dzg-panel button{font-family:inherit;transition:background-color .15s ease,border-color .15s ease,color .15s ease,box-shadow .15s ease,transform .1s ease}
.dzg-panel button:not(:disabled){cursor:pointer}
.dzg-panel button:not(:disabled):hover{filter:brightness(.985)}
.dzg-panel button:not(:disabled):active{transform:translateY(1px)}
.dzg-panel button:disabled{opacity:.52;cursor:not-allowed}
.dzg-panel button:focus-visible,.dzg-panel select:focus-visible,.dzg-panel summary:focus-visible{outline:2px solid #339CFF;outline-offset:2px}
.dzg-panel input,.dzg-panel select,.dzg-panel textarea{font-family:inherit}
.dzg-panel input[type="checkbox"]{width:16px;height:16px;min-width:16px;margin:0;flex:0 0 16px;align-self:flex-start;accent-color:#339CFF;cursor:pointer}
.dzg-panel input[type="checkbox"].dzg-switch{appearance:none;-webkit-appearance:none;position:relative;width:36px;height:20px;min-width:36px;padding:0;border:none;border-radius:999px;background:var(--dsw-alias-border-l2);align-self:center;vertical-align:middle;transition:background .16s ease}
.dzg-panel input[type="checkbox"].dzg-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.28);transition:transform .16s ease}
.dzg-panel input[type="checkbox"].dzg-switch:checked{background:#339CFF}
.dzg-panel input[type="checkbox"].dzg-switch:checked::after{transform:translateX(16px)}
.dzg-panel input[type="checkbox"].dzg-switch:disabled{opacity:.55}
.dzg-panel input:not([type="checkbox"]):not([type="radio"]):focus,.dzg-panel select:focus,.dzg-panel textarea:focus{outline:none;border-color:#339CFF!important;box-shadow:0 0 0 3px rgba(51,156,255,.16)}
.dzg-panel .dzg-tab:not(.dzg-tab-on):hover{background:var(--dsw-alias-bg-layer-1)!important;color:var(--dsw-alias-label-primary)!important}
.dzg-panel details>summary{list-style:none;user-select:none}
.dzg-panel details>summary::-webkit-details-marker{display:none}
.dzg-panel details.dzg-fold>summary::before{content:'▸';display:inline-block;font-size:10px;line-height:1;color:var(--dsw-alias-label-tertiary);margin-right:6px;transition:transform .15s ease}
.dzg-panel details.dzg-fold[open]>summary::before{transform:rotate(90deg)}
.dzg-panel .dzg-task-row{transition:background-color .12s ease}
.dzg-panel .dzg-task-row:hover{background:var(--dsw-alias-bg-layer-2)}
.dzg-panel .dzg-task-row:focus-within{background:var(--dsw-alias-bg-layer-2)}
.dzg-panel::-webkit-scrollbar{width:8px;height:8px}
.dzg-panel::-webkit-scrollbar-track{background:transparent}
.dzg-panel::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l2);border-radius:999px;border:2px solid transparent;background-clip:padding-box}
.dzg-panel::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-label-tertiary);border:2px solid transparent;background-clip:padding-box}
`

    const S = {
      wrap: { padding: '6px 2px 24px', color: 'var(--dsw-alias-label-primary)', fontSize: 13, lineHeight: 1.65 },
      heroCard: { display: 'flex', flexDirection: 'column', gap: 10, padding: '16px 18px', margin: '0 0 12px', borderRadius: 16, border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', background: 'linear-gradient(135deg, rgba(51,156,255,.11) 0%, rgba(51,156,255,.035) 38%, var(--dsw-alias-bg-layer-1, transparent) 76%)', boxShadow: '0 1px 2px rgba(0,0,0,.035)' },
      hero: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', margin: 0 },
      brand: { width: 42, height: 42, flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 13, color: '#fff', background: 'linear-gradient(135deg, #4CA7FF 0%, #2F73EB 100%)', boxShadow: '0 5px 12px rgba(37,99,235,.24)' },
      title: { fontSize: 20, fontWeight: 700, letterSpacing: '-.2px', lineHeight: 1.3 },
      h2: { fontSize: 14, fontWeight: 650, letterSpacing: '.1px', margin: '0 0 8px', lineHeight: 1.45 },
      sub: { fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)', margin: '3px 0 0', lineHeight: 1.55 },
      tabs: { display: 'flex', gap: 3, margin: '0 0 12px', padding: 4, borderRadius: 12, background: 'var(--dsw-alias-bg-layer-2)', width: 'fit-content', maxWidth: '100%', flexWrap: 'wrap', border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))' },
      tab: { height: 30, padding: '0 14px', borderRadius: 9, border: '1px solid transparent', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap' },
      tabOn: { background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', color: ACCENT, fontWeight: 650, boxShadow: '0 1px 3px rgba(0,0,0,.09)' },
      card: { border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', borderRadius: 14, padding: '14px 16px', margin: '0 0 12px', background: 'var(--dsw-alias-bg-layer-1, transparent)', boxShadow: '0 1px 2px rgba(0,0,0,.035)' },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      btn: { height: 32, padding: '0 14px', borderRadius: 9, border: '1px solid #339CFF', background: '#339CFF', color: '#fff', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 1px 3px rgba(51,156,255,.24)' },
      btnGhost: { height: 32, padding: '0 13px', borderRadius: 9, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap' },
      input: { height: 34, padding: '0 10px', borderRadius: 9, border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: 12.5, boxSizing: 'border-box' },
      label: { fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-label-secondary)', display: 'block', margin: '0 0 5px', lineHeight: 1.45 },
      badge: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 500, lineHeight: 1.5, padding: '2px 8px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
      itemSum: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.7 },
      meta: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)', marginTop: 4, lineHeight: 1.6 },
      ok: { color: 'var(--dsw-alias-state-success-primary, #1a9c62)', fontSize: 12 },
      err: { color: 'var(--dsw-alias-state-error-primary, #d9534f)', fontSize: 12 },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.6 },
      field: { display: 'flex', flexDirection: 'column', minWidth: 140, flex: '1 1 180px' },
      grid: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' },
      softPanel: { padding: '10px 12px', borderRadius: 11, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))' },
    }

    const RANGES = [['7d', '最近 1 周', '1 week'], ['14d', '最近 2 周', '2 weeks'], ['30d', '最近 1 个月', '30 days'], ['all', '全部', 'All']]
    const onboardingStageOfClient = (s) => (s && ['learning', 'ready'].includes(s.onboardingStage) ? s.onboardingStage : (s && s.onboardingDone ? 'ready' : 'welcome'))
    const learningClientProgress = (job, state) => {
      const total = Math.max(0, Number(job && job.total) || 0)
      const done = Math.min(total, Math.max(0, Number(job && job.done) || 0))
      let pct = total ? Math.min(99, Math.round(done / total * 100)) : 0
      let label = T('正在逐条看会话', 'Reading your sessions')
      if (state && state.learningReportPending) { pct = 99; label = T('正在整理了解报告', 'Writing your report') }
      else if (!job) { pct = 0; label = T('正在准备，马上开始', 'Getting ready') }
      else if (job.status === 'error') label = T('刚才整理时遇到一点问题，正在重试', 'Retrying after a small issue')
      else if (job.phase === 'merge' || job.phase === 'habits') { pct = Math.max(pct, job.phase === 'habits' ? 96 : 90); label = job.phase === 'habits' ? T('正在整理工作习惯', 'Organizing work habits') : T('正在整理工作事项和常用助手', 'Organizing work items and assistants') }
      else if (job.phase === 'summarize' && total === 0) label = T('正在准备要看的会话', 'Preparing your sessions')
      return { total, done, pct, label }
    }
    const TASK_SECTIONS = [
      { key: 'doing', zh: '在跑', en: 'Doing', icon: '🏃', color: '#1a9c62' },
      { key: 'waiting', zh: '等你决定', en: 'Needs you', icon: '⏳', color: '#cc8a00' },
      { key: 'paused', zh: '已暂停', en: 'Paused', icon: '⏸', color: '#6b778c' },
      { key: 'review', zh: '待你验收', en: 'Review', icon: '🔍', color: '#8a63d2' },
      { key: 'todo', zh: '待办', en: 'To do', icon: '📋', color: '#5a8dee' },
      { key: 'done', zh: '已完成', en: 'Done', icon: '✅', color: '#339CFF' },
    ]
    const HABIT_KIND = { 'agent-role': ['Agent 分工', 'Agent role'], 'subagent-role': ['子 Agent 分工', 'Sub-agent role'], workflow: ['工作流程', 'Workflow'], identity: ['身份安排', 'Identity'] }
    const SUGGESTION_STATE = {
      pending: ['待通知', 'Pending'], offered: ['等您决定', 'Needs you'], accepted: ['已采纳', 'Accepted'], rejected: ['已拒绝', 'Rejected'], expired: ['已过期', 'Expired'],
    }
    const TRIGGER_INFO = {
      E2: ['心跳巡检', '唤醒大总管并运行智能心跳/巡检；自动运行的暂停/工作单复查块只带有效 auto 且非歧义的暂停任务与到期工作单，手动触发保留全量复查', 'Heartbeat — wakes the butler and runs smart patrols; automatic paused/runtime-work review blocks only include effective-auto, non-ambiguous tasks and due work, while manual runs keep the full review'],
      E5: ['了解你', '看 DSH / opencode / Hermes 及经 agent-mesh 接入的其他助手会话 → 工作项 / 习惯 / 助手一览；新任务交大总管深入调研写任务档案', 'Getting to know you — scan DSH / opencode / Hermes and other agent-mesh assistants’ sessions and hand new tasks to 大总管 for dossiers'],
      E6: ['任务与会话巡检', '合并检查：会话发现、会话卡住/未收尾、任务结果、看板到期/卡住、白天新会话进展同步（原 E6/E7/E9 + 新增进展核对）；看板提醒只针对有效 auto 且非歧义的待办/进行中任务', 'Merged task & session patrol (discovery / pending / job results / board) + daytime progress sync; board reminders apply only to effective-auto, non-ambiguous todo/doing tasks'],
      E7: ['任务完成 / 失败', '跟踪的会话与 DSH 定时任务结果', 'Job results check'],
      E9: ['任务看板巡检（已并入 E6）', '历史名称；现由 E6 看板子检查处理到期 / 卡住提醒，仅针对有效 auto 且非歧义的待办/进行中任务', 'Legacy name; merged into E6 board check for effective-auto, non-ambiguous todo/doing tasks'],
    }

    function finiteMs(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return 0
      const v = n < 1e11 ? n * 1000 : n // 兼容秒级遗留数据；正常字段均为毫秒
      return v <= 8640000000000000 ? v : 0
    }
    function fmtTime(ms) {
      const n = finiteMs(ms)
      if (!n) return '—'
      const d = new Date(n); if (!Number.isFinite(d.getTime())) return '—'
      const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }
    function fmtBytes(n) {
      const x = Number(n) || 0
      if (x < 1024 ** 2) return (x / 1024).toFixed(1) + ' KB'
      if (x < 1024 ** 3) return (x / 1024 ** 2).toFixed(1) + ' MB'
      return (x / 1024 ** 3).toFixed(2) + ' GB'
    }
    function bkSnapSizeLabel(x) {
      const total = fmtBytes(x.totalBytes || 0)
      const hasNew = x && typeof x.newBytes === 'number' && Number.isFinite(x.newBytes)
      if (!hasNew) return T(`可还原总计 ${total}（旧备份摘要未保存本次新增细节）`, `Restorable total ${total} (legacy summary did not store new-byte details)`)
      const chunks = Number.isFinite(Number(x.newChunks)) ? T(`（${Number(x.newChunks)} 个新块）`, ` (${Number(x.newChunks)} new chunks)`) : ''
      return T(`本次新增 ${fmtBytes(x.newBytes)}${chunks}；可还原总计 ${total}`, `New ${fmtBytes(x.newBytes)}${chunks}; restorable total ${total}`)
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
    function watchWhen(w) {
      if (w.frequency === 'hourly') return T('约每小时（每次心跳）', '~hourly')
      if (w.frequency === 'weekly') return T(`每${['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'][w.weekday] || '周一'} ${w.at || '09:00'}`, `weekly ${w.at || '09:00'}`)
      return T(`每天 ${w.at || '09:00'}`, `daily ${w.at || '09:00'}`)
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
      const [taskFold, setTaskFold] = useState({})
      const [watchEdit, setWatchEdit] = useState(null)
      const [backupSnap, setBackupSnap] = useState('')
      const [backupCats, setBackupCats] = useState(null)

      const getConn = () => { try { return ctxRef.get('connection') } catch { return undefined } }
      const rpc = async (endpoint, payload) => {
        const conn = getConn()
        if (!conn || !conn.rpc || typeof conn.rpc.call !== 'function') throw new Error(T('宿主连接不可用', 'Host connection unavailable'))
        const result = await conn.rpc.call('/api', 'dazongguan', { endpoint, ...(payload || {}) }, undefined)
        if (!result || result.ok !== true) throw new Error((result && result.error && result.error.message) || T('调用失败', 'Call failed'))
        return result.value
      }

      // 设置表单的权威来源：保存/刷新后都要同步，避免外部改过的设置还用旧表单值覆盖回去
      const formFromSettings = (s) => ({
        enabled: s.enabled,
        llmEnabled: s.llm.enabled, llmBudget: s.llm.dailyBudget,
        sessionId: s.channels.sessionId, newSessionCwd: s.channels.newSessionCwd, windowsToast: s.channels.windowsToast !== false,
        syncEnabled: s.sync.enabled, syncUrl: s.sync.url, syncUser: s.sync.user, syncToken: '', syncHasToken: !!s.sync.token, syncInterval: s.sync.intervalMinutes,
        tasksStallDays: (s.tasks && s.tasks.stallDays) || 3,
        advancePolicyDefault: (s.tasks && s.tasks.defaultAdvancePolicy) || 'manual',
        discoveryEnabled: !s.discovery || s.discovery.enabled !== false,
        discoveryMode: (s.discovery && s.discovery.mode) || 'ask',
        backupEnabled: !!(s.backup && s.backup.enabled === true), backupDir: (s.backup && s.backup.dir) || '', backupDailyAt: (s.backup && s.backup.dailyAt) || '03:00',
        experienceEnabled: !s.experience || s.experience.enabled !== false,
        experienceRead: !s.experience || s.experience.read !== false,
        experienceAutoWrite: !s.experience || s.experience.autoWrite !== false,
        experienceWriteTarget: (s.experience && s.experience.writeTarget) || 'local',
        experienceMaxCards: (s.experience && s.experience.maxCards) || 5,
        experienceMaxChars: (s.experience && s.experience.maxInjectionChars) || 2000,
        experiencePerCardChars: (s.experience && s.experience.perCardChars) || 400,
        experienceDailyCards: (s.experience && s.experience.dailyReviewCards) || 3,
        maintenanceEnabled: !s.maintenance || s.maintenance.enabled !== false,
        maintenanceAt: (s.maintenance && s.maintenance.at) || '04:00',
        maintenanceInsight: !s.maintenance || s.maintenance.insight !== false,
        maintenanceExperience: !s.maintenance || s.maintenance.experience !== false,
        maintenanceDiscovery: !s.maintenance || s.maintenance.discovery !== false,
      })
      const applyData = (v) => {
        setData(v)
        setForm((prev) => prev || formFromSettings(v.settings))
        if (onboardingStageOfClient(v.settings) === 'welcome' && !onboard) setOnboard({ analysisRange: v.settings.analysisRange || '7d' })
      }

      const load = useCallback(async () => {
        try {
          setErr('')
          const v = await rpc('overview')
          applyData(v)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) } finally { setLoading(false) }
      }, [])

      useEffect(() => { void load() }, [load])
      const stageNow = data ? onboardingStageOfClient(data.settings) : 'welcome'
      const jobStatus = data && data.ledger && data.ledger.job ? data.ledger.job.status : ''
      const backupRunning = !!(data && data.backup && data.backup.running)
      const maintenanceRunning = !!(data && data.maintenance && data.maintenance.status && data.maintenance.status.status === 'running')
      useEffect(() => {
        // 面板开着就自动刷新：后台任务/学习/备份/维护运行中加快（2–3 秒），平时每 10 秒；页面隐藏时不轮询。
        const busy = jobStatus === 'running' || stageNow === 'learning' || backupRunning || maintenanceRunning
        const ms = busy ? (backupRunning ? 2000 : 3000) : 10000
        const t = setInterval(() => {
          try { if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return } catch { /* non-browser test */ }
          void load()
        }, ms)
        try { if (t && typeof t.unref === 'function') t.unref() } catch { /* browser timer */ }
        return () => clearInterval(t)
      }, [jobStatus, stageNow, backupRunning, maintenanceRunning, load])
      const loadAudit = async () => { setNotice(''); try { const a = await rpc('audit.list', { limit: 80 }); setAudit(a.items) } catch (e) { setAudit(null); setNotice(String(e && e.message ? e.message : e)) } }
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
          setNotice(`了解范围已改为「${v}」，${r.summary || ''}`)
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const archiveTask = async (tk) => {
        setBusy(true); setNotice('')
        try { await rpc('tasks.archive', { id: tk.id }); await load(); setNotice(`已归档：${tk.title}`) }
        catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const archiveAllDone = async (list) => {
        if (!list || !list.length) return
        let ok = true
        try { ok = window.confirm(T(`归档全部 ${list.length} 条已完成任务？归档后从任务页隐藏，数据仍保留。`, `Archive all ${list.length} completed tasks? They will be hidden from the board; data is kept.`)) } catch { ok = true }
        if (!ok) return
        setBusy(true); setNotice('')
        try {
          for (const tk of list) await rpc('tasks.archive', { id: tk.id })
          await load(); setNotice(`已归档 ${list.length} 条已完成任务`)
        } catch (e) { await load(); setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const saveTriggerMinutes = async (t, raw) => {
        const minutes = Math.round(Number(raw))
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200) { setNotice(T('间隔需为 1–43200 分钟', 'Minutes must be 1–43200')); return }
        setBusy(true); setNotice('')
        try { await rpc('triggers.save', { trigger: { ...t, schedule: { ...(t.schedule || {}), minutes } } }); await load(); setNotice(`已把 ${t.id} 间隔改为每 ${minutes} 分钟`) }
        catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const respondSuggestion = async (id, decision) => {
        setBusy(true); setNotice('')
        try { const r = await rpc('suggestions.respond', { id, decision }); await load(); setNotice(r?.text || T('已处理建议', 'Suggestion handled')) }
        catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const resumeSuggestions = async () => {
        setBusy(true); setNotice('')
        try { await rpc('suggestions.resume'); await load(); setNotice(T('已恢复主动建议', 'Proactive suggestions resumed')) }
        catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const runBackupNow = async () => {
        setBusy(true); setNotice('')
        try {
          const b = await rpc('backup.run')
          setData((prev) => prev ? { ...prev, backup: b } : prev)
          setNotice(T('已开始备份：可以在下面看进度，完成后会自动刷新。', 'Backup started; progress is shown below.'))
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const runExperienceReview = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await rpc('experience.review')
          if (r?.status) setData((prev) => prev ? { ...prev, experience: r.status } : prev)
          setNotice(r?.summary || T('经验复盘完成', 'Experience review finished'))
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const runMaintenanceNow = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await rpc('maintenance.run')
          if (r?.experience) setData((prev) => prev ? { ...prev, experience: r.experience } : prev)
          if (r?.maintenance) setData((prev) => prev ? { ...prev, maintenance: r.maintenance } : prev)
          setNotice(r?.summary || '每晚维护完成')
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const restoreBackup = async (snapshotId, categories, snapshot) => {
        if (!snapshotId || !categories.length) { setNotice(T('请选择备份时间点和至少一个类别', 'Pick a backup point and at least one category')); return }
        let ok = true
        try { ok = window.confirm(`确认把所选类别还原到 ${fmtTime(snapshot && snapshot.createdAt)} 的备份？\n\n会先自动备份当前数据，再结束 DSH、写回备份并重启。当前会话会中断；写回失败会自动回滚。`) } catch { ok = true }
        if (!ok) return
        setBusy(true); setNotice(T('已安排还原：正在启动独立还原助手……', 'Restore scheduled; starting the independent helper…'))
        try {
          await rpc('backup.restore', { snapshotId, categories })
          setNotice(T('正在还原并重启 DSH，请稍等片刻；完成后回来自动看到结果。', 'Restoring and restarting DSH; this window will reconnect shortly.'))
        } catch (e) { setBusy(false); setNotice(String(e && e.message ? e.message : e)) }
      }

      const save = async () => {
        if (!form) return
        setBusy(true); setNotice('')
        try {
          const patch = {
            enabled: !!form.enabled,
            llm: { enabled: !!form.llmEnabled, dailyBudget: Number(form.llmBudget) || 0 },
            channels: { sessionId: form.sessionId || '', newSessionCwd: form.newSessionCwd || '', windowsToast: form.windowsToast !== false },
            sync: { enabled: !!form.syncEnabled, url: form.syncUrl || '', user: form.syncUser || '', intervalMinutes: Number(form.syncInterval) || 5 },
            tasks: { stallDays: Math.min(30, Math.max(1, Number(form.tasksStallDays) || 3)), defaultAdvancePolicy: ['manual', 'observe', 'auto'].includes(form.advancePolicyDefault) ? form.advancePolicyDefault : 'manual' },
            discovery: { enabled: !!form.discoveryEnabled, mode: form.discoveryMode || 'ask' },
            backup: { enabled: !!form.backupEnabled, dir: form.backupDir || '', dailyAt: form.backupDailyAt || '03:00' },
            maintenance: {
              enabled: !!form.maintenanceEnabled,
              at: /^(\d{2}):(\d{2})$/.test(String(form.maintenanceAt || '')) ? String(form.maintenanceAt) : '04:00',
              insight: !!form.maintenanceInsight,
              experience: !!form.maintenanceExperience,
              discovery: !!form.maintenanceDiscovery,
            },
            experience: {
              enabled: !!form.experienceEnabled,
              read: !!form.experienceRead,
              autoWrite: !!form.experienceAutoWrite,
              writeTarget: form.experienceWriteTarget || 'local',
              maxCards: Math.min(10, Math.max(1, Number(form.experienceMaxCards) || 5)),
              maxInjectionChars: Math.min(8000, Math.max(500, Number(form.experienceMaxChars) || 2000)),
              perCardChars: Math.min(1000, Math.max(120, Number(form.experiencePerCardChars) || 400)),
              dailyReviewCards: Math.min(10, Math.max(1, Number(form.experienceDailyCards) || 3)),
            },
          }
          if (form.syncToken) patch.sync.token = form.syncToken
          const v = await rpc('settings.save', { patch })
          setData((prev) => prev ? { ...prev, settings: v.settings, backup: v.backup || prev.backup, experience: v.experience || prev.experience, maintenance: v.maintenance || prev.maintenance } : prev)
          setForm(formFromSettings(v.settings))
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
          await rpc('onboarding.complete', { analysisRange: onboard.analysisRange || '7d' })
          setNotice('')
          setForm(null)
          await load()
        } catch (e) { setNotice(String(e && e.message ? e.message : e)) }
      }

      const set = (k, v) => setForm((prev) => prev ? { ...prev, [k]: v } : prev)
      const input = (value, onChange, extra) => h('input', { style: S.input, value: value ?? '', onChange: (e) => onChange(e.target.value), ...(extra || {}) })
      const field = (label, node, extra) => h('div', { style: { ...S.field, ...(extra || {}) } }, h('label', { style: S.label }, label), node)
      const panelCss = () => h('style', { key: 'dzg-panel-css' }, PANEL_CSS)

      if (loading) return h('div', { className: 'dzg-panel', style: S.wrap }, panelCss(), T('正在加载大总管…', 'Loading…'))
      if (err) return h('div', { className: 'dzg-panel', style: S.wrap }, panelCss(), h('div', { style: S.err }, T('加载失败：', 'Load failed: ') + err), h('button', { style: S.btnGhost, onClick: () => { setLoading(true); void load() } }, T('重试', 'Retry')))

      // ── onboarding（v4）──
      if (onboard && data && stageNow === 'welcome') {
        return h('div', { className: 'dzg-panel', style: S.wrap }, panelCss(),
          h('div', { style: S.title }, '👋 ' + T('欢迎使用大总管', 'Welcome to Dazongguan')),
          h('div', { style: S.sub }, T('大总管是你的个人助理。第一次见面，它必须先「了解你」：读你最近的会话，弄清你在忙什么、常用哪些助手、有什么工作习惯。了解完成前它不会开始其他工作；完成时会先给你一份了解报告，然后一起工作。', 'Your personal assistant must first get to know you: what you are working on, which assistants you use, and how you like to work. No other work starts until that report is ready.')),
          h('div', { style: S.card },
            h('div', { style: S.h2 }, T('1. 先看多久的会话？', 'How far back should it look?')),
            h('div', { style: S.row }, RANGES.map(([v, zh, en]) => h('button', { key: v, style: onboard.analysisRange === v ? { ...S.btn, padding: '0 10px' } : { ...S.btnGhost, padding: '0 10px' }, onClick: () => setOnboard({ ...onboard, analysisRange: v }) }, T(zh, en)))),
            h('div', { style: { ...S.hint, marginTop: 6 } }, T('选好就开始「了解你」。期间大总管只会回你「请稍等，我还在了解你」和当前进度；完成后自动给你报告并开始工作。之后可在「了解你」页随时重新了解。', 'When you start, 大总管 will only wait and show progress until the report is ready. You can run it again from the 了解你 tab later.'))),
          h('div', { style: S.row },
            h('button', { style: S.btn, onClick: () => { void finishOnboarding() } }, T('开始了解我', 'Start getting to know me')),
            h('span', { style: S.hint }, T('数据都在本机（~/.dsh/dazongguan）。', 'All data stays local (~/.dsh/dazongguan).'))),
          notice ? h('div', { style: { ...S.err, marginTop: 6 } }, notice) : null)
      }

      if (data && stageNow === 'learning') {
        const lp = learningClientProgress(data.ledger && data.ledger.job, data.state)
        const bar = h('div', { style: { height: 8, borderRadius: 999, background: 'var(--dsw-alias-border-l2)', overflow: 'hidden', marginTop: 8 } }, h('div', { style: { height: '100%', width: `${lp.pct}%`, background: ACCENT, transition: 'width 300ms' } }))
        const progressLine = `${lp.total ? T(`已看 ${lp.done}/${lp.total} 个会话 · `, `Reviewed ${lp.done}/${lp.total} sessions · `) : ''}${lp.label}`
        return h('div', { className: 'dzg-panel', style: S.wrap }, panelCss(),
          h('div', { style: S.title }, '👋 ' + T('我正在了解你', 'Getting to know you')),
          h('div', { style: S.sub }, T('请稍等，我还在了解你。等我看完你最近的会话，会先给你一份了解报告，然后我们再一起工作。', 'Please wait while I get to know you. Once your recent sessions are reviewed, I will give you a report and then we can start working together.')),
          h('div', { style: S.card },
            h('div', { style: S.row }, h('span', { style: { ...S.h2, margin: 0 } }, `${lp.pct}%`), h('span', { style: S.hint }, progressLine)),
            bar
          ),
          h('div', { style: S.hint }, T('这期间给我发消息，我只会回你当前进度；了解完成后会自动进入工作页面，不用你操作。', 'Messages during this stage only get a progress reply. The workspace opens automatically once the report is ready.')),
          notice ? h('div', { style: { ...S.err, marginTop: 6 } }, notice) : null
        )
      }

      const s = data.settings; const st = data.state || {}; const tasks = (data.tasks || []).filter((t) => !t.archived); const doss = data.dossiers || {}
      const job = data.ledger && data.ledger.job
      const jobPhase = job ? ({ summarize: T('逐会话摘要', 'Summarizing'), merge: T('归并工作项 + 提炼习惯', 'Merging'), habits: T('提炼习惯', 'Habits') }[job.phase] || job.phase) : ''
      const jobPct = job && job.total ? Math.min(100, Math.round((Number(job.done) || 0) / job.total * 100)) : 0
      const tabBtn = (id, label) => h('button', { key: id, type: 'button', className: tab === id ? 'dzg-tab dzg-tab-on' : 'dzg-tab', 'aria-selected': tab === id, style: tab === id ? { ...S.tab, ...S.tabOn } : S.tab, onClick: () => setTab(id) }, label)

      // ── 任务看板 + 任务档案 ──────────────────────────────────────────────────
      const dossierView = (t) => {
        const d = doss[t.id]
        if (!d) return h('div', { style: { ...S.hint, marginTop: 2 } }, T('📄 未建档 — 等大总管深入调研后写入', '📄 No dossier yet'))
        return h('details', { style: { marginTop: 2 } },
          h('summary', { style: { ...S.hint, cursor: 'pointer' } }, `📄 任务档案 · 更新 ${fmtTime(d.updatedAt)}`),
          h('div', { style: { ...S.meta, marginTop: 2, whiteSpace: 'pre-wrap', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' } },
            `【初衷】${d.origin}\n【需求】${d.requirements}\n【设计】${d.design}\n【变动】${d.changes}\n【时间节点】起 ${d.startedAt || '—'} · 已用 ${elapsedOf({ startedAt: d.startedAt, status: t.status, updatedAt: t.updatedAt }) || '—'} · 截止 ${d.due || '—'} · 下一节点 ${d.nextAt || '—'} ${d.nextNode || ''}\n【完成标准】${(d.criteria || []).map((c) => `[${c.check}] ${c.text}`).join('；') || '—'}\n【出处】${(d.sources || []).join('；') || '—'}`))
      }

      const notesView = (t) => {
        const notes = String(t.notes || '').trim()
        if (!notes) return null
            const shown = notes.length > 320 ? notes.slice(0, 160) + ' … ' + notes.slice(-160) : notes
        return h('div', { title: notes, style: { ...S.meta, marginTop: 6, padding: '6px 9px', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2)', borderLeft: '2px solid var(--dsw-alias-border-l2)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--dsw-alias-label-secondary)' } }, `📝 备注：${shown}`)
      }

      // ── 项目进度表（任务）───────────────────────────────────────────────
      const TASK_ORDER = TASK_SECTIONS.map((x) => x.key)
      const TASK_DEFAULT_OPEN = { doing: true, waiting: true, paused: true, review: true, todo: false, done: false }
      const tasksBy = {}
      for (const k of TASK_ORDER) tasksBy[k] = []
      for (const tk of tasks) { const stt = TASK_ORDER.includes(tk.status) ? tk.status : 'todo'; tasksBy[stt].push(tk) }
      for (const k of TASK_ORDER) tasksBy[k].sort((x, y) => (Number(y.updatedAt) || 0) - (Number(x.updatedAt) || 0))
      const taskOpen = (k) => (Object.prototype.hasOwnProperty.call(taskFold, k) ? !!taskFold[k] : !!TASK_DEFAULT_OPEN[k])
      const setAllTasks = (open) => { const m = {}; for (const k of TASK_ORDER) m[k] = open; setTaskFold(m) }
      const hasTaskConflict = (tk) => {
        const sync = tk && tk.syncConflict
        if (!sync || typeof sync !== 'object' || Array.isArray(sync)) return false
        return !!sync.ambiguous || (Array.isArray(sync.fields) && sync.fields.length > 0) || !!sync.observedNextStep
      }
      const taskPreview = (stt, list, max = 3) => {
        if (!list.length) return '无'
        const part = list.slice(0, max).map((tk) => {
          const title = String(tk.title || '').slice(0, 20)
          const flag = (hasTaskConflict(tk) ? (tk.syncConflict.ambiguous ? '⚠ ' : '🔒 ') : '') + (tk.pendingOwnerSig ? '⏳ ' : '')
          if (stt === 'paused') return flag + title + (tk.resumeWhen ? '（' + String(tk.resumeWhen).slice(0, 22) + '）' : '')
          if (stt === 'done') return flag + title
          return flag + title + (tk.nextStep ? ' — ' + String(tk.nextStep).slice(0, 24) : '')
        })
        return part.join(' · ') + (list.length > max ? ` 等 ${list.length} 项` : '')
      }
      const tdStyle = { padding: '11px 10px', borderTop: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', verticalAlign: 'top', fontSize: 12.5, lineHeight: 1.65 }
      const thStyle = { padding: '8px 10px', textAlign: 'left', fontWeight: 600, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap', letterSpacing: '.02em' }
      const agoText = (ms) => {
        const n = finiteMs(ms)
        if (!n) return ''
        const diff = Date.now() - n
        if (diff < -60000) return T('时间异常', 'time anomaly')
        if (diff < 60000) return T('刚刚', 'just now')
        const mins = Math.floor(diff / 60000)
        if (mins < 60) return T(`${mins} 分钟前`, `${mins}m ago`)
        const hrs = Math.floor(mins / 60)
        if (hrs < 24) return T(`${hrs} 小时前`, `${hrs}h ago`)
        return T(`${Math.floor(hrs / 24)} 天前`, `${Math.floor(hrs / 24)}d ago`)
      }
      const lastActivityOf = (tk) => Math.max(finiteMs(tk.latestActivityAt), finiteMs(tk.liveAt), finiteMs(tk.observedAt), finiteMs(tk.latestUserAt), finiteMs(tk.latestAssistantAt), finiteMs(tk.progressAt))
      const clipUi = (s, n) => { const t = String(s || ''); return t.length > n ? t.slice(0, n) + '…' : t }
      const liveStateLabel = (tk) => {
        const live = { running: T('进行中', 'running'), waiting: T('等待中（等你授权或回复）', 'waiting for you'), ended: T('已结束', 'ended'), failed: T('失败', 'failed') }[tk.liveTurnState]
        if (live) return live
        return { continue: T('推进中', 'in progress'), waiting: T('等待中', 'waiting'), done: T('已完成', 'done') }[tk.observedState] || ''
      }
      const taskFlags = (tk) => {
        const out = []
        const sync = hasTaskConflict(tk) ? tk.syncConflict : null
        if (sync) {
          if (sync.ambiguous) {
            const sk = sync.sessionKey ? ` · ${String(sync.sessionKey).replace(/^[^:]+:/, '').slice(0, 28)}` : ''
            out.push(h('div', { key: 'amb', style: { ...S.meta, color: '#B45309', fontWeight: 600, marginBottom: 3 } }, `⚠ ${T('看板待核实：同一会话关联多个未完成任务，只更新实况、不自动改卡', 'Needs review: several unfinished tasks share this session; evidence only, no auto board update')}${sk}`))
          } else {
            const fields = Array.isArray(sync.fields) ? sync.fields.join(' / ') : ''
            out.push(h('div', { key: 'pin', style: { ...S.meta, color: '#B45309', fontWeight: 600, marginBottom: 3 } }, `🔒 ${T('锁定冲突待确认', 'Pinned-field conflict')}：${fields || T('已锁定字段', 'pinned fields')}${sync.observedNextStep ? ` · ${T('实况建议下一步', 'observed next step')}：${String(sync.observedNextStep).slice(0, 120)}` : ''}`))
          }
        }
        if (tk.pendingOwnerSig) out.push(h('div', { key: 'pending', title: String(tk.pendingOwnerText || ''), style: { ...S.meta, color: '#6b4fa0', marginBottom: 3 } }, `⏳ ${T('待重放老板消息', 'Pending owner message')}${tk.pendingOwnerText ? `：${clipUi(tk.pendingOwnerText, 140)}` : ''}${tk.pendingOwnerAt ? ` · ${fmtTime(tk.pendingOwnerAt)}` : ''}`))
        if (tk.archivedSessionPendingConfirm) out.push(h('div', { key: 'archived-pending', style: { ...S.meta, color: '#B45309', fontWeight: 600, marginBottom: 3 } }, `📦 ${T('关联会话已归档，待确认是否完成（状态被锁定，未自动改动）', 'Linked sessions archived; pending confirmation (status pinned, not auto-changed)')}`))
        if (Array.isArray(tk.pinnedFields) && tk.pinnedFields.length) out.push(h('div', { key: 'locks', style: S.meta }, `🔒 ${T('已锁定字段', 'Pinned fields')}：${tk.pinnedFields.join(' / ')}`))
        return out.length ? h('div', { style: { marginBottom: 3, wordBreak: 'break-word', overflowWrap: 'anywhere' } }, out) : null
      }
      const evidenceView = (tk) => {
        const observedResult = String(tk.observedResult || '').trim() || String(tk.progressNote || '').trim()
        const observedNextStep = String(tk.observedNextStep || '').trim()
        const latestUserText = String(tk.latestUserText || '').trim()
        const latestAssistantText = String(tk.latestAssistantText || '').trim()
        const updatedAt = lastActivityOf(tk)
        const state = tk.status === 'done' ? '' : liveStateLabel(tk)
        const showNext = observedNextStep && observedNextStep !== String(tk.nextStep || '').trim()
        if (!observedResult && !showNext && !latestUserText && !latestAssistantText && !updatedAt && !state) return null
        const blocks = []
        blocks.push(h('div', { key: 'head', style: { ...S.meta, fontWeight: 600 } }, `📡 ${T('实况', 'Live')}${updatedAt ? ` · ${T('更新', 'updated')} ${fmtTime(updatedAt)}（${agoText(updatedAt)}）` : ''}${state ? ` · ${state}` : ''}`))
        if (observedResult) blocks.push(h('div', { key: 'obs', title: observedResult, style: S.meta }, `${T('最新实况', 'Latest evidence')}：${clipUi(observedResult, 240)}`))
        if (showNext) blocks.push(h('div', { key: 'obsNext', title: observedNextStep, style: S.meta }, `${T('实况建议下一步', 'Observed next step')}：${clipUi(observedNextStep, 180)}`))
        if (latestUserText) blocks.push(h('div', { key: 'user', title: latestUserText, style: S.meta }, `👤 ${T('老板最新说', 'Owner latest')}${tk.latestUserAt ? `（${fmtTime(tk.latestUserAt)}）` : ''}：${clipUi(latestUserText, 180)}`))
        if (latestAssistantText) blocks.push(h('div', { key: 'assistant', title: latestAssistantText, style: S.meta }, `🤖 ${T('助手最新', 'Assistant latest')}${tk.latestAssistantAt ? `（${fmtTime(tk.latestAssistantAt)}）` : ''}：${clipUi(latestAssistantText, 220)}`))
        return h('div', { style: { marginTop: 5, padding: '5px 8px', borderRadius: 7, background: 'var(--dsw-alias-bg-layer-2)', borderLeft: '2px solid var(--dsw-alias-border-l2)', wordBreak: 'break-word', overflowWrap: 'anywhere' } }, blocks)
      }
      const goCell = (tk) => {
        const review = tk.reviewNeeded ? h('div', { style: { ...S.meta, color: '#B45309', fontWeight: 600, marginBottom: 3 } }, `⚠ ${T('待老板核对', 'Needs review')}：${String(tk.reviewNote || '').slice(0, 180) || T('昨晚盘点发现疑点', 'Nightly inventory doubt')}`) : null
        let main = null
        if (tk.status === 'paused') main = h('div', null, h('div', { style: { color: '#8a6d00', fontWeight: 600 } }, `⏸ ${tk.resumeWhen || '恢复条件待大总管补'}`), tk.nextStep ? h('div', { style: S.meta }, `下一步建议：${tk.nextStep}`) : null)
        else if (tk.error) main = h('div', { style: { ...S.err, whiteSpace: 'pre-wrap' } }, `失败：${tk.error}`)
        else if (tk.status === 'done') main = h('div', null, tk.resultSummary ? h('div', { style: { whiteSpace: 'pre-wrap' } }, String(tk.resultSummary).slice(0, 400)) : h('div', { style: S.hint }, '无结果摘要'), tk.nextStep ? h('div', { style: S.meta }, tk.nextStep) : null)
        else main = h('div', null, h('div', { style: { whiteSpace: 'pre-wrap' } }, tk.nextStep || '—'), tk.resultSummary ? h('div', { style: S.meta }, `最近结果：${String(tk.resultSummary).slice(0, 160)}`) : null)
        return h('div', null, taskFlags(tk), review, main, evidenceView(tk))
      }
      const timeCell = (tk) => {
        const last = lastActivityOf(tk)
        return h('div', null,
        h('div', null, elapsedOf(tk) ? `⏱ ${tk.status === 'done' ? '共 ' : '已 '}${elapsedOf(tk)}` : '⏱ —'),
        last ? h('div', { style: S.meta, title: new Date(last).toLocaleString() }, `${T('活动', 'Active')} ${fmtTime(last)} · ${agoText(last)}`) : null,
        tk.startedAt ? h('div', { style: S.meta }, `起 ${String(tk.startedAt).slice(0, 16)}`) : null,
        tk.nextAt ? h('div', { style: S.meta }, `节点 ${String(tk.nextAt).slice(0, 24)}`) : null,
        tk.nextNode && tk.status !== 'done' ? h('div', { style: S.meta }, String(tk.nextNode).slice(0, 40)) : null,
        tk.due ? h('div', { style: S.meta }, `截止 ${String(tk.due).slice(0, 24)}`) : null)
      }
      const taskTable = (list) => {
        const cols = [['任务', 'Task'], ['负责', 'Owner'], ['进度 / 说明', 'Progress'], ['时间节点', 'Timeline']]
        return h('div', { style: { overflowX: 'auto', borderRadius: 11, border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', background: 'var(--dsw-alias-bg-layer-1, transparent)' } },
          h('table', { style: { width: '100%', borderCollapse: 'collapse', minWidth: 680 } },
            h('thead', { style: { background: 'var(--dsw-alias-bg-layer-2)' } }, h('tr', null, cols.map((c) => h('th', { key: c[0], style: thStyle }, T(c[0], c[1]))))),
            h('tbody', null, list.map((tk) => {
              return h('tr', { key: tk.id, className: 'dzg-task-row' },
                h('td', { style: { ...tdStyle, minWidth: 200 } },
                  h('div', { style: S.row },
                    h('span', { style: { fontWeight: 650, fontSize: 13, lineHeight: 1.55 } }, tk.title),
        tk.source === 'insight' ? h('span', { style: S.badge }, T('了解你', 'insight')) : null,
                    tk.source === 'dispatch' ? h('span', { style: S.badge }, T('派活', 'dispatch')) : null,
                    tk.source === 'watch-check' ? h('span', { style: S.badge }, T('关注查看', 'watch')) : null,
                    tk.source === 'proactive' ? h('span', { style: S.badge }, T('主动建议', 'proactive')) : null,
                    h('select', { title: T('推进策略：自动推进=大总管可在需要时主动推；等用户手动=只更新实况、不自动改状态/下一步；只观察=只采集不提醒；默认跟随设置；dispatch 来源任务仅在未显式指定时默认自动推进', 'Advance policy: auto = butler may push when needed; wait for user = evidence only, no automatic status/nextStep changes; observe only = no reminders or pushes; default follows settings; dispatch-sourced tasks default to auto only when not explicitly set'), value: tk.advancePolicy || '', onChange: (e) => { const v = e.target.value; void (async () => { try { await rpc('tasks.policy', { id: tk.id, advancePolicy: v }); await load(); setNotice(v ? T(`已设置推进策略：${{ auto: '自动推进', manual: '等用户手动', observe: '只观察' }[v]}`, `Advance policy set: ${v}`) : T('已恢复跟随默认推进策略', 'Restored follow-default advance policy')) } catch (err) { setNotice(String(err && err.message ? err.message : err)) } })() }, style: { ...S.input, height: 24, width: 'auto', padding: '0 4px', fontSize: 11, marginLeft: 4 } },
                      h('option', { value: '' }, T(`默认（${{ auto: '自动推进', manual: '等用户手动', observe: '只观察' }[tk.effectiveAdvancePolicy] || '等用户手动'}）`, `Default (${{ auto: 'auto', manual: 'wait for user', observe: 'observe' }[tk.effectiveAdvancePolicy] || 'wait for user'})`)),
                      h('option', { value: 'auto' }, T('自动推进', 'Auto')),
                      h('option', { value: 'manual' }, T('等用户手动', 'Wait for user')),
                      h('option', { value: 'observe' }, T('只观察', 'Observe'))),
                    tk.status === 'done' && !tk.archived ? h('button', { type: 'button', title: T('归档后从任务页隐藏，数据保留', 'Hide from the board; data is kept'), style: { ...S.btnGhost, height: 22, fontSize: 11, padding: '0 7px', marginLeft: 'auto' }, disabled: busy, onClick: () => { void archiveTask(tk) } }, T('归档', 'Archive')) : null),
                  tk.meshTaskId ? h('div', { style: S.meta }, tk.meshTaskId + (tk.continued ? ' · 续接原会话' : '')) : null,
                  notesView(tk),
                  dossierView(tk)),
                h('td', { style: { ...tdStyle, whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, tk.agent || '—'),
                h('td', { style: { ...tdStyle, minWidth: 220 } }, goCell(tk)),
                h('td', { style: { ...tdStyle, minWidth: 132 } }, timeCell(tk)))
            }))))
      }
      const tasksTab = h('div', null,
        h('div', { style: { ...S.card, padding: '15px 16px' } },
          h('div', { style: S.row },
            h('div', null,
              h('div', { style: { fontSize: 15.5, fontWeight: 700, letterSpacing: '.1px' } }, T('项目进度表', 'Project progress board')),
              h('div', { style: { ...S.hint, marginTop: 3 } }, T('按阶段分类，可展开收起；状态与下一步由大总管/老板维护；默认等用户手动推进，只有有效 auto 任务自动推进；展开可看实况、锁定与待核实信息（点任务可看档案）。', 'Grouped by stage; status and nextStep are maintained by the butler/owner; default is wait-for-user, only effective-auto tasks auto-advance; expand to see live evidence, locks and review notices.'))),
            h('div', { style: { ...S.row, marginLeft: 'auto' } },
              tasksBy.done.length ? h('button', { type: 'button', style: { ...S.btnGhost, height: 30, fontSize: 12, padding: '0 10px' }, disabled: busy, onClick: () => { void archiveAllDone(tasksBy.done) } }, `${T('归档全部已完成', 'Archive all done')}（${tasksBy.done.length}）`) : null,
              h('button', { type: 'button', style: { ...S.btnGhost, height: 30, fontSize: 12, padding: '0 10px' }, onClick: () => setAllTasks(true) }, T('全部展开', 'Expand all')),
              h('button', { type: 'button', style: { ...S.btnGhost, height: 30, fontSize: 12, padding: '0 10px' }, onClick: () => setAllTasks(false) }, T('全部收起', 'Collapse all')))),
          h('div', { style: { ...S.row, marginTop: 12, gap: 8 } },
            TASK_SECTIONS.map((sec) => h('span', { key: sec.key, style: { ...S.badge, borderColor: sec.color + '33', background: sec.color + '10', color: sec.color, fontWeight: 600 } }, `${sec.icon} ${T(sec.zh, sec.en)} ${tasksBy[sec.key].length}`)),
            h('span', { style: { ...S.hint, marginLeft: 'auto' } }, `${T('共', 'total')} ${tasks.length} ${T('项', 'tasks')}`))),
        TASK_SECTIONS.map((sec) => {
          const list = tasksBy[sec.key]
          const open = taskOpen(sec.key)
          const sum = taskPreview(sec.key, list)
          return h('div', { key: sec.key, style: { ...S.card, padding: 0, overflow: 'hidden' } },
            h('button', { type: 'button', 'aria-expanded': open, title: T(open ? '点击收起' : '点击展开', open ? 'Click to collapse' : 'Click to expand'), style: { width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', background: open ? `linear-gradient(90deg, ${sec.color}12, transparent 55%)` : 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', textAlign: 'left', font: 'inherit' }, onClick: () => setTaskFold((prev) => ({ ...prev, [sec.key]: !open })) },
              h('span', { style: { fontSize: 10, width: 12, color: 'var(--dsw-alias-label-tertiary)', flex: 'none', textAlign: 'center' } }, open ? '▾' : '▸'),
              h('span', { style: { fontSize: 13, flex: 'none' } }, sec.icon),
              h('span', { style: { width: 3, height: 14, borderRadius: 999, background: sec.color, flex: 'none' } }),
              h('span', { style: { fontWeight: 650, fontSize: 13.5, whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' } }, T(sec.zh, sec.en)),
              h('span', { style: { ...S.badge, fontWeight: 700, color: sec.color, borderColor: sec.color + '33', background: sec.color + '12', padding: '1px 7px', flex: 'none' } }, String(list.length)),
              h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 } }, sum)),
            open ? (list.length ? h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', padding: '0 12px 12px' } }, taskTable(list)) : h('div', { style: { ...S.hint, padding: '8px 16px 12px', borderTop: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))' } }, T('暂无任务', 'No tasks'))) : null)
        }),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      // ── 了解你 ──────────────────────────────────────────────────────────
      const lg = data.ledger || { items: [] }
      const lgItems = lg.items || []
      // 洞察台账也以任务看板状态为准（任务状态权威）；没有关联任务的旧项才退回 item.status
      const insightTaskBy = new Map(tasks.filter((x) => x.insightId).map((x) => [x.insightId, x]))
      const boardState = (x) => { const tk = insightTaskBy.get(x.id); if (tk) return tk.status; return x.status === 'done' ? 'done' : x.status === 'waiting' ? 'waiting' : 'doing' }
      const lgStat = {
        doing: lgItems.filter((x) => ['doing', 'todo'].includes(boardState(x))),
        waiting: lgItems.filter((x) => ['waiting', 'review'].includes(boardState(x))),
        paused: lgItems.filter((x) => boardState(x) === 'paused'),
        done: lgItems.filter((x) => boardState(x) === 'done'),
      }
      const LG_LABEL = { doing: T('在跑 / 待办', 'Doing / To do'), waiting: T('等你决定 / 待验收', 'Needs you / Review'), paused: T('已暂停（等条件/等硬件/等结果）', 'Paused'), done: T('已完成（可归档）', 'Done') }
      const AGENT_NAME = { dsh: 'DSH', opencode: 'opencode', hermes: 'Hermes', 'workbuddy-desktop': 'WorkBuddy 桌面', workbuddy: 'WorkBuddy CLI', antigravity: 'Antigravity CLI', 'antigravity-desktop': 'Antigravity 桌面' }
      const habits = (data.habits && data.habits.habits || []).filter((x) => x.status !== 'retired')
      const insightTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.row }, h('span', { style: { ...S.h2, margin: 0 } }, T('了解你', 'Getting to know you')),
            h('span', { style: { ...S.hint, marginLeft: 'auto' } }, lg.generatedAt ? `${T('更新', 'Updated')} ${fmtTime(lg.generatedAt)} · ${lg.days || 7} 天 · ${lg.sessionCount || 0} 个会话` : T('还没有分析结果', 'No insight yet')),
            h('button', { style: S.btn, disabled: busy, onClick: () => { void run('E5') } }, busy ? T('开始中…', 'Starting…') : T('重新了解你', 'Get to know you again'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('扫 DSH / opencode / Hermes 及经 agent-mesh 接入的其他助手会话 → 工作项 + 用户习惯 + Agent 一览。发现新任务或有变动时，会交给大总管深入调研并写任务档案（任务页可看）。', 'Scans DSH / opencode / Hermes and other agent-mesh assistants’ sessions for work items, user habits and the agent roster; new/changed tasks are handed to 大总管 for dossiers.')),
          h('div', { style: { ...S.row, marginTop: 6 } },
            h('span', { style: S.hint }, T('看多久的会话', 'Range')),
            h('select', { style: { ...S.input, width: 140 }, value: (data.settings && data.settings.analysisRange) || '7d', onChange: (e) => { void setInsightRange(e.target.value) } },
              RANGES.map(([v, zh, en]) => h('option', { key: v, value: v }, T(zh, en)))),
            h('span', { style: S.hint }, T('改完会自动按新范围重跑（后台逐批摘要，带进度条）', 'Changing it re-runs the insight in the background'))),
          job && job.status === 'running' ? h('div', { style: { marginTop: 8 } },
            h('div', { style: S.hint }, `${jobPhase} · ${job.done || 0}/${job.total || 0}（${jobPct}%）`),
            h('div', { style: { height: 8, borderRadius: 4, background: 'var(--dsw-alias-border-l2)', marginTop: 4, overflow: 'hidden' } },
              h('div', { style: { height: 8, width: `${jobPct}%`, background: '#339CFF', transition: 'width .3s' } }))) : null,
          job && job.status === 'error' ? h('div', { style: { ...S.err, marginTop: 4 } }, `了解你时出错：${job.error || ''}`) : null),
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
          h('div', { style: S.row },
            h('span', { style: { ...S.h2, margin: 0 } }, T(`用户习惯（${habits.length} 条）`, `User habits (${habits.length})`)),
            h('span', { style: { ...S.hint, marginLeft: 'auto' } }, T('按编号排列 · 了解你从你的会话里提炼，长期有效', 'Numbered list — learned long-term habits'))),
          h('div', { style: { ...S.hint, margin: '2px 0 6px' } }, T('每条写清「是什么习惯」：先看正文，再看类别、依据与置信度。', 'Each row states the habit first, then category, evidence and confidence.')),
          habits.map((x, idx) => {
            const kk = HABIT_KIND[x.kind] || [x.kind || '习惯', x.kind || 'Habit']
            return h('div', { key: x.id, style: { display: 'flex', gap: 10, padding: '8px 0', borderTop: idx === 0 ? 'none' : '1px solid var(--dsw-alias-border-l2)' } },
              h('div', { style: { flex: 'none', width: 24, height: 24, borderRadius: 999, background: '#EAF4FF', color: '#1B6FD0', fontWeight: 700, fontSize: 12.5, display: 'flex', alignItems: 'center', justifyContent: 'center', marginTop: 1 } }, String(idx + 1)),
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontSize: 13.5, fontWeight: 600, lineHeight: 1.55, wordBreak: 'break-word' } }, x.statement),
                h('div', { style: { ...S.meta, display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4, alignItems: 'center' } },
                  h('span', { style: { ...S.badge, padding: '0 6px', fontSize: 10.5 } }, `${kk[0]}`),
                  h('span', null, `${T('置信度', 'confidence')} ${x.confidence || '—'}`),
                  x.lastSeen ? h('span', null, `· ${T('最近确认', 'seen')} ${fmtTime(x.lastSeen)}`) : null),
                x.evidence ? h('div', { style: { ...S.meta, marginTop: 2, whiteSpace: 'pre-wrap' } }, `依据：${x.evidence}`) : null)
            )
          })) : h('div', { style: S.card }, h('div', { style: S.h2 }, T('用户习惯', 'User habits')), h('div', { style: S.hint }, T('还没有用户习惯（首次分析完成前先按没有习惯来）。', 'No habits yet.'))),
            h('div', { style: { ...S.h2, marginTop: 4 } }, T('了解结果（工作项）', 'Work items')),
        ['doing', 'waiting', 'paused', 'done'].map((stt) => {
          const list = lgStat[stt]
          return h('div', { key: stt, style: S.card },
            h('div', { style: S.h2 }, `${LG_LABEL[stt]}（${list.length}）`),
            list.length ? list.map((it) => h('div', { key: it.id, style: { padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
              h('div', { style: S.row },
                h('span', { style: { fontWeight: 600 } }, it.title),
                it.legacy || it.frozen ? h('span', { style: { ...S.badge, padding: '0 6px', fontSize: 10.5, opacity: 0.8 } }, it.legacy ? T('历史·只读', 'history · read-only') : T('已冻结', 'frozen')) : null,
                h('span', { style: { ...S.hint, marginLeft: 'auto' } }, `${(it.agents || []).map((a) => AGENT_NAME[a] || a).join('/')}${(it.roles || []).length ? ' · ' + it.roles.slice(0, 3).join('/') : ''} · ${(it.sessionKeys || []).length ? `${T('来源', 'from')} ${it.sessionKeys.length} ${T('个会话', 'sessions')}` : `${it.sessionCount} ${T('个会话', 'sessions')}`} · ${fmtTime(it.recentAt)}`)),
              boardState(it) === 'paused' ? h('div', { style: { ...S.meta, color: '#8a6d00' } }, `⏸ 恢复条件：${insightTaskBy.get(it.id)?.resumeWhen || '待大总管补'}`) : null,
              it.summary ? h('div', { style: S.itemSum }, it.summary) : null,
              it.suggestion ? h('div', { style: { ...S.meta, marginTop: 2 } }, `💡 ${it.suggestion}`) : null,
              (it.nextSteps || []).length ? h('div', { style: { ...S.meta, marginTop: 2 } }, `下一步：${it.nextSteps.join(' ／ ').slice(0, 200)}`) : null)) : h('div', { style: S.hint }, '—'))
        }),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      // ── 触发规则 ──────────────────────────────────────────────────────────
      const triggers = data.triggers || []
      const lastRun = st.triggerLastRun || {}
      // ── 外部关注（只配置/查看配置；到点查看会生成执行任务，不在这里混任务状态）────────
      const watches = (data.watches && data.watches.items) || []
      const startNewWatch = () => {
        setNotice('')
        setWatchEdit({ id: '', topic: '', sources: '', condition: '', frequency: 'daily', at: '09:00', weekday: 1, agent: '', enabled: true, origin: 'panel' })
      }
      const editWatch = (w) => setWatchEdit({ ...w })
      const setW = (k, v) => setWatchEdit((prev) => (prev ? { ...prev, [k]: v } : prev))
      const saveWatch = async () => {
        if (!watchEdit) return
        if (!String(watchEdit.topic || '').trim() || !String(watchEdit.sources || '').trim()) { setNotice(T('请填写「关注什么话题」和「去哪里看」', 'Topic and where-to-look are required')); return }
        setBusy(true); setNotice('')
        try { await rpc('watches.save', { watch: watchEdit }); await load(); setWatchEdit(null); setNotice(T('关注项已保存', 'Watch saved')) }
        catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) }
      }
      const toggleWatch = async (w) => {
        try { await rpc('watches.save', { watch: { id: w.id, enabled: !w.enabled } }); await load() }
        catch (e) { setNotice(String(e && e.message ? e.message : e)) }
      }
      const deleteWatch = (w) => {
        let ok = true
        try { ok = window.confirm(T(`删除关注「${w.topic}」？`, `Delete watch "${w.topic}"?`)) } catch { ok = true }
        if (!ok) return
        void (async () => {
          try { await rpc('watches.remove', { id: w.id }); await load(); setNotice(T('关注项已删除', 'Watch deleted')) }
          catch (e) { setNotice(String(e && e.message ? e.message : e)) }
        })()
      }
      const wf = watchEdit
      const watchesTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.row },
            h('div', null,
              h('div', { style: { fontSize: 15, fontWeight: 650 } }, T('外部关注', 'External watches')),
              h('div', { style: { ...S.hint, marginTop: 2 } }, T('这里只配置和查看关注项：关注什么话题 / 去哪里看 / 什么情况值得说 / 多久看一次。到点会生成一条「查看」执行任务；发现可能值得做的会先进入「值得做」评审，评审选中且您同意（或主动做模式自动采纳）后才转成正式任务或挂到已有任务。也可以直接在大总管会话里说，增删改都行。', 'Configure watched topics here. Due checks become execution tasks; actionable findings enter the worth-doing review first and only become or update tasks after acceptance.'))),
            h('button', { type: 'button', style: { ...S.btn, marginLeft: 'auto' }, disabled: busy, onClick: startNewWatch }, T('新增关注', 'Add watch'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('首次了解你完成后，会自动从你的会话里配好初始关注（最多 3 条，标明自动生成）；之后随时可改。', 'First insight seeds up to 3 watches automatically.'))),
        wf ? h('div', { style: S.card },
          h('div', { style: S.h2 }, wf.id ? T('编辑关注', 'Edit watch') : T('新增关注', 'New watch')),
          h('div', { style: S.grid },
            h('div', { style: { ...S.field, minWidth: 240 } }, h('label', { style: S.label }, T('关注什么话题', 'Topic')), input(wf.topic, (v) => setW('topic', v), { placeholder: '例：16GB DDR5 内存 / 1TB SSD 价格' })),
            h('div', { style: { ...S.field, minWidth: 240 } }, h('label', { style: S.label }, T('什么情况值得说', 'When to tell me')), input(wf.condition, (v) => setW('condition', v), { placeholder: '例：有新变化 / 低于 600 元' }))),
          h('label', { style: S.label }, T('去哪里看（可多条：网址、RSS、站点+搜索词、GitHub 仓库；邮箱以后另配只读读信工具）', 'Where to look')),
          h('textarea', { style: { ...S.input, width: '100%', height: 56, padding: '6px 9px', resize: 'vertical' }, value: wf.sources || '', onChange: (e) => setW('sources', e.target.value), placeholder: '例：京东 / 淘宝 / 闲鱼 搜索「DDR5 5600 16G」；或某个网址 / RSS' }),
          h('div', { style: { ...S.grid, marginTop: 6 } },
            h('div', { style: S.field }, h('label', { style: S.label }, T('多久看一次', 'Frequency')), h('select', { style: S.input, value: wf.frequency || 'daily', onChange: (e) => setW('frequency', e.target.value) }, h('option', { value: 'hourly' }, T('约每小时', 'Hourly')), h('option', { value: 'daily' }, T('每天', 'Daily')), h('option', { value: 'weekly' }, T('每周', 'Weekly')))),
            (wf.frequency === 'weekly') ? h('div', { style: S.field }, h('label', { style: S.label }, T('星期几', 'Weekday')), h('select', { style: S.input, value: wf.weekday || 1, onChange: (e) => setW('weekday', Number(e.target.value)) }, [1, 2, 3, 4, 5, 6, 7].map((d) => h('option', { key: d, value: d }, T(['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'][d], ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][d]))))) : null,
            (wf.frequency || 'daily') !== 'hourly' ? h('div', { style: S.field }, h('label', { style: S.label }, T('几点看（约，跟随心跳）', 'Time')), input(wf.at || '09:00', (v) => setW('at', v), { placeholder: '09:00' })) : null,
            h('div', { style: S.field }, h('label', { style: S.label }, T('建议谁去看（只提示大总管，不会自动派活）', 'Suggested checker (hint only; no auto-dispatch)')), input(wf.agent || '', (v) => setW('agent', v), { placeholder: '留空=大总管自己看；如 opencode / hermes / dsh' }))),
          h('div', { style: { ...S.row, marginTop: 8 } },
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => { void saveWatch() } }, T('保存关注', 'Save watch')),
            h('button', { type: 'button', style: S.btnGhost, onClick: () => { setWatchEdit(null); setNotice('') } }, T('取消', 'Cancel')))) : null,
        watches.length ? watches.map((w) => h('div', { key: w.id, style: S.card },
          h('div', { style: S.row },
            h('span', { style: { fontWeight: 650, fontSize: 13.5 } }, w.topic),
        h('span', { style: S.badge }, w.origin === 'insight' ? T('首次了解你自动生成', 'auto from insight') : T('关注项', 'watch')),
            h('span', { style: { ...S.badge, color: w.enabled === false ? 'var(--dsw-alias-label-tertiary)' : '#1a9c62' } }, w.enabled === false ? T('已暂停', 'Paused') : T('启用中', 'On')),
            h('span', { style: { ...S.hint, marginLeft: 'auto' } }, watchWhen(w))),
          h('div', { style: { ...S.meta, whiteSpace: 'pre-wrap', marginTop: 4 } }, `去哪里看：${w.sources || '自行搜索 / 浏览器'}`),
          h('div', { style: { ...S.meta, whiteSpace: 'pre-wrap' } }, `什么情况值得说：${w.condition || '有新变化才说'}`),
          w.evidence ? h('div', { style: { ...S.meta, whiteSpace: 'pre-wrap' } }, `依据：${w.evidence}`) : null,
          w.lastError ? h('div', { style: { ...S.meta, whiteSpace: 'pre-wrap', color: '#d9534f' } }, `上次查看失败：${w.lastError}`) : (w.lastResultAt ? h('div', { style: { ...S.meta, whiteSpace: 'pre-wrap' } }, `上次查看 ${fmtTime(w.lastResultAt)}：${w.lastResult || '—'}`) : h('div', { style: { ...S.meta } }, T('还没查看过', 'Not checked yet'))),
          (w.lastResultAt && !w.lastError) ? h('div', { style: { ...S.meta, color: '#8a6d00' } }, w.lastWorthTelling ? T('标记：值得说', 'worth telling') : (w.lastWorthDoing ? T('标记：可能值得做', 'worth doing') : T('无值得说的变化', 'no notable change'))) : null,
          h('div', { style: { ...S.row, marginTop: 6 } },
            h('button', { type: 'button', style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => { void toggleWatch(w) } }, w.enabled === false ? T('启用', 'Enable') : T('暂停', 'Pause')),
            h('button', { type: 'button', style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => editWatch(w) }, T('编辑', 'Edit')),
            h('button', { type: 'button', style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => deleteWatch(w) }, T('删除', 'Delete'))))) : h('div', { style: S.card }, h('div', { style: S.hint }, T('还没有关注项。可以直接在大总管会话里说「帮我盯着 XX」，或点上面的「新增关注」；首次了解你完成后也会自动从你的会话里配好最多 3 条。', 'No watches yet.'))),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      const triggerWhenNode = (t) => {
        const sc = t.schedule || {}
        if (sc.type !== 'interval') return h('span', { style: S.hint }, triggerWhen(t))
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
          h('span', { style: S.hint }, T('每', 'every')),
          h('input', { type: 'number', min: 1, max: 43200, step: 1, defaultValue: sc.minutes, title: T('改完按回车或移开光标即保存', 'Press Enter or blur to save'), 'aria-label': `${t.id} ${T('间隔（分钟）', 'interval (minutes)')}`, style: { ...S.input, height: 24, width: 66, padding: '0 4px', fontSize: 11.5 }, onKeyDown: (e) => { if (e.key === 'Enter') e.currentTarget.blur() }, onBlur: (e) => { if (Number(e.target.value) !== Number(sc.minutes)) void saveTriggerMinutes(t, e.target.value) } }),
          h('span', { style: S.hint }, T('分钟', 'min')))
      }
      const triggersTab = h('div', null,
        h('div', { style: S.card },
          h('div', { style: S.h2 }, T('触发规则', 'Triggers')),
          h('div', { style: { ...S.hint, marginBottom: 4 } }, T('内置 2 条：心跳巡检、任务与会话巡检（合并原 E6/E7/E9）；间隔数字改完按回车或移开光标即保存。每晚维护（了解你/经验复盘/主动建议）在「设置」里统一配置；任务调研、派活结果等消息仍会独立唤醒。', 'Two built-in schedules: heartbeat and task/session patrol (merged E6/E7/E9). Nightly maintenance is configured in Settings; task-research and dispatch-result messages still wake independently.')),
          triggers.length ? triggers.map((t) => h('div', { key: t.id, style: { padding: '5px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
            h('div', { style: S.row },
              h('span', { style: S.badge }, t.id),
              h('span', { style: { fontWeight: 600 } }, triggerDesc(t)),
              triggerWhenNode(t),
              h('span', { style: { ...S.hint, marginLeft: 'auto' } }, lastRun[t.id] ? `${T('上次 ', 'last ')}${fmtTime(lastRun[t.id])}` : ''),
              h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12 }, onClick: () => { void toggleTrigger(t) } }, t.enabled ? T('停用', 'Disable') : T('启用', 'Enable'))))) : h('div', { style: S.hint }, '—')),
        notice ? h('div', { style: { ...S.ok, marginTop: 4 } }, notice) : null)

      // ── 运行日志 ──────────────────────────────────────────────────────────
      const logsTab = h('div', null,
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('运行状态', 'Status')),
          h('div', { style: S.hint }, `上次运行：${st.lastRunAt ? fmtTime(st.lastRunAt) : '还没跑过'}${st.lastRunSummary ? ` · ${st.lastRunSummary}` : ''}`),
          h('div', { style: { ...S.hint, marginTop: 4 } }, `LLM 今日 ${st.llmTokensToday || 0} tokens · 累计 ${st.llmTotalTokens || 0} tokens`),
          job && job.status === 'running' ? h('div', { style: { ...S.hint, marginTop: 4 } }, `正在了解你：${jobPhase} ${job.done || 0}/${job.total || 0}（${jobPct}%）`) : null,
          job && job.status === 'error' ? h('div', { style: { ...S.err, marginTop: 4 } }, `了解你时出错：${job.error || ''}`) : null),
        h('div', { style: S.card }, h('div', { style: S.row }, h('span', { style: { ...S.h2, margin: 0 } }, T('最近审计', 'Recent audit')),
          h('button', { style: { ...S.btnGhost, height: 24, fontSize: 12, marginLeft: 'auto' }, onClick: () => { void loadAudit() } }, T('刷新', 'Refresh'))),
          (audit && audit.length) ? audit.map((a, i) => h('div', { key: i, style: { ...S.hint, padding: '2px 0' } }, `${fmtTime(a.ts)} · ${a.type}${a.triggerId ? ` · ${a.triggerId}` : ''}${a.title ? ` · ${a.title}` : ''}${a.summary ? ` · ${a.summary}` : ''}${a.error ? ` · ${a.error}` : ''}${a.reason ? ` · ${a.reason}` : ''}`)) : h('div', { style: S.hint }, T('点「刷新」加载最近审计', 'Click refresh to load recent audit'))),
        notice ? h('div', { style: { ...S.err, marginTop: 4 } }, notice) : null)

       // ── 设置 ──────────────────────────────────────────────────────────────
      const sgState = data.suggestions || {}
      const sgRecent = [...(sgState.items || [])].reverse().slice(0, 6)
      const sgPaused = Number(sgState.pausedUntil || 0) > Date.now()
      const bk = data.backup || {}
      const bkSnaps = Array.isArray(bk.snapshots) ? bk.snapshots : []
      const bkCats = Array.isArray(bk.categories) ? bk.categories : []
      const bkSelSnap = bkSnaps.some((x) => x.id === backupSnap) ? backupSnap : (bkSnaps[0] ? bkSnaps[0].id : '')
      const bkSelectedSnapshot = bkSnaps.find((x) => x.id === bkSelSnap) || null
      const bkSelCats = bkCats.filter((c) => !backupCats || backupCats[c.id] !== false).map((c) => c.id)
      const bkProg = bk.progress || {}
      const bkPct = bkProg.totalBytes ? Math.min(99, Math.round((Number(bkProg.bytesDone) || 0) / bkProg.totalBytes * 100)) : 0
      const bkStatusText = bk.running && bk.progress
        ? T(`正在备份：${bkProg.phase || '处理中'}，已处理 ${bkProg.done || 0}/${bkProg.totalFiles || 0} 个文件（${bkPct}%，${fmtBytes(bkProg.bytesDone || 0)} / ${fmtBytes(bkProg.totalBytes || 0)}）`, `Backing up: ${bkProg.done || 0}/${bkProg.totalFiles || 0} files (${bkPct}%)`)
        : bk.lastAttemptAt
          ? T(`上次备份 ${fmtTime(bk.lastAttemptAt)}：${bk.lastAttemptOk ? '成功' : '失败'}${bk.lastError ? '（' + bk.lastError + '）' : ''}`, `Last backup ${fmtTime(bk.lastAttemptAt)}: ${bk.lastAttemptOk ? 'ok' : 'failed'}`)
          : T('还没有备份过（开关默认关闭）', 'No backup yet (off by default)')
      const bkRestoreText = bk.lastRestore
        ? T(`上次还原 ${fmtTime(bk.lastRestore.finishedAt || bk.lastRestore.startedAt)}：${bk.lastRestore.ok ? '成功' : '失败'}${bk.lastRestore.restart && bk.lastRestore.restart.ok === false ? '（自动重启失败：' + bk.lastRestore.restart.error + '）' : ''}${bk.lastRestore.error ? '（' + bk.lastRestore.error + '）' : ''}${bk.lastRestore.rollback ? (bk.lastRestore.rollback.ok ? '；已回滚到还原前' : '；回滚失败，请查看备份日志') : ''}`, `Last restore: ${bk.lastRestore.ok ? 'ok' : 'failed'}`)
        : ''
      const mt = data.maintenance || {}
      const mts = mt.status || {}
      const mtStageLabel = (st) => ({ done: '完成', running: '进行中', skipped: '跳过', error: '失败', timeout: '超时', partial: '部分失败', failed: '失败' }[st] || (st || '未开始'))
      const mtStagesText = Object.entries(mts.stages || {}).map(([k, v]) => `${({ insight: '了解你', experience: '经验复盘', discovery: '主动建议' }[k] || k)}：${mtStageLabel(v && v.status)}`).join(' · ')
      const mtStatusText = mts.date
        ? T(`上次维护 ${mts.date}：${mtStageLabel(mts.status)}${mts.attempts > 0 ? `（自动尝试 ${mts.attempts} 次）` : ''}${mts.finishedAt ? ' · ' + fmtTime(mts.finishedAt) : ''}${mtStagesText ? ' · ' + mtStagesText : ''}${mts.nextRetryAt ? ' · 将于 ' + fmtTime(mts.nextRetryAt) + ' 自动重试' : ''}${mts.error ? ' · ' + mts.error : ''}`, `Last maintenance ${mts.date}: ${mts.status || ''}${mts.attempts > 0 ? ` (auto attempts ${mts.attempts})` : ''}${mtStagesText ? ' · ' + mtStagesText : ''}${mts.nextRetryAt ? ' · retry at ' + fmtTime(mts.nextRetryAt) : ''}`)
        : T('还没有运行过每晚维护（默认每天 04:00；04:00 后 8 小时内启动会补跑一次）', 'Nightly maintenance has not run yet (default 04:00; catch-up within 8 hours)')
      const ex = data.experience || {}
      const exs = ex.state || {}
      const exAvail = ex.available || {}
      const exRecent = Array.isArray(ex.recentCards) ? ex.recentCards.slice(0, 8) : []
      const exStatusText = exs.lastReviewAt
        ? T(`上次复盘 ${fmtTime(exs.lastReviewAt)}：${exs.lastReviewSummary || exs.lastReviewStatus || '完成'}`, `Last review ${fmtTime(exs.lastReviewAt)}: ${exs.lastReviewSummary || exs.lastReviewStatus || 'done'}`)
        : T('还没有复盘过（每晚维护会在了解你完成后自动复盘一次）', 'No review yet (nightly maintenance runs after insight)')
      const exAvailText = exAvail.configured
        ? T(`共享库：已找到 kb.py（${exAvail.localRoot || exAvail.server || 'shared-memory 默认库'}）`, `Shared library: kb.py found (${exAvail.localRoot || exAvail.server || 'default shared-memory library'})`)
        : T(`shared-memory 不可用：${exAvail.unavailableReason || '未找到 kb.py'}；外部共享读写已停用，仍可复盘、保存并使用内部经验卡（不读写外部共享库）`, `shared-memory unavailable: ${exAvail.unavailableReason || 'kb.py not found'}; external shared read/write is disabled, internal review/cards still work`)
      const exConfText = (v) => ({ high: T('高', 'high'), medium: T('中', 'medium'), low: T('低', 'low') }[v] || T('中', 'medium'))
      const settingsTab = form ? h('div', null,
        h('div', { style: S.card },
          h('div', { style: { ...S.row, alignItems: 'flex-start', gap: 12 } },
            h('div', { style: { flex: '1 1 320px', minWidth: 0 } },
              h('div', { style: { ...S.h2, marginBottom: 3 } }, T('每晚维护', 'Nightly maintenance')),
              h('div', { style: S.hint }, T('一个后台任务按顺序做：了解你（增量读新会话）→ 经验复盘 → 主动建议评审。没有新数据就跳过对应阶段；不阻塞心跳、任务巡检和派活结果。', 'One background job: incremental insight → experience review → worth-doing discovery. Empty stages are skipped and fast paths stay independent.'))),
            h('label', { style: { ...S.row, gap: 8, cursor: 'pointer', fontWeight: 600, fontSize: 12.5, color: 'var(--dsw-alias-label-primary)', paddingTop: 2 } },
              h('input', { type: 'checkbox', className: 'dzg-switch', checked: !!form.maintenanceEnabled, onChange: (e) => set('maintenanceEnabled', e.target.checked) }),
              h('span', null, T('启用每晚维护', 'Enable nightly maintenance')))),
          h('div', { style: { ...S.grid, marginTop: 12 } },
            field(T('开始时间（本地，HH:MM）', 'Start time (local, HH:MM)'), input(form.maintenanceAt, (v) => set('maintenanceAt', v), { placeholder: '04:00', maxLength: 5 })),
            field(T('包含：了解你（增量）', 'Include: insight (incremental)'), h('input', { type: 'checkbox', checked: !!form.maintenanceInsight, onChange: (e) => set('maintenanceInsight', e.target.checked) })),
            field(T('包含：经验复盘', 'Include: experience review'), h('input', { type: 'checkbox', checked: !!form.maintenanceExperience, onChange: (e) => set('maintenanceExperience', e.target.checked) })),
            field(T('包含：主动建议评审', 'Include: worth-doing review'), h('input', { type: 'checkbox', checked: !!form.maintenanceDiscovery, onChange: (e) => set('maintenanceDiscovery', e.target.checked) }))),
          h('div', { style: { ...S.hint, marginTop: 6 } }, T('每天自动跑一次；若 04:00 时 DSH 没开，在 04:00–12:00 内启动会补跑。遇到额度不足/超时等失败会在补跑窗口内自动重试（最多 10 次）；成功或次数用尽则停。任务盘点未正常完成时，经验复盘会保守处理（不依赖未核对的完成状态）。', 'Runs once per day; catch-up applies within 8 hours after start time. Failed stages retry automatically within that window (up to 10 attempts). If nightly reconciliation did not finish, experience review is conservative.')),
          h('div', { style: { ...S.softPanel, marginTop: 12 } },
            h('div', { style: S.row },
              h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', flex: '1 1 320px', minWidth: 0 } }, mtStatusText),
              h('button', { type: 'button', style: { ...S.btnGhost, height: 30, fontSize: 12, marginLeft: 'auto' }, disabled: busy, onClick: () => { void runMaintenanceNow() } }, busy ? T('处理中…', 'Working…') : T('立即维护', 'Run now'))),
            mts.error ? h('div', { style: { ...S.err, marginTop: 4 } }, mts.error) : null)),
        h('div', { style: S.card },
          h('div', { style: { ...S.row, alignItems: 'flex-start', gap: 12 } },
            h('div', { style: { flex: '1 1 320px', minWidth: 0 } },
              h('div', { style: { ...S.h2, marginBottom: 3 } }, T('经验学习 · shared-memory', 'Experience learning · shared-memory')),
              h('div', { style: S.hint }, T('只把有证据的工作法经验写入 shared-memory；用户习惯、任务状态仍只在大总管内部。', 'Only evidence-backed work-method lessons go to shared-memory; user habits and task state stay internal.'))),
            h('label', { style: { ...S.row, gap: 8, cursor: 'pointer', fontWeight: 600, fontSize: 12.5, color: 'var(--dsw-alias-label-primary)', paddingTop: 2 } },
              h('input', { type: 'checkbox', className: 'dzg-switch', checked: !!form.experienceEnabled, onChange: (e) => set('experienceEnabled', e.target.checked) }),
              h('span', null, T('启用经验学习', 'Enable experience learning')))),
          h('div', { style: { ...S.grid, marginTop: 12 } },
            field(T('自动读取相关经验', 'Auto-inject relevant experience'), h('input', { type: 'checkbox', checked: !!form.experienceRead, onChange: (e) => set('experienceRead', e.target.checked) })),
            field(T('自动复盘并写入', 'Auto-review and write'), h('input', { type: 'checkbox', checked: !!form.experienceAutoWrite, onChange: (e) => set('experienceAutoWrite', e.target.checked) })),
            field(T('写入目标', 'Write target'), h('select', { style: S.input, value: form.experienceWriteTarget || 'local', onChange: (e) => set('experienceWriteTarget', e.target.value) },
              h('option', { value: 'local' }, T('个人/本机库（默认）', 'Local personal library (default)')),
              h('option', { value: 'configured' }, T('shared-memory 当前配置（可能是团队库）', 'Configured shared-memory (may be team)')),
              h('option', { value: 'off' }, T('不写外部共享库（只存内部）', 'Do not write external library (internal only)')))),
            field(T('最多注入条数（1–10）', 'Max cards injected (1–10)'), input(form.experienceMaxCards, (v) => set('experienceMaxCards', v), { type: 'number', min: 1, max: 10 })),
            field(T('单条最多字数（120–1000）', 'Max chars per card (120–1000)'), input(form.experiencePerCardChars, (v) => set('experiencePerCardChars', v), { type: 'number', min: 120, max: 1000 })),
            field(T('合计最多字数（500–8000）', 'Max total injected chars (500–8000)'), input(form.experienceMaxChars, (v) => set('experienceMaxChars', v), { type: 'number', min: 500, max: 8000 })),
            field(T('每次最多写入条数（1–10）', 'Max cards per review (1–10)'), input(form.experienceDailyCards, (v) => set('experienceDailyCards', v), { type: 'number', min: 1, max: 10 }))),
          h('div', { style: { ...S.hint, marginTop: 6 } }, T('经验只在派活、验收、任务巡检等有具体任务的消息里按相关度检索少量附加，不进入常驻系统提示，也不放进用户习惯；每次最多按上面的上限注入。团队共享写入需手动切到“当前配置”或由你确认。', 'Experience is retrieved only for concrete task-related messages (dispatch, verification, patrols) and never enters the resident prompt or user habits. Team writes require explicitly choosing the configured target.')),
          h('div', { style: { ...S.softPanel, marginTop: 12 } },
            h('div', { style: S.row },
              h('span', { style: { ...S.badge, fontWeight: 600, color: exAvail.configured ? 'var(--dsw-alias-state-success-primary, #1a9c62)' : 'var(--dsw-alias-label-tertiary)', borderColor: 'transparent', background: exAvail.configured ? 'rgba(26,156,98,.10)' : 'var(--dsw-alias-bg-layer-1)' } }, exAvail.configured ? T('共享库可用', 'Shared library ready') : T('共享库未找到', 'Shared library missing')),
              h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', flex: '1 1 280px', minWidth: 0 } }, exAvailText),
              h('button', { type: 'button', style: { ...S.btnGhost, height: 30, fontSize: 12, marginLeft: 'auto' }, disabled: busy || !form.experienceEnabled, onClick: () => { void runExperienceReview() } }, busy ? T('处理中…', 'Working…') : T('立即复盘', 'Review now'))),
            h('div', { style: { ...S.hint, marginTop: 5 } }, exStatusText),
            exs.lastError ? h('div', { style: { ...S.err, marginTop: 4 } }, exs.lastError) : null,
            h('div', { style: { ...S.hint, marginTop: 5, display: 'flex', flexWrap: 'wrap', gap: '4px 12px' } },
              h('span', null, T(`今日复盘 ${exs.callsToday || 0} 次 / 写入 ${exs.cardsToday || 0} 条 / ${exs.tokensToday || 0} tokens`, `Today: ${exs.callsToday || 0} reviews / ${exs.cardsToday || 0} cards / ${exs.tokensToday || 0} tokens`)),
              h('span', null, T(`累计注入 ${exs.totalInjections || 0} 次 / ${exs.totalInjectedChars || 0} 字`, `Injected ${exs.totalInjections || 0} times / ${exs.totalInjectedChars || 0} chars`)),
              exRecent.length ? null : h('span', null, T('还没有经验卡', 'No experience cards yet'))),
            exRecent.length ? h('div', { style: { marginTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))' } },
              exRecent.map((c, i) => h('div', { key: c.key || c.id || i, style: { padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
                h('div', { style: S.row },
                  h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, String(c.title || '（无标题经验）').slice(0, 70)),
                  h('span', { style: S.badge }, `${T('置信度', 'confidence')} ${exConfText(c.confidence)}`),
                  h('span', { style: { ...S.hint, marginLeft: 'auto' } }, c.published ? T('已写入共享库', 'Published') : (c.publishError ? T('仅内部保存（外部写入失败）', 'Internal only (publish failed)') : (c.externalSkipped ? T('仅内部保存（shared-memory 不可用）', 'Internal only (shared-memory unavailable)') : T('仅内部保存', 'Internal only')))),
                  c.createdAt ? h('span', { style: S.hint }, fmtTime(c.createdAt)) : null),
                h('div', { style: S.meta }, clip(c.cue || '', 140) + (c.lesson ? ' → ' + clip(c.lesson, 220) : '')),
                c.publishError ? h('div', { style: S.err }, String(c.publishError).slice(0, 160)) : null)
              )
            ) : null)),
        h('div', { style: S.card },
          h('div', { style: S.h2 }, T('大总管', 'Dazongguan')),
          h('label', { style: { ...S.row, gap: 9, cursor: 'pointer', fontWeight: 600, fontSize: 13.5, color: 'var(--dsw-alias-label-primary)' } },
            h('input', { type: 'checkbox', className: 'dzg-switch', checked: !!form.enabled, onChange: (e) => set('enabled', e.target.checked) }),
            h('span', null, T('启用大总管（自动巡检 / 了解你 / 提醒 / 派活）', 'Enable Dazongguan'))),
          h('div', { style: { ...S.hint, marginTop: 7 } }, T('关闭后不再唤醒、不再运算；任务看板与任务档案保留。', 'When off, no triggers run; tasks and dossiers stay.'))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('模型 / LLM', 'Model / LLM')),
          h('div', { style: S.grid },
            field(T('启用 LLM', 'Enable LLM'), h('input', { type: 'checkbox', checked: !!form.llmEnabled, onChange: (e) => set('llmEnabled', e.target.checked) })),
            field(T('每日 token 预算（0=无限）', 'Daily token budget (0=unlimited)'), input(form.llmBudget, (v) => set('llmBudget', v), { type: 'number' })),
            h('button', { style: S.btnGhost, disabled: busy, onClick: () => { void testLlm() } }, T('测试 LLM', 'Test LLM'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, `当前模型：${data.llm?.provider || '?'} / ${data.llm?.model || '?'}（默认用 DSH 默认模型）`)),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('任务巡检', 'Task patrol')),
          h('div', { style: S.grid },
            field(T('多久没进展算卡住（天，1–30，看板巡检）', 'Stalled after N days (1–30, board patrol)'), input(form.tasksStallDays, (v) => set('tasksStallDays', v), { type: 'number', min: 1, max: 30 })),
            field(T('任务默认推进方式', 'Default task advance policy'), h('select', { style: S.input, value: form.advancePolicyDefault || 'manual', onChange: (e) => set('advancePolicyDefault', e.target.value) },
              h('option', { value: 'manual' }, T('等用户手动（默认：只更新实况，不自动推）', 'Wait for user (default: evidence only, no auto-push)')),
              h('option', { value: 'observe' }, T('只观察（不提醒不推进）', 'Observe only (no reminders or pushes)')),
              h('option', { value: 'auto' }, T('自动推进（允许大总管在需要时主动推进）', 'Auto advance (allow the butler to push when needed)'))))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('任务与会话巡检（E6）的看板子检查按这个天数判断卡住并提醒，但只针对有效“自动推进”且无歧义的待办/进行中任务；等用户手动或只观察任务不自动提醒、不自动复查。E2 心跳对有效 auto 的 doing 任务超 6 小时无真实活动时做停滞提醒（固定 6 小时）。默认等用户手动推进（大总管只更新实况，不抢着推进）；只有显式设为自动推进或已由大总管派出去跟踪（dispatch）的任务才自动推；单任务可在任务行下拉里覆盖默认值。', 'The E6 board check uses this threshold for stalled reminders only for effective-auto, non-ambiguous todo/doing tasks; manual and observe tasks get no automatic board reminders or rechecks. E2 heartbeats flag effective-auto doing tasks without real activity for 6 hours (fixed). Default is wait-for-user (the butler updates evidence without pushing); only tasks explicitly set to auto or dispatched/tracked by the butler auto-advance. You can override the default per task from the dropdown on each task row.'))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('主动建议 · 值得做的事', 'Proactive suggestions · worth doing')),
          h('div', { style: S.grid },
            field(T('启用「值得做」评审（随每晚维护运行）', 'Enable worth-doing review (runs in nightly maintenance)'), h('input', { type: 'checkbox', checked: !!form.discoveryEnabled, onChange: (e) => set('discoveryEnabled', e.target.checked) })),
            field(T('发现后怎么处理', 'After finding'), h('select', { style: S.input, value: form.discoveryMode || 'ask', onChange: (e) => set('discoveryMode', e.target.value) },
              h('option', { value: 'ask' }, T('先提一嘴（默认，不调研不动手）', 'Ask first (default)')),
              h('option', { value: 'research' }, T('主动调研（先只读查清再汇报）', 'Auto research (read-only first)')),
              h('option', { value: 'do' }, T('主动做（直接调研并推进；外部副作用仍先问）', 'Auto do (external side effects still ask)'))))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('随每晚维护评审一次；发现几条合格的就立即全部提，不限条数，不再等心跳。默认「先提一嘴」：不调研、不动手；「主动调研」先只读查清再汇报；「主动做」无需您先同意即可调研/派活推进，但付款、发帖、对外发消息、删除数据、改生产环境等外部副作用仍先问您。也可直接跟大总管说改方式。', 'Runs once in nightly maintenance; all qualifying findings are raised immediately with no per-day cap. Default ask first; auto research (read-only) and auto do (external side effects still ask) are configurable.')),
          h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l2)', marginTop: 8, paddingTop: 6 } },
            h('div', { style: S.row },
              h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, T('最近建议', 'Recent suggestions')),
              sgPaused ? h('span', { style: { ...S.badge, color: '#8a6d00' } }, `已暂停至 ${fmtTime(sgState.pausedUntil)}`) : null,
              sgPaused ? h('button', { type: 'button', style: { ...S.btnGhost, height: 24, fontSize: 11.5, padding: '0 8px' }, disabled: busy, onClick: () => { void resumeSuggestions() } }, T('恢复主动建议', 'Resume')) : null),
            sgRecent.length ? sgRecent.map((sg) => {
              const lab = SUGGESTION_STATE[sg.status] || [sg.status || '未知', sg.status || 'unknown']
              const when = sg.notifiedAt || sg.autoAt || sg.createdAt
              return h('div', { key: sg.id, style: { padding: '5px 0', borderTop: '1px solid var(--dsw-alias-border-l2)' } },
                h('div', { style: S.row },
                  h('span', { style: { fontWeight: 600 } }, String(sg.title || '（无标题）').slice(0, 70)),
                  h('span', { style: S.badge }, T(lab[0], lab[1])),
                  sg.auto ? h('span', { style: S.badge }, T('自动采纳', 'auto')) : null,
                  when ? h('span', { style: { ...S.hint, marginLeft: 'auto' } }, fmtTime(when)) : null,
                  sg.status === 'offered' ? h('button', { type: 'button', style: { ...S.btn, height: 22, fontSize: 11, padding: '0 8px' }, disabled: busy, onClick: () => { void respondSuggestion(sg.id, 'accept') } }, T('采纳', 'Accept')) : null,
                  sg.status === 'offered' ? h('button', { type: 'button', style: { ...S.btnGhost, height: 22, fontSize: 11, padding: '0 8px' }, disabled: busy, onClick: () => { void respondSuggestion(sg.id, 'reject') } }, T('不做', 'Reject')) : null,
                  (sg.status === 'accepted' && sg.auto === true && !sg.rejectedAt) ? h('button', { type: 'button', style: { ...S.btnGhost, height: 22, fontSize: 11, padding: '0 8px' }, disabled: busy, onClick: () => { void respondSuggestion(sg.id, 'reject') } }, T('不做（已自动采纳）', 'Undo auto-accept')) : null),
                sg.why ? h('div', { style: S.meta }, String(sg.why).slice(0, 160)) : null)
            }) : h('div', { style: { ...S.hint, marginTop: 3 } }, T('还没有主动建议。', 'No suggestions yet.')))),
        h('div', { style: S.card }, h('div', { style: S.h2 }, T('会话', 'Session')),
          h('div', { style: S.grid },
            field(T('大总管会话 Session ID', 'Owner session'), input(form.sessionId, (v) => set('sessionId', v), { placeholder: 'session-...' })),
            field(T('新建会话工作目录', 'New session cwd'), input(form.newSessionCwd, (v) => set('newSessionCwd', v), { placeholder: 'D:\\DSH Workspace' })),
            field(T('Windows 通知弹窗', 'Windows toast notifications'), h('input', { type: 'checkbox', checked: form.windowsToast !== false, onChange: (e) => set('windowsToast', e.target.checked) }))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('大总管的汇报、提醒、任务调研都投递到它的专属会话；会话不存在时会在首次引导完成时自动新建。', 'Reports, reminders and task-research requests go to its owner session.'))),
        h('div', { style: S.card },
          h('div', { style: { ...S.row, alignItems: 'flex-start', gap: 12 } },
            h('div', { style: { flex: '1 1 300px', minWidth: 0 } },
              h('div', { style: { ...S.h2, marginBottom: 3 } }, T('Agent 数据备份', 'Agent data backup')),
              h('div', { style: S.hint }, T('保护核心配置、凭证、会话和记忆；首次全量，之后每天增量。', 'Protect core config, credentials, sessions and memory; full first, then daily incremental.'))),
            h('label', { style: { ...S.row, gap: 8, cursor: 'pointer', fontWeight: 600, fontSize: 12.5, color: 'var(--dsw-alias-label-primary)', paddingTop: 2 } },
              h('input', { type: 'checkbox', className: 'dzg-switch', checked: !!form.backupEnabled, onChange: (e) => set('backupEnabled', e.target.checked) }),
              h('span', null, T('启用 Agent 数据备份（默认关闭）', 'Enable Agent data backup (off by default)')))) ,
          h('div', { style: { ...S.grid, marginTop: 12 } },
            field(T('备份存放目录', 'Backup folder'), input(form.backupDir, (v) => set('backupDir', v), { placeholder: 'D:\\DSH Workspace\\dsh-dazongguan-backups' }), { flex: '2 1 340px' }),
            field(T('每天几点做增量', 'Daily incremental time'), input(form.backupDailyAt, (v) => set('backupDailyAt', v), { type: 'time' }), { flex: '0 1 180px' })),
          h('details', { className: 'dzg-fold', style: { marginTop: 10 } },
            h('summary', { style: { ...S.hint, color: 'var(--dsw-alias-label-secondary)' } }, T('备份范围与安全说明', 'Backup scope & safety')),
            h('div', { style: { ...S.hint, marginTop: 6, paddingLeft: 16, lineHeight: 1.7 } }, T('默认关闭；打开并保存后立即做首次全量，之后每天在设定时间做增量（错过则下次运行时补做）。范围=核心用户数据：配置、凭证、会话、记忆、任务/档案、技能、数据库与 Hermes 状态等；排除可重装的运行时、依赖、工具包、临时缓存和日志。凭证只放在本地备份目录并限制为当前 Windows 用户可读，不会写进日志或会话。旧备份永不自动删除，只提示占用/磁盘不足。', 'Off by default. Turning it on saves an initial full backup, then a daily incremental backup. Core user data only; reinstallable runtimes/caches are excluded. Credentials stay in the owner-only backup folder and are never logged. Old backups are never deleted automatically.'))),
          h('div', { style: { ...S.softPanel, marginTop: 12 } },
            h('div', { style: { ...S.row, gap: 6 } },
              h('span', { style: { ...S.badge, fontWeight: 600, color: bk.running ? ACCENT : (bk.enabled ? 'var(--dsw-alias-state-success-primary, #1a9c62)' : 'var(--dsw-alias-label-tertiary)'), borderColor: 'transparent', background: bk.running ? 'rgba(51,156,255,.12)' : (bk.enabled ? 'rgba(26,156,98,.10)' : 'var(--dsw-alias-bg-layer-1)') } }, bk.running ? T('备份中…', 'Running…') : (bk.enabled ? T('已开启', 'On') : T('默认关闭', 'Off'))),
              h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', flex: '1 1 280px', minWidth: 0 } }, bkStatusText),
              bk.enabled && !bk.running && bk.nextDueAt ? h('span', { style: { ...S.hint, marginLeft: 'auto', whiteSpace: 'nowrap' } }, bk.due ? T('已到点，马上执行', 'Due now') : T(`下次自动：${fmtTime(bk.nextDueAt)}`, `Next: ${fmtTime(bk.nextDueAt)}`)) : null),
            h('div', { style: { ...S.hint, marginTop: 5, display: 'flex', flexWrap: 'wrap', gap: '4px 12px' } },
              h('span', null, T('已用备份空间约 ', 'Used about ') + fmtBytes(bk.objectBytes || 0)),
              h('span', null, T('旧备份永不自动删', 'Old backups are never deleted automatically')),
              bk.totalSnapshots ? h('span', null, T(`${bk.totalSnapshots} 个备份时间点`, `${bk.totalSnapshots} backup points`)) : null,
              bkRestoreText ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, bkRestoreText) : null)),
          h('div', { style: { ...S.row, marginTop: 12, alignItems: 'center' } },
            h('button', { type: 'button', style: { ...S.btnGhost, height: 30, fontSize: 12 }, disabled: busy || bk.running || !bk.enabled, onClick: () => { void runBackupNow() } }, bk.running ? T('正在备份…', 'Backing up…') : T('立即备份', 'Back up now')),
            h('span', { style: { ...S.hint, flex: '1 1 240px', minWidth: 0 } }, T('首次全量，之后只存变化；改开关/目录/时间后请点下方「保存设置」。', 'First run is full, later runs are incremental. Save settings below after editing.'))),
          bkSnaps.length ? h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))' } },
            h('div', { style: { ...S.row, gap: 8, marginBottom: 8, alignItems: 'baseline' } },
              h('span', { style: { fontSize: 13, fontWeight: 650 } }, T('一键还原（按类别勾选）', 'Restore by category')),
              h('span', { style: { ...S.hint, flex: '1 1 260px', minWidth: 0 } }, T('选一个备份时间点和要恢复的类别。会先自动备份现网数据，再结束 DSH、写回并自动重启 DSH；失败自动回滚到还原前。仅桌面版可用，当前会话会中断。', 'Pick a backup point and categories. Current data is backed up first, then DSH is stopped, restored and restarted automatically.'))),
            h('div', { style: S.grid },
              field(T('备份时间点', 'Backup point'), h('select', { style: { ...S.input, width: '100%' }, value: bkSelSnap, onChange: (e) => setBackupSnap(e.target.value) },
                bkSnaps.map((x) => h('option', { key: x.id, value: x.id }, `${fmtTime(x.createdAt)} · ${x.type === 'full' ? T('全量', 'Full') : T('增量', 'Incremental')} · ${x.fileCount} 个文件 · ${bkSnapSizeLabel(x)}`))), { flex: '1 1 280px' })),
            h('div', { style: { ...S.row, gap: 6, marginTop: 8 } },
              bkCats.map((c) => h('label', { key: c.id, style: { display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 9px', border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', borderRadius: 999, background: 'var(--dsw-alias-bg-layer-2)', fontSize: 11.5, cursor: 'pointer', whiteSpace: 'nowrap' } },
                h('input', { type: 'checkbox', checked: !backupCats || backupCats[c.id] !== false, onChange: () => setBackupCats((prev) => { const cur = prev || {}; return { ...cur, [c.id]: cur[c.id] === false ? true : false } }) }),
                c.label || c.id)),
              h('button', { type: 'button', style: { ...S.btnGhost, marginLeft: 'auto', borderColor: 'rgba(217,83,79,.38)', color: 'var(--dsw-alias-state-error-primary, #d9534f)', background: 'rgba(217,83,79,.06)', fontWeight: 600 }, disabled: busy || !bkSelSnap || !bkSelCats.length, onClick: () => { void restoreBackup(bkSelSnap, bkSelCats, bkSelectedSnapshot) } }, T('还原所选类别并重启 DSH', 'Restore selected & restart DSH')))) : h('div', { style: { ...S.hint, marginTop: 10 } }, T('完成至少一次备份后，这里会出现可勾选类别的还原入口。', 'After the first backup, restore options appear here.'))),
        h('details', { className: 'dzg-fold', style: S.card }, h('summary', { style: { ...S.h2, cursor: 'pointer', margin: 0 } }, T('高级（可选）', 'Advanced')),
          h('div', { style: { ...S.h2, marginTop: 8 } }, T('跨设备同步（可选）', 'Cross-device sync')),
          h('div', { style: S.grid },
            field(T('启用同步', 'Enable sync'), h('input', { type: 'checkbox', checked: !!form.syncEnabled, onChange: (e) => set('syncEnabled', e.target.checked) })),
            field(T('同步地址', 'Sync URL'), input(form.syncUrl, (v) => set('syncUrl', v), { placeholder: 'http://127.0.0.1:8787' })),
            field(T('用户', 'User'), input(form.syncUser, (v) => set('syncUser', v), { placeholder: 'alice' })),
            field(T('令牌（留空不改）', 'Token'), input(form.syncToken, (v) => set('syncToken', v), { type: 'password', placeholder: form.syncHasToken ? T('已保存', 'Saved') : '' })),
            field(T('同步间隔（分钟）', 'Sync interval (min)'), input(form.syncInterval, (v) => set('syncInterval', v), { type: 'number' })),
            h('button', { style: S.btnGhost, disabled: busy, onClick: async () => { setBusy(true); try { const r = await rpc('sync.run'); setNotice(r.skipped ? T('同步未启用', 'Sync disabled') : T('同步完成', 'Synced')) } catch (e) { setNotice(String(e && e.message ? e.message : e)) } finally { setBusy(false) } } }, T('立即同步', 'Sync now'))),
          h('div', { style: { ...S.hint, marginTop: 4 } }, T('同步用户自己创建的规则、任务和画像；内置规则、设置（含凭据）、关注项、任务档案、主动建议和事件记录不同步。', 'Syncs user-created triggers, tasks and profile; built-in triggers, settings/credentials, watches, dossiers, suggestions and events are not synced.'))),
        h('div', { style: { ...S.row, ...S.softPanel, marginTop: 12, padding: '10px 12px', gap: 10 } },
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => { void save() } }, busy ? T('保存中…', 'Saving…') : T('保存设置', 'Save settings')),
          notice ? h('span', { style: S.ok }, notice) : null,
          h('span', { style: { ...S.hint, marginLeft: 'auto' } }, T('修改后点保存生效', 'Save to apply changes'))),
        h('div', { style: { ...S.hint, marginTop: 8 } }, `数据目录：${data.dataDir}`)) : null

      // 内容变多（习惯/台账/任务）时面板自身可上下滚动：用满宿主高度（留约 88px 给外框/边距），不再只占 72vh 留下大块空白。
      const scrollWrap = { ...S.wrap, maxHeight: 'calc(100vh - 88px)', overflowY: 'auto', overflowX: 'hidden', paddingRight: 10, scrollbarGutter: 'stable', overscrollBehavior: 'contain' }
      const heroCard = h('div', { style: S.heroCard },
        h('div', { style: S.hero },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flex: '1 1 420px', minWidth: 0 } },
            h('div', { style: S.brand }, h(PanelIcon, { size: 22 })),
            h('div', { style: { minWidth: 0 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('span', { style: S.title }, T('大总管', 'Dazongguan')),
                h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 999, color: s.enabled ? 'var(--dsw-alias-state-success-primary, #1a9c62)' : 'var(--dsw-alias-label-tertiary)', background: s.enabled ? 'rgba(26,156,98,.10)' : 'var(--dsw-alias-bg-layer-2)' } },
                  h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: 'currentColor', display: 'inline-block' } }),
                  s.enabled ? T('已开启', 'On') : T('已暂停', 'Paused')),
                job && job.status === 'running' ? h('span', { style: { ...S.badge, color: ACCENT } }, `正在了解你 ${job.done || 0}/${job.total || 0}`) : null),
              h('div', { style: S.sub }, T('个人助理：先了解你 → 调研建档 → 主动推进（派活 / 跟进 / 核实）→ 只在要你拍板或验收时找你。', 'Personal assistant: gets to know you, researches tasks, then pushes work forward — only pinging you for decisions or acceptance.')))),
          h('div', { style: { ...S.row, gap: 8, marginLeft: 'auto' } },
            h('button', { type: 'button', style: S.btnGhost, onClick: () => { setForm(null); void load() } }, T('刷新', 'Refresh')),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => { void run() } }, busy ? T('巡检中…', 'Scanning…') : T('立即巡检', 'Scan now')))),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 8px', paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))' } },
          h('span', { style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 999, padding: '3px 9px', lineHeight: 1.5 } }, st.lastRunAt ? `上次运行 ${fmtTime(st.lastRunAt)}${st.lastRunSummary ? ' · ' + st.lastRunSummary : ''}` : T('还没跑过', 'Not run yet')),
          h('span', { style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 999, padding: '3px 9px', lineHeight: 1.5 } }, `LLM 今日 ${st.llmTokensToday || 0} tokens`)))
      return h('div', { className: 'dzg-panel', style: scrollWrap },
        panelCss(),
        heroCard,
        h('div', { style: S.tabs }, tabBtn('tasks', T('任务', 'Tasks')), tabBtn('insight', T('了解你', 'Getting to know you')), tabBtn('watches', T('关注', 'Watches')), tabBtn('triggers', T('触发规则', 'Triggers')), tabBtn('logs', T('运行日志', 'Logs')), tabBtn('config', T('设置', 'Settings'))),
        tab === 'tasks' ? tasksTab : tab === 'insight' ? insightTab : tab === 'watches' ? watchesTab : tab === 'triggers' ? triggersTab : tab === 'logs' ? logsTab : settingsTab)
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

    // ── dzg-card：把 ```dzg-card JSON 围栏渲染成对话卡片（conversation.chat.markdown.fence HOC） ──
    // 宿主 0.3.0-rc.5 与 0.4 都提供该 slot；解析失败/流式未完整时回退渲染原始代码块（children），不吞消息。
    const CARD_KINDS = {
      decision: { icon: '⏳', zh: '等你决定', en: 'Decision', color: '#D97706', bg: 'rgba(217,119,6,.11)' },
      problem: { icon: '⚠️', zh: '异常', en: 'Issue', color: '#D9534F', bg: 'rgba(217,83,79,.11)' },
      done: { icon: '✅', zh: '已完成', en: 'Done', color: '#1A9C62', bg: 'rgba(26,156,98,.11)' },
      doing: { icon: '🏃', zh: '在跑', en: 'In progress', color: '#339CFF', bg: 'rgba(51,156,255,.11)' },
      paused: { icon: '⏸', zh: '已暂停', en: 'Paused', color: '#8A94A6', bg: 'rgba(138,148,166,.13)' },
      todo: { icon: '📋', zh: '待办', en: 'To do', color: '#7C6AE6', bg: 'rgba(124,106,230,.11)' },
      insight: { icon: '📝', zh: '笔记', en: 'Note', color: '#339CFF', bg: 'rgba(51,156,255,.11)' },
      habit: { icon: '🧠', zh: '习惯', en: 'Habit', color: '#7C6AE6', bg: 'rgba(124,106,230,.11)' },
      agent: { icon: '🤖', zh: '助手', en: 'Agent', color: '#339CFF', bg: 'rgba(51,156,255,.11)' },
      note: { icon: '📌', zh: '备注', en: 'Note', color: '#8A94A6', bg: 'rgba(138,148,166,.13)' },
    }
    function dzgCardText(value, max = 800) {
      if (Array.isArray(value)) return value.map((v) => dzgCardText(v, max)).filter(Boolean).join(' · ')
      if (value == null) return ''
      return String(value).replace(/```/g, '｀｀｀').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    }
    const CARD_ACTION_STATUSES = ['todo', 'doing', 'waiting', 'review', 'paused', 'done']
    function parseDzgCard(raw) {
      let o
      try { o = JSON.parse(String(raw || '').trim()) } catch { return null }
      if (!o || typeof o !== 'object' || Array.isArray(o)) return null
      const rawKind = String(o.kind || '').toLowerCase()
      const kind = Object.prototype.hasOwnProperty.call(CARD_KINDS, rawKind) ? rawKind : 'note'
      const taskId = dzgCardText(o.taskId, 160)
      const title = dzgCardText(o.title, 140)
      const meta = dzgCardText(o.meta, 100)
      const body = dzgCardText(o.body, 600)
      const next = dzgCardText(o.next, 240)
      const rawActions = Array.isArray(o.actions) ? o.actions : (typeof o.actions === 'string' && o.actions.trim() ? [o.actions] : [])
      const actions = rawActions.map((x) => {
        if (x && typeof x === 'object' && !Array.isArray(x)) {
          const label = dzgCardText(x.label, 120)
          const status = String(x.status || '').trim()
          if (!label || !CARD_ACTION_STATUSES.includes(status)) return null
          return { label, status, nextStep: dzgCardText(x.nextStep, 240), resultSummary: dzgCardText(x.resultSummary, 240), actionable: true }
        }
        const label = dzgCardText(x, 120)
        return label ? { label, status: '', nextStep: '', resultSummary: '', actionable: false } : null
      }).filter(Boolean).slice(0, 4)
      if (!title && !body) return null
      return { kind, taskId, title, meta, body, next, actions }
    }
    function DzgCardFence({ code, children, streaming }) {
      const card = parseDzgCard(code)
      const [actionState, setActionState] = useState({ pendingIndex: -1, appliedIndex: -1, appliedStatus: '', error: '' })
      const pendingRef = useRef(false)
      const mountedRef = useRef(true)
      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])
      useEffect(() => {
        pendingRef.current = false
        setActionState({ pendingIndex: -1, appliedIndex: -1, appliedStatus: '', error: '' })
      }, [card?.taskId || ''])
      if (!card) return children != null ? children : null
      const tone = CARD_KINDS[card.kind] || CARD_KINDS.note
      const updateTask = (action, index) => {
        if (pendingRef.current || actionState.appliedIndex >= 0 || !action.actionable) return
        if (!card.taskId) {
          if (mountedRef.current) setActionState((prev) => ({ ...prev, pendingIndex: -1, error: T('这张卡片缺少任务 id，无法直接改任务状态', 'This card has no task id, so it cannot update a task') }))
          return
        }
        const conn = ctxRef && typeof ctxRef.get === 'function' ? ctxRef.get('connection') : undefined
        if (!conn || !conn.rpc || typeof conn.rpc.call !== 'function') {
          if (mountedRef.current) setActionState((prev) => ({ ...prev, pendingIndex: -1, error: T('宿主连接不可用，请刷新后再试', 'Host connection unavailable; please refresh and retry') }))
          return
        }
        pendingRef.current = true
        setActionState({ pendingIndex: index, appliedIndex: -1, appliedStatus: '', error: '' })
        Promise.resolve().then(() => conn.rpc.call('/api', 'dazongguan', {
          endpoint: 'tasks.cardAction', taskId: card.taskId, label: action.label, status: action.status,
          nextStep: action.nextStep || '', resultSummary: action.resultSummary || '',
        }, undefined)).then((result) => {
          if (!result || result.ok !== true) throw new Error((result && result.error && result.error.message) || T('更新任务失败', 'Task update failed'))
          pendingRef.current = false
          const value = result.value || {}
          if (mountedRef.current) setActionState({ pendingIndex: -1, appliedIndex: index, appliedStatus: String(value.status || action.status), error: '' })
        }).catch((e) => {
          pendingRef.current = false
          const raw = String(e && e.message ? e.message : e || '').trim().slice(0, 140)
          if (mountedRef.current) setActionState({ pendingIndex: -1, appliedIndex: -1, appliedStatus: '', error: T('更新失败：', 'Update failed: ') + (raw || T('请重试', 'please try again')) })
        })
      }
      const statusText = (s) => ({ todo: T('待办', 'To do'), doing: T('进行中', 'In progress'), waiting: T('等待中', 'Waiting'), review: T('待验收', 'In review'), paused: T('已暂停', 'Paused'), done: T('已完成', 'Done') }[s] || s)
      const clickable = card.actions.some((a) => a.actionable)
      const actionDisabled = !!streaming || !card.taskId || actionState.pendingIndex >= 0 || actionState.appliedIndex >= 0
      return h('div', {
        className: 'dzg-chat-card',
        'data-kind': card.kind,
        style: {
          margin: '8px 0', padding: '11px 13px', borderRadius: 12,
          border: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))',
          borderLeft: '3px solid ' + tone.color,
          background: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2))',
          color: 'var(--dsw-alias-label-primary)',
          boxShadow: '0 1px 2px rgba(15,23,42,.05)',
          display: 'flex', flexDirection: 'column', gap: 6,
          lineHeight: 1.6, maxWidth: '100%', boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        h('span', {
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 650,
            lineHeight: 1.4, padding: '2px 8px', borderRadius: 999, color: tone.color, background: tone.bg, whiteSpace: 'nowrap',
          },
        }, tone.icon + ' ' + T(tone.zh, tone.en)),
        card.title ? h('span', { style: { fontSize: 13.5, fontWeight: 700, color: 'var(--dsw-alias-label-primary)', minWidth: 0, overflowWrap: 'anywhere' } }, card.title) : null,
        card.meta ? h('span', { style: { marginLeft: 'auto', fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' } }, card.meta) : null),
      card.body ? h('div', { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' } }, card.body) : null,
      card.next ? h('div', { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' } }, '👉 ' + card.next) : null,
      card.actions.length ? h('div', { className: 'dzg-card-actions', style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 1 } },
        h('span', { style: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)' } }, clickable ? T('点击直接改任务状态：', 'Click to update task status: ') : T('建议回复：', 'Suggested reply: ')),
        ...card.actions.map((a, i) => {
          if (!a.actionable) {
            return h('span', { key: String(i), style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' } }, '“' + a.label + '”')
          }
          const pending = actionState.pendingIndex === i
          const applied = actionState.appliedIndex === i
          return h('button', {
            key: String(i),
            type: 'button',
            className: 'dzg-card-action',
            disabled: actionDisabled,
            title: actionDisabled
              ? (streaming ? T('回复生成中，请稍候再点', 'Reply is still streaming; please wait') : (!card.taskId ? T('卡片缺少任务 id，无法改任务状态', 'Card has no task id; cannot update task') : (actionState.appliedIndex >= 0 ? T('任务状态已更新', 'Task status updated') : T('正在更新任务状态…', 'Updating task status…'))))
              : T('点击直接更新任务状态，不发消息、不耗 token', 'Click to update task status directly; no message or tokens'),
            onClick: () => updateTask(a, i),
            style: {
              fontSize: 12, fontWeight: 600, lineHeight: 1.5, padding: '4px 10px', borderRadius: 8,
              background: tone.bg, color: 'var(--dsw-alias-label-primary)', border: '1px solid ' + tone.color + '55',
              cursor: actionDisabled ? (applied ? 'default' : 'not-allowed') : 'pointer',
              opacity: actionDisabled && !applied ? 0.62 : 1,
              fontFamily: 'inherit', textAlign: 'left', overflowWrap: 'anywhere',
            },
          }, pending ? T('更新中…', 'Updating…') : (applied ? '✓ ' + a.label : a.label))
        }),
        actionState.appliedIndex >= 0 ? h('span', { style: { fontSize: 11.5, color: tone.color, fontWeight: 600 } }, T('已更新任务：', 'Task updated: ') + statusText(actionState.appliedStatus)) : null,
        actionState.error ? h('div', { role: 'alert', style: { flexBasis: '100%', fontSize: 11.5, color: 'var(--dsw-alias-state-error-primary, #d9534f)' } }, actionState.error) : null) : null)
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
        try { ctx.slots.inject('conversation.chat.markdown.fence', () => ctx.slots.register({ name: 'conversation.chat.markdown.fence', id: 'dazongguan/card', key: 'dzg-card', order: 0 }, DzgCardFence)) }
        catch (e) { console.warn('[dsh-dazongguan] failed to register chat card: ' + ((e && e.message) || e)) }
      },
    }
  },
})
