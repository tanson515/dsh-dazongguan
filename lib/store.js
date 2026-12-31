// 大总管 local storage: settings, triggers (事件规则), events (收件箱/素材池),
// tasks (任务看板), profile, audit. Everything is local JSON under
// <DSH_HOME>/dazongguan by default. Writes are atomic.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import os from 'node:os'
import { defaultBackupSettings, sanitizeBackupSettings } from './backup.js'
import { normalizeOwnerLifecycleState } from './owner-lifecycle-state.js'
import { defaultExperienceSettings, sanitizeExperienceSettings, defaultExperienceState } from './experience.js'

export function defaultDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dazongguan')
}

export function defaultSettings() {
  return {
    enabled: true,
    llm: { enabled: true, dailyBudget: 0, provider: '', model: '' }, // dailyBudget 0 = unlimited; '' = DSH default
    sources: { session: true }, // v3：外部抓取类来源已下线；只保留了解你会话扫描开关
    levels: { L0: 'auto', L1: 'auto', L2: 'auto', L3: 'confirm', L4: 'deny' }, // auto | confirm | deny
    channels: { sessionId: '', notifyWebhook: '', imWebhook: '', newSessionCwd: '', windowsToast: true },
    onboardingDone: false,
    onboardingStage: 'welcome', // welcome → learning（首次「了解你」进行中）→ ready
    analysisRange: '7d', // all | 7d | 14d | 30d
    sync: { enabled: false, url: '', token: '', user: '', intervalMinutes: 5 },
    tasks: { stallDays: 3, defaultAdvancePolicy: 'manual' }, // 任务看板巡检：多久没进展算卡住；新任务默认等用户手动推进（auto/manual/observe）
    discovery: { enabled: true, hours: 24, mode: 'ask' }, // 找「值得做」：默认每天一次；默认先提一嘴（ask），可配 research 主动调研 / do 主动做
    backup: defaultBackupSettings(), // Agent 核心数据备份：默认关闭；开启后立即全量，此后每天增量
    experience: defaultExperienceSettings(), // 经验学习：内部私有数据之外的 shared-memory 共享工作法经验
    maintenance: { enabled: true, at: '04:00', insight: true, experience: true, discovery: true }, // 每晚维护：E5 了解你 + 经验复盘 + 主动建议评审
    // 了解你夜间归并：shadow=只读影子（默认，新逻辑只写 ledger.sessionScopedShadow / 审计，不改看板）；on=会话级归并生效；off=旧按目录归并（回退用）
    insight: { sessionScopedMerge: 'shadow' },
    // 省 token 智能心跳：自动 E2 先走确定性硬门控，无硬待办时由小上下文巡检工人判断是否唤醒主会话；false=旧行为（每小时完整唤醒）
    heartbeat: { smart: true },
  }
}

export function defaultTriggers() {
  // v3：插件不再抓取外部来源。E2 只是「唤醒大总管会话」（心跳巡检），由 agent 自己决定做什么。
  // 2026-12-27 合并：E6/E7/E9 合并为一个任务与会话巡检；原 E5 了解你改由每晚维护调度（不再作为独立触发器）。
  return [
    { id: 'E2', name: '心跳巡检', kind: 'schedule', schedule: { type: 'interval', minutes: 60 }, params: { patrol: true }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 60 },
    { id: 'E6', name: '任务与会话巡检', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'all', checks: { discovery: true, pending: true, jobs: true, board: true, progress: true } }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 5 },
  ]
}

export function defaultMaintenanceSettings() {
  return { enabled: true, at: '04:00', insight: true, experience: true, discovery: true }
}

export function sanitizeMaintenanceSettings(input) {
  const d = defaultMaintenanceSettings()
  const x = input && typeof input === 'object' ? input : {}
  const at = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(x.at ?? '')) ? String(x.at) : d.at
  return {
    enabled: x.enabled !== false,
    at,
    insight: x.insight !== false,
    experience: x.experience !== false,
    discovery: x.discovery !== false,
  }
}

export function defaultMaintenanceState() {
  return { date: '', status: 'idle', startedAt: 0, finishedAt: 0, stages: {}, error: '', attempts: 0, nextRetryAt: 0 }
}

const ACTIONS = ['A0', 'A1', 'A2', 'A3', 'A4']
const LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4']

function num(v, fallback, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function hhmm(v, fallback) {
  const s = String(v ?? '').trim()
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : fallback
}

export function sanitizeSettings(input) {
  const d = defaultSettings()
  const x = input && typeof input === 'object' ? input : {}
  const llm = x.llm && typeof x.llm === 'object' ? x.llm : {}
  const src = x.sources && typeof x.sources === 'object' ? x.sources : {}
  const levels = x.levels && typeof x.levels === 'object' ? x.levels : {}
  const ch = x.channels && typeof x.channels === 'object' ? x.channels : {}
  const sync = x.sync && typeof x.sync === 'object' ? x.sync : {}
  const tasks = x.tasks && typeof x.tasks === 'object' ? x.tasks : {}
  const discovery = x.discovery && typeof x.discovery === 'object' ? x.discovery : {}
  const insight = x.insight && typeof x.insight === 'object' ? x.insight : {}
  const backup = x.backup && typeof x.backup === 'object' ? x.backup : {}
  const outLevels = {}
  for (const k of LEVELS) outLevels[k] = ['auto', 'confirm', 'deny'].includes(levels[k]) ? levels[k] : d.levels[k]
  const onboardingStage = ['learning', 'ready'].includes(x.onboardingStage)
    ? x.onboardingStage
    : (x.onboardingDone === true ? 'ready' : 'welcome')
  return {
    enabled: x.enabled !== false,
    llm: {
      enabled: llm.enabled !== false,
      dailyBudget: num(llm.dailyBudget, d.llm.dailyBudget, 0, 1e12),
      provider: String(llm.provider ?? '').trim(),
      model: String(llm.model ?? '').trim(),
    },
    sources: { session: src.session !== false },
    levels: outLevels,
    channels: {
      sessionId: String(ch.sessionId ?? '').trim(),
      notifyWebhook: String(ch.notifyWebhook ?? '').trim(),
      imWebhook: String(ch.imWebhook ?? '').trim(),
      newSessionCwd: String(ch.newSessionCwd ?? '').trim(),
      windowsToast: ch.windowsToast !== false,
    },
    onboardingDone: onboardingStage !== 'welcome',
    onboardingStage,
    analysisRange: ['all', '7d', '14d', '30d'].includes(x.analysisRange) ? x.analysisRange : d.analysisRange,
    sync: {
      enabled: sync.enabled === true,
      url: String(sync.url ?? '').trim().replace(/\/+$/, ''),
      token: String(sync.token ?? '').trim(),
      user: String(sync.user ?? '').trim(),
      intervalMinutes: num(sync.intervalMinutes, d.sync.intervalMinutes, 1, 24 * 60),
    },
    tasks: {
      stallDays: num(tasks.stallDays, d.tasks.stallDays, 1, 30),
      defaultAdvancePolicy: ['auto', 'manual', 'observe'].includes(tasks.defaultAdvancePolicy) ? tasks.defaultAdvancePolicy : d.tasks.defaultAdvancePolicy,
    },
    discovery: { enabled: discovery.enabled !== false, hours: num(discovery.hours, d.discovery.hours, 1, 24 * 30), mode: ['ask', 'research', 'do'].includes(discovery.mode) ? discovery.mode : d.discovery.mode },
    backup: sanitizeBackupSettings(backup, d.backup),
    experience: sanitizeExperienceSettings(x.experience),
    maintenance: sanitizeMaintenanceSettings(x.maintenance),
    insight: { sessionScopedMerge: ['off', 'shadow', 'on'].includes(insight.sessionScopedMerge) ? insight.sessionScopedMerge : d.insight.sessionScopedMerge },
    heartbeat: { smart: !(x.heartbeat && x.heartbeat.smart === false) },
  }
}

// 旧安装只存了 onboardingDone（没有 onboardingStage）：true 视为 ready，不迫使老用户重新了解你。
export function onboardingStageOf(settings) {
  const s = settings && typeof settings === 'object' ? settings : {}
  if (s.onboardingStage === 'learning' || s.onboardingStage === 'ready') return s.onboardingStage
  return s.onboardingDone === true ? 'ready' : 'welcome'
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

export function localDateString(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

function readJson(file, fallback) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch { return fallback } // 不存在/不可读：不备份
  try { return JSON.parse(raw) } catch {
    // 损坏不再静默覆盖：按内容哈希只留一份 .corrupt-<hash> 备份（重复读取同一份坏文件不会每 30s 刷一个新备份）
    try {
      if (raw.length > 0) {
        const h = createHash('sha1').update(raw).digest('hex').slice(0, 12)
        const bak = `${file}.corrupt-${h}`
        if (!fs.existsSync(bak)) fs.copyFileSync(file, bak)
      }
    } catch { /* ignore */ }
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
    ledger: path.join(dataDir, 'ledger.json'),
    habits: path.join(dataDir, 'habits.json'),
    dossiers: path.join(dataDir, 'dossiers.json'),
    dossierDir: path.join(dataDir, 'dossiers'),
    watches: path.join(dataDir, 'watches.json'),
    suggestions: path.join(dataDir, 'suggestions.json'),
    runtime: path.join(dataDir, 'task-runtime.json'),
    experience: path.join(dataDir, 'experience.json'),
    maintenance: path.join(dataDir, 'maintenance.json'),
    audit: path.join(dataDir, 'audit.jsonl'),
  }

  const loadSettings = () => sanitizeSettings(readJson(files.settings, {}))
  const saveSettings = (patch) => {
    const cur = loadSettings()
    const p = patch && typeof patch === 'object' ? patch : {}
    const merged = {
      ...cur,
      ...p,
      llm: { ...cur.llm, ...(p.llm && typeof p.llm === 'object' ? p.llm : {}) },
      sources: { ...cur.sources, ...(p.sources && typeof p.sources === 'object' ? p.sources : {}) },
      levels: { ...cur.levels, ...(p.levels && typeof p.levels === 'object' ? p.levels : {}) },
      channels: { ...cur.channels, ...(p.channels && typeof p.channels === 'object' ? p.channels : {}) },
      sync: { ...cur.sync, ...(p.sync && typeof p.sync === 'object' ? p.sync : {}) },
      tasks: { ...cur.tasks, ...(p.tasks && typeof p.tasks === 'object' ? p.tasks : {}) },
      discovery: { ...cur.discovery, ...(p.discovery && typeof p.discovery === 'object' ? p.discovery : {}) },
      backup: { ...cur.backup, ...(p.backup && typeof p.backup === 'object' ? p.backup : {}) },
      experience: { ...cur.experience, ...(p.experience && typeof p.experience === 'object' ? p.experience : {}) },
      maintenance: { ...cur.maintenance, ...(p.maintenance && typeof p.maintenance === 'object' ? p.maintenance : {}) },
      insight: { ...cur.insight, ...(p.insight && typeof p.insight === 'object' ? p.insight : {}) },
    }
    const next = sanitizeSettings(merged)
    writeJson(files.settings, next)
    return next
  }

  function loadTriggers() {
    const raw = readJson(files.triggers, null)
    if (Array.isArray(raw)) {
      const list = migrateLegacyTriggers(raw)
      // 旧版合并后的 E6 没有 progress 子项：补默认开启；已有显式值保留。
      let changed = false
      const next = list.map((t) => {
        if (!t || t.id !== 'E6' || t.params?.watch !== 'all') return t
        const checks = t.params?.checks && typeof t.params.checks === 'object' ? t.params.checks : { pending: true, jobs: true, board: true }
        if (Object.prototype.hasOwnProperty.call(checks, 'progress') && Object.prototype.hasOwnProperty.call(checks, 'discovery')) return t
        changed = true
        return { ...t, params: { ...(t.params || {}), checks: { ...checks, progress: checks.progress !== false, discovery: checks.discovery !== false } } }
      })
      if (changed) writeJson(files.triggers, next)
      return next
    }
    const defs = defaultTriggers()
    writeJson(files.triggers, defs)
    return defs
  }
  function migrateLegacyTriggers(raw) {
    const legacy = raw.some((t) => t && (t.id === 'E5' || t.id === 'E7' || t.id === 'E9' || (t.id === 'E6' && t.params?.watch !== 'all')))
    if (!legacy) return raw
    const defs = defaultTriggers()
    const e2old = raw.find((t) => t && t.id === 'E2')
    const e6old = raw.find((t) => t && t.id === 'E6')
    const e7old = raw.find((t) => t && t.id === 'E7')
    const e9old = raw.find((t) => t && t.id === 'E9')
    const e5old = raw.find((t) => t && t.id === 'E5')
    const e2 = { ...(defs.find((t) => t.id === 'E2')), ...(e2old || {}) }
    const checks = {
      discovery: true,
      pending: e6old ? e6old.enabled !== false : true,
      jobs: e7old ? e7old.enabled !== false : true,
      board: e9old ? e9old.enabled !== false : true,
      progress: true,
    }
    const defE6 = defs.find((t) => t.id === 'E6')
    const mergedE6 = {
      ...defE6,
      ...(e6old || {}),
      id: 'E6',
      name: '任务与会话巡检',
      kind: 'task',
      params: { ...(e6old?.params || {}), watch: 'all', checks },
      enabled: checks.discovery || checks.pending || checks.jobs || checks.board || checks.progress,
      schedule: { ...(e6old?.schedule || {}), type: 'interval', minutes: Number(e6old?.schedule?.minutes) || 5 },
    }
    const out = [e2, mergedE6, ...raw.filter((t) => t && !['E2', 'E5', 'E6', 'E7', 'E9'].includes(t.id))]
    try {
      const rawSettings = readJson(files.settings, null)
      if (e5old && rawSettings && typeof rawSettings === 'object' && !Object.prototype.hasOwnProperty.call(rawSettings, 'maintenance')) {
        const cur = loadSettings()
        saveSettings({ maintenance: { ...cur.maintenance, enabled: e5old.enabled !== false } })
      }
    } catch { /* migration setting best-effort */ }
    writeJson(files.triggers, out)
    return out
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
  // N15：运行时只更新内部探针字段时不能刷新 updatedAt；否则每次定时复查都会让任务看起来“本轮有变化/刚更新”。
  // 业务状态真正转换（paused→doing、验收失败重开等）才传 touch:true 并写真实变更时间。
  function patchTask(id, patch, opts = {}) {
    const list = loadTasks()
    const i = list.findIndex((t) => t.id === id)
    if (i < 0) return null
    const touch = opts.touch === true
    list[i] = { ...list[i], ...(patch && typeof patch === 'object' ? patch : {}) }
    if (touch) list[i].updatedAt = Number(opts.at) || Date.now()
    saveTasks(list)
    return list.find((t) => t.id === id)
  }
  function removeTask(id) {
    saveTasks(loadTasks().filter((t) => t.id !== id))
    return true
  }

  const loadProfile = () => readJson(files.profile, { interests: [], topics: [], habits: [], feedback: {} })
  const saveProfile = (p) => writeJson(files.profile, p || {})

  function loadState() {
    const s = readJson(files.state, {})
    const ownerState = normalizeOwnerLifecycleState(s)
    return {
      ...ownerState, // 保留未知/新字段；owner 生命周期字段由 owner-lifecycle-state.js 统一归一化/迁移
      lastRunAt: Number(s.lastRunAt) || 0,
      lastRunSummary: typeof s.lastRunSummary === 'string' ? s.lastRunSummary : '',
      lastRunOk: s.lastRunOk !== false,
      sourceErrors: s.sourceErrors && typeof s.sourceErrors === 'object' ? s.sourceErrors : {},
      triggerLastRun: s.triggerLastRun && typeof s.triggerLastRun === 'object' ? s.triggerLastRun : {},
      llmDate: typeof s.llmDate === 'string' ? s.llmDate : '',
      llmTokensToday: Number(s.llmTokensToday) || 0,
      llmTotalTokens: Number(s.llmTotalTokens) || 0,
      seenTasks: s.seenTasks && typeof s.seenTasks === 'object' ? s.seenTasks : {},
      trackedSessions: s.trackedSessions && typeof s.trackedSessions === 'object' ? s.trackedSessions : {},
      lastSyncAt: Number(s.lastSyncAt) || 0,
      lastSyncAttemptAt: Number(s.lastSyncAttemptAt) || 0,
      lastTaskReport: s.lastTaskReport && typeof s.lastTaskReport === 'object' ? s.lastTaskReport : {},
      lastTaskReportAt: Number(s.lastTaskReportAt) || 0,
      stallRemindedAt: Number(s.stallRemindedAt) || 0,
      skippedCandidates: s.skippedCandidates && typeof s.skippedCandidates === 'object' ? s.skippedCandidates : {},
    }
  }
  const saveState = (s) => writeJson(files.state, s)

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
  const loadWatches = () => { const v = readJson(files.watches, null); return v && typeof v === 'object' && Array.isArray(v.items) ? v : { version: 1, seeded: false, items: [] } }
  const saveWatches = (w) => writeJson(files.watches, w || { version: 1, seeded: false, items: [] })
  const loadSuggestions = () => { const v = readJson(files.suggestions, null); return v && typeof v === 'object' && Array.isArray(v.items) ? v : { version: 1, updatedAt: 0, lastRunAt: 0, lastRunStatus: '', lastOfferedDate: '', items: [] } }
  const saveSuggestions = (s) => writeJson(files.suggestions, s || { version: 1, updatedAt: 0, lastRunAt: 0, lastRunStatus: '', lastOfferedDate: '', items: [] })
  const loadRuntime = () => { const v = readJson(files.runtime, null); return v && typeof v === 'object' && Array.isArray(v.items) ? { version: 1, updatedAt: Number(v.updatedAt) || 0, items: v.items } : { version: 1, updatedAt: 0, items: [] } }
  const saveRuntime = (r) => writeJson(files.runtime, r && typeof r === 'object' && Array.isArray(r.items) ? { version: 1, updatedAt: Number(r.updatedAt) || Date.now(), items: r.items } : { version: 1, updatedAt: Date.now(), items: [] })
  const loadExperience = () => {
    const v = readJson(files.experience, null)
    return v && typeof v === 'object' ? { ...defaultExperienceState(), ...v } : defaultExperienceState()
  }
  const saveExperience = (e) => writeJson(files.experience, e || defaultExperienceState())
  const loadMaintenance = () => {
    const v = readJson(files.maintenance, null)
    return v && typeof v === 'object' ? { ...defaultMaintenanceState(), ...v, stages: v.stages && typeof v.stages === 'object' ? v.stages : {} } : defaultMaintenanceState()
  }
  const saveMaintenance = (m) => writeJson(files.maintenance, m || defaultMaintenanceState())

  return {
    dataDir, files,
    loadSettings, saveSettings,
    loadTriggers, saveTriggers, upsertTrigger, removeTrigger,
    loadEvents, loadEvent, saveEvents, addEvent, updateEvent, removeEvent,
    loadTasks, saveTasks, upsertTask, patchTask, removeTask,
    loadProfile, saveProfile,
    loadState, saveState,
    loadLedger, saveLedger,
    loadHabits, saveHabits,
    loadDossiers, saveDossiers,
    loadWatches, saveWatches,
    loadSuggestions, saveSuggestions,
    loadRuntime, saveRuntime,
    loadExperience, saveExperience,
    loadMaintenance, saveMaintenance,
    appendAudit, loadAudit,
  }
}
