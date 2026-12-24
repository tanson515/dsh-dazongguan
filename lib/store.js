// 大总管 local storage: settings, triggers (事件规则), events (收件箱/素材池),
// tasks (任务看板), profile, audit. Everything is local JSON under
// <DSH_HOME>/dazongguan by default. Writes are atomic.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export function defaultDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dazongguan')
}

export function defaultSettings() {
  return {
    enabled: true,
    intervalMinutes: 60,
    dailyLimit: 0, // 0 = unlimited
    quiet: { enabled: false, start: '23:00', end: '08:00' },
    llm: { enabled: true, dailyBudget: 0, provider: '', model: '' }, // dailyBudget 0 = unlimited; '' = DSH default
    interests: ['AI', '开源', '游戏', '数码'],
    sources: {
      hackerNews: true,
      session: true,
      rss: [],
      mail: {
        enabled: false,
        host: 'imap.qq.com',
        port: 993,
        secure: true,
        user: '',
        mailbox: 'INBOX',
        maxMessages: 20,
        lookbackDays: 3,
        keywords: ['发票', '账单', '会议', '邀请', '截止', '到期', '回复', '紧急', 'urgent', 'deadline'],
        readMode: 'headers', // headers | body
        smtpHost: '',
        smtpPort: 465,
        smtpSecure: true,
      },
      mailAccounts: [], // 额外邮箱账号（与 mail 同结构，另有 id / name）
      social: { weibo: false, zhihu: false, bilibili: false, reddit: false, x: false },
    },
    levels: { L0: 'auto', L1: 'auto', L2: 'auto', L3: 'confirm', L4: 'deny' }, // auto | confirm | deny
    channels: { inbox: true, sessionId: '', notifyWebhook: '', imWebhook: '', newSessionCwd: '', windowsToast: true },
    onboardingDone: false,
    analysisRange: '7d', // all | 7d | 14d | 30d
    defaultAction: 'A0', // A0..A4
    sync: { enabled: false, url: '', token: '', user: '', intervalMinutes: 5 },
    tasks: { stallDays: 3 }, // 任务看板巡检：多久没进展算卡住
  }
}

export function defaultTriggers() {
  // v3：插件不再抓取外部来源。E2 只是「唤醒大总管会话」（心跳巡检），由 agent 自己决定做什么。E1 每日晨巡已删（与 E2 重复）。
  return [
    { id: 'E2', name: '心跳巡检', kind: 'schedule', schedule: { type: 'interval', minutes: 60 }, params: { patrol: true }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 0 },
    { id: 'E5', name: '行为洞察', kind: 'session', schedule: { type: 'interval', minutes: 360 }, params: { analyze: true }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 0 },
    { id: 'E6', name: '会话卡在等确认', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'pending' }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 0 },
    { id: 'E7', name: '任务完成/失败', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'jobs' }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 0 },
    { id: 'E9', name: '任务看板巡检', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'board' }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 0 },
  ]
}

const ACTIONS = ['A0', 'A1', 'A2', 'A3', 'A4']
const LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4']

function num(v, fallback, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function strList(v, fallback) {
  if (!Array.isArray(v)) return fallback
  const out = []
  for (const x of v) {
    const s = String(x ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out.slice(0, 200)
}

function hhmm(v, fallback) {
  const s = String(v ?? '').trim()
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : fallback
}

export function sanitizeSettings(input) {
  const d = defaultSettings()
  const x = input && typeof input === 'object' ? input : {}
  const quiet = x.quiet && typeof x.quiet === 'object' ? x.quiet : {}
  const llm = x.llm && typeof x.llm === 'object' ? x.llm : {}
  const src = x.sources && typeof x.sources === 'object' ? x.sources : {}
  const mail = src.mail && typeof src.mail === 'object' ? src.mail : {}
  const mailDefaults = d.sources.mail
  const sanitizeMail = (m, defaultEnabled) => ({
    enabled: defaultEnabled ? m.enabled === true : m.enabled !== false,
    host: String(m.host ?? mailDefaults.host).trim() || mailDefaults.host,
    port: num(m.port, mailDefaults.port, 1, 65535),
    secure: m.secure !== false,
    user: String(m.user ?? '').trim(),
    mailbox: String(m.mailbox ?? mailDefaults.mailbox).trim() || mailDefaults.mailbox,
    maxMessages: num(m.maxMessages, mailDefaults.maxMessages, 1, 200),
    lookbackDays: num(m.lookbackDays, mailDefaults.lookbackDays, 1, 60),
    keywords: strList(m.keywords, mailDefaults.keywords),
    readMode: m.readMode === 'body' ? 'body' : 'headers',
    smtpHost: String(m.smtpHost ?? '').trim(),
    smtpPort: num(m.smtpPort, 465, 1, 65535),
    smtpSecure: m.smtpSecure !== false,
  })
  const mailAccounts = []
  if (Array.isArray(src.mailAccounts)) {
    for (const a of src.mailAccounts.slice(0, 10)) {
      if (!a || typeof a !== 'object') continue
      const id = String(a.id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)
      if (!id) continue
      mailAccounts.push({ id, name: String(a.name ?? '').trim() || id, ...sanitizeMail(a, false) })
    }
  }
  const social = src.social && typeof src.social === 'object' ? src.social : {}
  const levels = x.levels && typeof x.levels === 'object' ? x.levels : {}
  const ch = x.channels && typeof x.channels === 'object' ? x.channels : {}
  const sync = x.sync && typeof x.sync === 'object' ? x.sync : {}
  const feeds = []
  if (Array.isArray(src.rss)) {
    for (const f of src.rss) {
      const url = typeof f === 'string' ? f.trim() : String(f?.url ?? '').trim()
      if (url && !feeds.some((e) => e.url === url)) feeds.push({ url, name: typeof f === 'object' ? String(f?.name ?? '') : '' })
    }
  }
  const outLevels = {}
  for (const k of LEVELS) outLevels[k] = ['auto', 'confirm', 'deny'].includes(levels[k]) ? levels[k] : d.levels[k]
  return {
    enabled: x.enabled !== false,
    intervalMinutes: num(x.intervalMinutes, d.intervalMinutes, 5, 24 * 60),
    dailyLimit: num(x.dailyLimit, d.dailyLimit, 0, 100000),
    quiet: { enabled: quiet.enabled === true, start: hhmm(quiet.start, d.quiet.start), end: hhmm(quiet.end, d.quiet.end) },
    llm: {
      enabled: llm.enabled !== false,
      dailyBudget: num(llm.dailyBudget, d.llm.dailyBudget, 0, 1e12),
      provider: String(llm.provider ?? '').trim(),
      model: String(llm.model ?? '').trim(),
    },
    interests: strList(x.interests, d.interests),
    sources: {
      hackerNews: src.hackerNews !== false,
      session: src.session !== false,
      rss: feeds.slice(0, 50),
      mail: {
        ...sanitizeMail(mail, true),
      },
      mailAccounts,
      social: {
        weibo: social.weibo === true,
        zhihu: social.zhihu === true,
        bilibili: social.bilibili === true,
        reddit: social.reddit === true,
        x: social.x === true,
      },
    },
    levels: outLevels,
    channels: {
      inbox: ch.inbox !== false,
      sessionId: String(ch.sessionId ?? '').trim(),
      notifyWebhook: String(ch.notifyWebhook ?? '').trim(),
      imWebhook: String(ch.imWebhook ?? '').trim(),
      newSessionCwd: String(ch.newSessionCwd ?? '').trim(),
      windowsToast: ch.windowsToast !== false,
    },
    onboardingDone: x.onboardingDone === true,
    analysisRange: ['all', '7d', '14d', '30d'].includes(x.analysisRange) ? x.analysisRange : '7d',
    defaultAction: ACTIONS.includes(x.defaultAction) ? x.defaultAction : 'A0',
    sync: {
      enabled: sync.enabled === true,
      url: String(sync.url ?? '').trim(),
      token: String(sync.token ?? ''),
      user: String(sync.user ?? '').trim(),
      intervalMinutes: num(sync.intervalMinutes, 5, 1, 24 * 60),
    },
    tasks: { stallDays: num(x.tasks && x.tasks.stallDays, 3, 1, 30) },
  }
}

export function sanitizeTrigger(input, defaults = {}) {
  const x = input && typeof input === 'object' ? input : {}
  const kind = ['schedule', 'mail', 'rss', 'hn', 'session', 'task', 'watch', 'social'].includes(x.kind) ? x.kind : (defaults.kind || 'watch')
  const id = String(x.id || defaults.id || `T-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
  const schedule = x.schedule && typeof x.schedule === 'object' ? x.schedule : (defaults.schedule || null)
  const normSchedule = schedule && schedule.type
    ? (schedule.type === 'daily' ? { type: 'daily', time: hhmm(schedule.time, '09:00') } : schedule.type === 'interval' ? { type: 'interval', minutes: num(schedule.minutes, 60, 1, 60 * 24 * 30) } : null)
    : null
  return {
    id,
    name: String(x.name || defaults.name || '自定义事件').slice(0, 80),
    kind,
    params: x.params && typeof x.params === 'object' ? x.params : (defaults.params || {}),
    schedule: normSchedule,
    action: ACTIONS.includes(x.action) ? x.action : (defaults.action || 'A0'),
    level: LEVELS.includes(x.level) ? x.level : (defaults.level || 'L1'),
    enabled: x.enabled !== undefined ? x.enabled === true : (defaults.enabled !== undefined ? defaults.enabled : true),
    builtin: defaults.builtin === true ? true : x.builtin === true,
    cooldownMinutes: num(x.cooldownMinutes, defaults.cooldownMinutes ?? 0, 0, 60 * 24 * 30),
    expiresAt: Number(x.expiresAt) || 0,
    createdAt: Number(x.createdAt) || defaults.createdAt || Date.now(),
    updatedAt: Date.now(),
  }
}

export function inQuietHours(date, quiet) {
  if (!quiet || quiet.enabled !== true) return false
  const m = date.getHours() * 60 + date.getMinutes()
  const [sh, sm] = String(quiet.start || '23:00').split(':').map(Number)
  const [eh, em] = String(quiet.end || '08:00').split(':').map(Number)
  const s = sh * 60 + sm
  const e = eh * 60 + em
  if (!Number.isFinite(s) || !Number.isFinite(e) || s === e) return false
  return s < e ? m >= s && m < e : m >= s || m < e
}

export function localDateString(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (e) {
    // 损坏不再静默覆盖：留一份 .corrupt-<ts> 备份，随后返回 fallback（调用方降级读写仍可能覆盖原文件，但证据保住了）
    try { if (e?.code !== 'ENOENT' && fs.existsSync(file) && fs.statSync(file).size > 0) fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`) } catch { /* ignore */ }
    return fallback
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true })
  const files = {
    settings: path.join(dataDir, 'settings.json'),
    triggers: path.join(dataDir, 'triggers.json'),
    events: path.join(dataDir, 'events.json'),
    tasks: path.join(dataDir, 'tasks.json'),
    profile: path.join(dataDir, 'profile.json'),
    state: path.join(dataDir, 'state.json'),
    digests: path.join(dataDir, 'digests.json'),
    ledger: path.join(dataDir, 'ledger.json'),
    habits: path.join(dataDir, 'habits.json'),
    dossiers: path.join(dataDir, 'dossiers.json'),
    dossierDir: path.join(dataDir, 'dossiers'),
    audit: path.join(dataDir, 'audit.jsonl'),
  }

  const loadSettings = () => sanitizeSettings(readJson(files.settings, {}))
  const saveSettings = (patch) => {
    const cur = loadSettings()
    const p = patch && typeof patch === 'object' ? patch : {}
    const merged = {
      ...cur,
      ...p,
      quiet: { ...cur.quiet, ...(p.quiet && typeof p.quiet === 'object' ? p.quiet : {}) },
      llm: { ...cur.llm, ...(p.llm && typeof p.llm === 'object' ? p.llm : {}) },
      sources: {
        ...cur.sources,
        ...(p.sources && typeof p.sources === 'object' ? p.sources : {}),
        mail: { ...cur.sources.mail, ...(p.sources?.mail && typeof p.sources.mail === 'object' ? p.sources.mail : {}) },
        social: { ...cur.sources.social, ...(p.sources?.social && typeof p.sources.social === 'object' ? p.sources.social : {}) },
      },
      levels: { ...cur.levels, ...(p.levels && typeof p.levels === 'object' ? p.levels : {}) },
      channels: { ...cur.channels, ...(p.channels && typeof p.channels === 'object' ? p.channels : {}) },
      sync: { ...cur.sync, ...(p.sync && typeof p.sync === 'object' ? p.sync : {}) },
    }
    const next = sanitizeSettings(merged)
    writeJson(files.settings, next)
    return next
  }

  function loadTriggers() {
    const raw = readJson(files.triggers, null)
    if (Array.isArray(raw)) return raw
    const defs = defaultTriggers()
    writeJson(files.triggers, defs)
    return defs
  }
  const saveTriggers = (list) => writeJson(files.triggers, list)
  function upsertTrigger(input) {
    const list = loadTriggers()
    const i = list.findIndex((t) => t.id === input.id)
    if (i >= 0) list[i] = { ...list[i], ...input, updatedAt: Date.now() }
    else list.push(sanitizeTrigger(input))
    saveTriggers(list)
    return list.find((t) => t.id === input.id)
  }
  function removeTrigger(id) {
    const list = loadTriggers().filter((t) => t.id !== id)
    saveTriggers(list)
    return true
  }

  const loadEvents = () => { const v = readJson(files.events, []); return Array.isArray(v) ? v : [] }
  const loadEvent = (id) => loadEvents().find((x) => x.id === id) || null
  const saveEvents = (list) => writeJson(files.events, list.slice(0, 5000))
  function addEvent(ev) {
    const list = loadEvents()
    if (list.some((x) => x.id === ev.id)) return false
    list.unshift(ev)
    saveEvents(list)
    return true
  }
  function updateEvent(id, patch) {
    const list = loadEvents()
    const i = list.findIndex((x) => x.id === id)
    if (i < 0) return null
    list[i] = { ...list[i], ...patch, updatedAt: Date.now() }
    saveEvents(list)
    return list[i]
  }
  function removeEvent(id) {
    const list = loadEvents().filter((x) => x.id !== id)
    saveEvents(list)
    return true
  }

  const loadTasks = () => { const v = readJson(files.tasks, []); return Array.isArray(v) ? v : [] }
  const saveTasks = (list) => writeJson(files.tasks, list)
  function upsertTask(task) {
    const list = loadTasks()
    const i = list.findIndex((t) => t.id === task.id)
    if (i >= 0) list[i] = { ...list[i], ...task, updatedAt: Date.now() }
    else list.push({ createdAt: Date.now(), updatedAt: Date.now(), ...task })
    saveTasks(list)
    return list.find((t) => t.id === task.id)
  }
  function removeTask(id) {
    saveTasks(loadTasks().filter((t) => t.id !== id))
    return true
  }

  const loadProfile = () => readJson(files.profile, { interests: [], topics: [], habits: [], feedback: {} })
  const saveProfile = (p) => writeJson(files.profile, p || {})

  function loadState() {
    const s = readJson(files.state, {})
    return {
      ...s, // 保留未知/新字段，避免白名单把 stallRemindedAt、skippedCandidates 等悄悄丢掉
      lastRunAt: Number(s.lastRunAt) || 0,
      lastRunSummary: typeof s.lastRunSummary === 'string' ? s.lastRunSummary : '',
      lastRunOk: s.lastRunOk !== false,
      sourceErrors: s.sourceErrors && typeof s.sourceErrors === 'object' ? s.sourceErrors : {},
      triggerLastRun: s.triggerLastRun && typeof s.triggerLastRun === 'object' ? s.triggerLastRun : {},
      sentDate: typeof s.sentDate === 'string' ? s.sentDate : '',
      sentCount: Number(s.sentCount) || 0,
      lastDigestAt: Number(s.lastDigestAt) || 0,
      llmDate: typeof s.llmDate === 'string' ? s.llmDate : '',
      llmTokensToday: Number(s.llmTokensToday) || 0,
      llmTotalTokens: Number(s.llmTotalTokens) || 0,
      seenTasks: s.seenTasks && typeof s.seenTasks === 'object' ? s.seenTasks : {},
      trackedSessions: s.trackedSessions && typeof s.trackedSessions === 'object' ? s.trackedSessions : {},
      lastSyncAt: Number(s.lastSyncAt) || 0,
      ownerSessionTryAt: Number(s.ownerSessionTryAt) || 0,
      previousOwnerSessions: Array.isArray(s.previousOwnerSessions) ? s.previousOwnerSessions : [],
      lastTaskReport: s.lastTaskReport && typeof s.lastTaskReport === 'object' ? s.lastTaskReport : {},
      lastTaskReportAt: Number(s.lastTaskReportAt) || 0,
      stallRemindedAt: Number(s.stallRemindedAt) || 0,
      skippedCandidates: s.skippedCandidates && typeof s.skippedCandidates === 'object' ? s.skippedCandidates : {},
    }
  }
  const saveState = (s) => writeJson(files.state, s)

  const loadDigests = () => { const v = readJson(files.digests, []); return Array.isArray(v) ? v : [] }
  function addDigest(d) {
    const list = loadDigests()
    list.unshift(d)
    writeJson(files.digests, list.slice(0, 50))
  }

  function appendAudit(entry) {
    try {
      fs.mkdirSync(path.dirname(files.audit), { recursive: true })
      fs.appendFileSync(files.audit, JSON.stringify({ ts: Date.now(), ...entry }) + '\n', 'utf8')
    } catch { /* audit must never break the engine */ }
  }
  function loadAudit(limit = 100) {
    try {
      const lines = fs.readFileSync(files.audit, 'utf8').split('\n').filter(Boolean)
      return lines.slice(-limit).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean).reverse()
    } catch { return [] }
  }

  const loadLedger = () => { const v = readJson(files.ledger, null); return v && typeof v === 'object' ? v : { generatedAt: 0, items: [], sessions: {} } }
  const saveLedger = (l) => writeJson(files.ledger, l || {})
  const loadHabits = () => { const v = readJson(files.habits, null); return v && typeof v === 'object' ? v : { updatedAt: 0, habits: [], history: [] } }
  const saveHabits = (h) => writeJson(files.habits, h || { updatedAt: 0, habits: [], history: [] })
  const loadDossiers = () => { const v = readJson(files.dossiers, null); return v && typeof v === 'object' && !Array.isArray(v) ? v : {} }
  const saveDossiers = (d) => writeJson(files.dossiers, d || {})

  return {
    dataDir, files,
    loadSettings, saveSettings,
    loadTriggers, saveTriggers, upsertTrigger, removeTrigger,
    loadEvents, loadEvent, saveEvents, addEvent, updateEvent, removeEvent,
    loadTasks, saveTasks, upsertTask, removeTask,
    loadProfile, saveProfile,
    loadState, saveState,
    loadDigests, addDigest,
    loadLedger, saveLedger,
    loadHabits, saveHabits,
    loadDossiers, saveDossiers,
    appendAudit, loadAudit,
  }
}
