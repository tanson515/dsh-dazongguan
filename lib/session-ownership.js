// 会话归属统一层（schema v2）：工作项必须用 sessionKeys 说明自己由哪些会话组成。
// 旧 items 没有会话键且无法从显式任务关联回填的，一律标 legacy+frozen，只读保留，不再参与归并/吸收新会话。
// progress / session-discovery / 了解你夜间同步共用同一套查询与回填逻辑。
export const OWNERSHIP_SCHEMA_VERSION = 2

function uniq(arr) { return [...new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || '').trim()).filter(Boolean))] }
function normStatus(s) { return s === 'done' || s === 'waiting' || s === 'continue' ? s : '' }
export function isTaskFrozen(task) { return !!task && (task.archived === true || task.status === 'done' || task.status === 'paused') }

export function taskSessionKeys(task, meta = {}) {
  const ids = uniq([task?.sessionId, ...(Array.isArray(task?.sessionIds) ? task.sessionIds : [])])
  const keys = new Set(uniq(task?.sessionKeys))
  for (const id of ids) {
    for (const [k, m] of Object.entries(meta || {})) {
      if (m && (String(m.id || '') === id || k === id)) keys.add(k)
    }
  }
  return [...keys]
}
export function taskSessionIds(task, meta = {}, keys = []) {
  const ids = new Set(uniq([task?.sessionId, ...(Array.isArray(task?.sessionIds) ? task.sessionIds : [])]))
  for (const k of keys) { const m = meta?.[k]; if (m?.id) ids.add(String(m.id)) }
  for (const k of keys) ids.add(String(k).replace(/^[^:]+:/, ''))
  return [...ids]
}

// 找与 item 关联的任务：优先 insightId；没有 insightId 的任务通过 sessionId/sessionIds/sessionKeys 交集认领。
export function findTaskForItem(item, tasks = []) {
  const list = Array.isArray(tasks) ? tasks : []
  if (!item) return null
  const direct = list.find((t) => t && t.insightId === item.id)
  if (direct) return direct
  const keys = new Set(Array.isArray(item.sessionKeys) ? item.sessionKeys : [])
  const ids = new Set([...(Array.isArray(item.sessionIds) ? item.sessionIds : []), ...[...keys].map((k) => String(k).replace(/^[^:]+:/, ''))])
  if (!keys.size && !ids.size) return null
  return list.find((t) => {
    if (!t) return false
    if (Array.isArray(t.sessionKeys) && t.sessionKeys.some((k) => keys.has(k))) return true
    if (t.sessionId && ids.has(String(t.sessionId))) return true
    if (Array.isArray(t.sessionIds) && t.sessionIds.some((id) => ids.has(String(id)))) return true
    return false
  }) || null
}

// 规范化 ledger.items/sessionOwner：迁移旧数据、按显式任务回填、冻结无依据旧项、消除归属冲突。
// 只增字段、不删除旧 items/tasks；所有数组都是新引用，不就地改传入对象。
export function normalizeSessionOwnership(ledger, tasks = [], now = Date.now()) {
  const base = ledger && typeof ledger === 'object' ? ledger : {}
  const meta = base.sessionMeta && typeof base.sessionMeta === 'object' ? base.sessionMeta : {}
  const taskList = Array.isArray(tasks) ? tasks.filter(Boolean) : []
  const tasksByInsight = new Map()
  for (const t of taskList) { if (t && t.insightId && !tasksByInsight.has(t.insightId)) tasksByInsight.set(t.insightId, t) }
  const oldOwner = base.sessionOwner && typeof base.sessionOwner === 'object' ? base.sessionOwner : {}
  const items = (Array.isArray(base.items) ? base.items : []).map((orig) => {
    const it = { ...orig }
    it.sessionKeys = uniq(orig.sessionKeys)
    it.sessionIds = uniq(orig.sessionIds)
    it.groups = Array.isArray(orig.groups) ? [...orig.groups] : []
    it.samples = Array.isArray(orig.samples) ? [...orig.samples] : []
    it.nextSteps = Array.isArray(orig.nextSteps) ? [...orig.nextSteps] : []
    it.agents = Array.isArray(orig.agents) ? [...orig.agents] : []
    it.roles = Array.isArray(orig.roles) ? [...orig.roles] : []
    let linked = tasksByInsight.get(it.id) || null
    // 从显式任务回填（只认任务确实带的 sessionId(s)/sessionKeys）
    if (linked) {
      const lk = taskSessionKeys(linked, meta)
      for (const k of lk) if (!it.sessionKeys.includes(k)) it.sessionKeys.push(k)
      for (const id of taskSessionIds(linked, meta, lk)) if (!it.sessionIds.includes(id)) it.sessionIds.push(id)
    }
    // 从已有 sessionOwner 回填（progress 已有归属）
    for (const [k, v] of Object.entries(oldOwner)) if (v === it.id && !it.sessionKeys.includes(k)) it.sessionKeys.push(k)
    // 已绑定会话但没 insightId 的活跃 progress 项：按会话关联找到对应任务（只用于冻结判定/补 sessionIds，不扩大会话集合）
    if (!linked && (it.sessionKeys.length || it.sessionIds.length)) linked = findTaskForItem(it, taskList)
    // 任务本身明确带关联但旧 item 尚未纳入：不改 item 的 keys（那是任务级归属，交给进度/发现），只对 insightId 一致的旧项回填
    for (const k of it.sessionKeys) { const m = meta[k]; if (m?.id && !it.sessionIds.includes(String(m.id))) it.sessionIds.push(String(m.id)) }
    it.origin = it.origin || (it.id && String(it.id).startsWith('wi:sess-') ? 'progress' : (it.legacy ? 'legacy' : 'insight'))
    if (it.sessionKeys.length) {
      it.legacy = false
      // 对应任务已 done/paused/归档的既有会话项冻结（不再自动改写/吸收）；没有任务的 progress 项不冻结
      it.frozen = linked ? isTaskFrozen(linked) : false
      it.sessionCount = Math.max(1, it.sessionKeys.length)
    } else {
      // 旧数据或无法证明归属的项：只读历史，不参与归并
      it.legacy = true
      it.frozen = true
      it.origin = 'legacy'
    }
    return it
  })
  // 归属冲突：尊重已有 sessionOwner（如 progress/任务显式绑定），后出现的 item 丢掉冲突键
  const owner = {}
  for (const it of items) {
    const keep = []
    for (const k of it.sessionKeys) {
      if (owner[k] && owner[k] !== it.id) continue
      // 已有 sessionOwner 明确指向另一个存在的工作项时，该归属优先（例如 progress 已绑定），当前项丢掉冲突键
      if (oldOwner[k] && oldOwner[k] !== it.id && items.some((x) => x.id === oldOwner[k])) continue
      owner[k] = it.id
      keep.push(k)
    }
    it.sessionKeys = keep
    if (it.sessionKeys.length) {
      const keepIds = uniq(it.sessionKeys.map((k) => meta[k]?.id || String(k).replace(/^[^:]+:/, '')))
      it.sessionIds = uniq([...it.sessionIds.filter((id) => keepIds.includes(String(id))), ...keepIds])
      it.sessionCount = Math.max(1, it.sessionKeys.length)
    } else {
      it.sessionIds = []
      if (!it.legacy) {
        // 原本有会话键但全被已有 owner 认领 → 标记 legacy 只读，不删除
        it.legacy = true; it.frozen = true; it.origin = 'legacy'
      }
    }
  }
  let changed = false
  const prevSchema = Number(base.schemaVersion) || 0
  if (prevSchema !== OWNERSHIP_SCHEMA_VERSION) changed = true
  if (JSON.stringify(base.sessionOwner || {}) !== JSON.stringify(owner)) changed = true
  // 只在有结构差异（旧数据没有新字段）时判 changed；一次性迁移完整完成后不再每轮写额外 updatedAt
  if (!changed) {
    const sample = base.items || []
    for (let i = 0; i < sample.length; i++) {
      const a = sample[i], b = items[i]
      if (!a || !b) { changed = true; break }
      if (a.sessionKeys === undefined || a.legacy === undefined || a.frozen === undefined || a.origin === undefined || a.sessionCount !== b.sessionCount) { changed = true; break }
    }
  }
  return {
    ledger: { ...base, schemaVersion: OWNERSHIP_SCHEMA_VERSION, items, sessionOwner: owner, ...(changed ? { ownershipMigratedAt: Number(base.ownershipMigratedAt) || now } : {}) },
    changed,
    stats: { items: items.length, boundItems: items.filter((x) => !x.legacy && x.sessionKeys.length).length, legacyItems: items.filter((x) => x.legacy).length, frozenItems: items.filter((x) => x.frozen).length, ownerKeys: Object.keys(owner).length },
  }
}

export function resolveSessionOwner(sessionKey, ledger) {
  const items = Array.isArray(ledger?.items) ? ledger.items : []
  const it = items.find((x) => x && Array.isArray(x.sessionKeys) && x.sessionKeys.includes(sessionKey))
  if (it) return it
  const oid = ledger?.sessionOwner?.[sessionKey]
  return oid ? items.find((x) => x && x.id === oid) || null : null
}
