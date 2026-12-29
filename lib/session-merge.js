// 「了解你」夜间会话级归并（schema v2）。
// 规则：
//  - 已归属（sessionKeys）且未冻结的活跃工作项：只按自己的会话确定性刷新摘要字段，不调 LLM 重组/搬家；
//  - legacy / frozen（旧 done/paused/归档项或无依据旧项）：原样只读保留，永不参与 LLM 合并、不被改标题/摘要；
//  - 只有本轮 fresh 且未归属的会话才送 LLM 聚类；输出必须是 sessionKeys 列表；
//  - 校验失败/LLM 不可用/漏会话 → 每个未归属会话单独成项（绝不回退按 cwd 合并）。
import { createHash } from 'node:crypto'

function sha(s, n = 12) { return createHash('sha1').update(String(s)).digest('hex').slice(0, n) }
function clip(s, n = 200) { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x }
function uniq(arr) { return [...new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || '')).filter(Boolean))] }
function groupKey(s) { return `${s?.agent || ''}::${String(s?.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '')}` }
function statusOfState(st) { return ['continue', 'waiting', 'done'].includes(st) ? st : 'continue' }

function parseObjects(text) {
  if (!text) return []
  const t = String(text).trim()
  try {
    const v = JSON.parse(t)
    if (Array.isArray(v)) return v.filter((x) => x && typeof x === 'object')
    if (v && typeof v === 'object') return [v]
  } catch { /* fall through */ }
  const out = []
  for (const line of t.split(/\r?\n/)) {
    const s = line.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
    if (!s.startsWith('{')) continue
    try { const o = JSON.parse(s); if (o && typeof o === 'object') out.push(o) } catch { /* skip bad line */ }
  }
  if (out.length) return out
  const re = /\{[^{}]*\}/g
  let m
  while ((m = re.exec(t))) { try { const o = JSON.parse(m[0]); if (o && typeof o === 'object') out.push(o) } catch { /* skip */ } }
  return out
}

function aggStatus(keys, cache) {
  const states = keys.map((k) => cache?.[k]?.state).filter(Boolean)
  if (states.includes('continue')) return 'continue'
  if (states.includes('waiting')) return 'waiting'
  return states.length ? 'done' : 'continue'
}

function singletonCluster(s, cache) {
  const c = cache?.[s.key] || {}
  return {
    sessionKeys: [s.key],
    title: clip(c.doing || s.title || '未命名工作', 80),
    summary: clip(c.result || c.doing || s.title || '', 400),
    status: statusOfState(c.state),
    suggestion: clip(c.nextStep || '', 200),
    mergeIntoItemId: '',
    reason: 'fallback-singleton',
  }
}

function refreshActiveItem(it, byKey, cache, now) {
  const members = (it.sessionKeys || []).map((k) => byKey.get(k)).filter(Boolean)
  if (!members.length) return false
  const sums = members.map((s) => cache?.[s.key]).filter(Boolean)
  if (!sums.length) return false
  const prevUpdatedAt = Number(it.updatedAt) || 0
  const before = JSON.stringify([it.status, it.summary || '', it.samples || [], it.nextSteps || [], it.recentAt || 0, it.sessionCount || 0])
  const doing = sums.map((x) => clip(x.doing, 200)).filter(Boolean)
  const nextSteps = sums.map((x) => clip(x.nextStep, 200)).filter(Boolean)
  it.samples = [...new Set([...(Array.isArray(it.samples) ? it.samples : []), ...doing])].slice(-4)
  it.nextSteps = [...new Set(nextSteps)].slice(0, 3)
  it.status = aggStatus(it.sessionKeys, cache)
  it.archiveReady = it.status === 'done'
  it.recentAt = Math.max(Number(it.recentAt) || 0, ...members.map((s) => Number(s.updatedAt) || 0))
  it.sessionCount = Math.max(1, it.sessionKeys.length)
  if (!it.summary) it.summary = clip(sums.map((x) => x.result || x.doing).filter(Boolean).join('；'), 400)
  const changed = before !== JSON.stringify([it.status, it.summary || '', it.samples, it.nextSteps, it.recentAt, it.sessionCount])
  if (changed) it.updatedAt = now
  else it.updatedAt = prevUpdatedAt
  return changed
}

function clusterPrompt(unowned, cache, targets, byKey) {
  const lines = [
    '你是「了解你」的会话级归并助手。请只把下面【未归属新会话】按“同一件事”聚成工作项；旧工作项/历史项由程序保护，你无权修改。',
    '硬规则：',
    '1) 只有同一交付物、同一项目/任务、同一问题才合并；同一 agent 或同一工作目录不是合并理由。拿不准就每个会话单独一个 cluster。',
    '2) 每个未归属会话的 sessionKey 必须且只能出现在一个 cluster；禁止编造 sessionKey、禁止遗漏。',
    '3) mergeIntoItemId 可选：只有某个 cluster 明确属于【可并入的活跃工作项】时才填，并附 reason；否则留空新建。禁止使用未列出的 id（尤其 legacy/frozen 旧项）。',
    '4) 只输出 JSONL，每行一个对象：{"sessionKeys":["..."],"title":"中文简短说清在做什么","summary":"1-2句大白话","status":"continue|waiting|done","suggestion":"","mergeIntoItemId":"","reason":""}',
    '',
    '【未归属新会话】',
  ]
  for (const s of unowned) {
    const c = cache?.[s.key] || {}
    lines.push(`- [${s.key}] agent=${s.agent || ''} cwd=${s.cwd || ''} 标题=${clip(s.title || '', 80)} 状态=${c.state || ''} 最近=${new Date(Number(s.updatedAt) || 0).toLocaleString('zh-CN', { hour12: false })}`)
    lines.push(`  进行中：${clip(c.doing || '', 200)}`);
    lines.push(`  结果：${clip(c.result || '', 200)}${c.nextStep ? '；下一步：' + clip(c.nextStep, 160) : ''}`)
  }
  lines.push('', '【可并入的活跃工作项】（只能选这些 id；没有合适的就新建，不要硬并）')
  if (!targets.length) lines.push('（无）')
  for (const it of targets) {
    const titles = (it.sessionKeys || []).map((k) => byKey.get(k)?.title || '').filter(Boolean).slice(0, 3).join(' / ')
    lines.push(`- id=${it.id} 标题=${clip(it.title || '', 80)} 已有会话=${(it.sessionKeys || []).length}（${clip(titles || it.summary || '', 100)}）`)
  }
  return lines.join('\n')
}

// 主函数：纯计算 + 可选 LLM 调用；不写 store。返回 { items, stats }。
export async function mergeSessionScopedItems({ prevItems = [], sessions = [], cache = {}, changedKeys = new Set(), tasks = [], llm = null, now = Date.now(), archivedKeys = new Set() } = {}) {
  const stats = { llmUsed: false, llmError: '', unowned: 0, created: 0, mergedIntoExisting: 0, boundRefreshed: 0, rejected: 0, fallbackSingletons: 0, legacyCarried: 0, frozenCarried: 0, archivedKeysRemoved: 0 }
  const items = (Array.isArray(prevItems) ? prevItems : []).filter(Boolean).map((it) => ({
    ...it,
    sessionKeys: uniq(it.sessionKeys),
    sessionIds: uniq(it.sessionIds),
    samples: Array.isArray(it.samples) ? [...it.samples] : [],
    nextSteps: Array.isArray(it.nextSteps) ? [...it.nextSteps] : [],
    agents: Array.isArray(it.agents) ? [...it.agents] : [],
    roles: Array.isArray(it.roles) ? [...it.roles] : [],
    groups: Array.isArray(it.groups) ? [...it.groups] : [],
  }))
  const byKey = new Map((Array.isArray(sessions) ? sessions : []).filter((s) => s && s.key).map((s) => [s.key, s]))
  // 归档会话不再计入活跃工作项来源（只清活跃未冻结项的 sessionKeys；legacy/frozen 历史保持原样）
  if (archivedKeys && typeof archivedKeys.has === 'function' && archivedKeys.size) {
    for (const it of items) {
      if (it.legacy || it.frozen || !it.sessionKeys.length) continue
      const kept = it.sessionKeys.filter((k) => !archivedKeys.has(k))
      if (kept.length === it.sessionKeys.length) continue
      stats.archivedKeysRemoved += it.sessionKeys.length - kept.length
      it.sessionKeys = kept
      const keptIds = new Set(kept.map((k) => byKey.get(k)?.id || String(k).replace(/^[^:]+:/, '')))
      it.sessionIds = (it.sessionIds || []).filter((id) => keptIds.has(String(id)))
      it.sessionCount = kept.length
      it.updatedAt = now
      if (!kept.length) it.frozen = true // 会话全部归档：项保留为历史，不再参与活跃归并
    }
  }
  const owner = new Map()
  for (const it of items) for (const k of it.sessionKeys) if (!owner.has(k)) owner.set(k, it.id)

  // 1) 已归属活跃项：只刷新自己的会话字段（不迁移会话、不调 LLM）
  for (const it of items) {
    if (it.legacy || it.frozen || !it.sessionKeys.length) continue
    if (!it.sessionKeys.some((k) => changedKeys.has(k))) continue
    if (refreshActiveItem(it, byKey, cache, now)) stats.boundRefreshed += 1
  }
  for (const it of items) { if (it.legacy) stats.legacyCarried += 1; else if (it.frozen) stats.frozenCarried += 1 }

  // 2) 未归属的 fresh 会话才进入 LLM 聚类
  const unowned = (Array.isArray(sessions) ? sessions : []).filter((s) => s && s.key && changedKeys.has(s.key) && !owner.has(s.key))
  stats.unowned = unowned.length
  if (!unowned.length) return { items, stats }

  const expected = new Set(unowned.map((s) => s.key))
  const targets = items.filter((it) => !it.legacy && !it.frozen && it.sessionKeys.length > 0)
  const activeTargetIds = new Set(targets.map((it) => it.id))
  let rawClusters = []
  if (llm && typeof llm.complete === 'function') {
    stats.llmUsed = true
    try {
      const r = await llm.complete(clusterPrompt(unowned, cache, targets, byKey), { system: '你是严谨的中文分析助手，只输出 JSONL。', maxTokens: 5000 })
      rawClusters = parseObjects(r?.text)
      if (!rawClusters.length) { stats.llmError = 'empty-or-unparseable'; }
    } catch (e) { stats.llmError = String(e?.message || e).slice(0, 160) }
  } else stats.llmError = 'no-llm'

  const assigned = new Set()
  const clusters = []
  for (const raw of rawClusters) {
    if (!raw || typeof raw !== 'object') { stats.rejected += 1; continue }
    const keys = uniq(raw.sessionKeys).filter((k) => expected.has(k) && !assigned.has(k))
    if (!keys.length) { stats.rejected += 1; continue }
    for (const k of keys) assigned.add(k)
    let mergeInto = String(raw.mergeIntoItemId || '').trim()
    const reason = String(raw.reason || '').trim()
    if (mergeInto && (!activeTargetIds.has(mergeInto) || !reason)) {
      // 指向 legacy/frozen/不存在的 id，或没给合并理由 → 不许并入，按新项处理
      stats.rejected += 1
      mergeInto = ''
    }
    let status = String(raw.status || '')
    if (!['continue', 'waiting', 'done'].includes(status)) status = aggStatus(keys, cache)
    clusters.push({
      sessionKeys: keys,
      title: clip(raw.title || '', 80) || clip(cache?.[keys[0]]?.doing || byKey.get(keys[0])?.title || '未命名工作', 80),
      summary: clip(raw.summary || '', 400) || clip(cache?.[keys[0]]?.result || cache?.[keys[0]]?.doing || '', 400),
      status,
      suggestion: clip(raw.suggestion || '', 200),
      mergeIntoItemId: mergeInto,
      reason,
    })
  }
  // 漏掉的会话：各自单独成项（安全兜底，绝不按目录合并）
  for (const s of unowned) {
    if (assigned.has(s.key)) continue
    clusters.push(singletonCluster(s, cache))
    stats.fallbackSingletons += 1
  }

  // 3) 应用 clusters
  for (const c of clusters) {
    if (c.mergeIntoItemId) {
      const target = items.find((it) => it.id === c.mergeIntoItemId && !it.legacy && !it.frozen)
      if (target) {
        const merged = []
        for (const k of [...target.sessionKeys, ...c.sessionKeys]) {
          if (owner.has(k) && owner.get(k) !== target.id) continue
          owner.set(k, target.id); merged.push(k)
        }
        target.sessionKeys = uniq(merged)
        target.sessionIds = uniq([...(target.sessionIds || []), ...target.sessionKeys.map((k) => byKey.get(k)?.id || String(k).replace(/^[^:]+:/, '')).filter(Boolean)])
        target.agents = uniq([...(target.agents || []), ...target.sessionKeys.map((k) => byKey.get(k)?.agent).filter(Boolean)])
        target.groups = uniq([...(target.groups || []), ...target.sessionKeys.map((k) => { const s = byKey.get(k); return s ? groupKey(s) : '' }).filter(Boolean)])
        refreshActiveItem(target, byKey, cache, now)
        target.updatedAt = now
        stats.mergedIntoExisting += 1
        continue
      }
    }
    const keys = uniq(c.sessionKeys).filter((k) => !owner.has(k))
    if (!keys.length) continue
    const members = keys.map((k) => byKey.get(k)).filter(Boolean)
    let id = 'wi:sc-' + sha(keys.slice().sort().join('|'), 10)
    let salt = 1
    while (items.some((it) => it.id === id)) { id = 'wi:sc-' + sha(keys.slice().sort().join('|') + '|' + salt, 10); salt += 1 }
    const item = {
      id, title: c.title || '未命名工作', summary: c.summary || '', status: c.status || 'continue', archiveReady: (c.status || 'continue') === 'done',
      suggestion: c.suggestion || '', agents: uniq(members.map((s) => s.agent).filter(Boolean)), roles: uniq(members.map((s) => s.role).filter(Boolean)).slice(0, 6),
      sessionCount: keys.length, recentAt: Math.max(0, ...members.map((s) => Number(s.updatedAt) || 0)), groups: uniq(members.map((s) => groupKey(s))),
      samples: [...new Set(keys.map((k) => clip(cache?.[k]?.doing, 200)).filter(Boolean))].slice(-4),
      nextSteps: [...new Set(keys.map((k) => clip(cache?.[k]?.nextStep, 200)).filter(Boolean))].slice(0, 3),
      sessionKeys: keys, sessionIds: uniq(keys.map((k) => byKey.get(k)?.id || String(k).split(':').slice(1).join(':')).filter(Boolean)),
      origin: 'insight', legacy: false, frozen: false, createdAt: now, updatedAt: now,
    }
    items.push(item)
    for (const k of keys) owner.set(k, item.id)
    stats.created += 1
  }
  return { items, stats }
}

export function diffSessionScopedShadow(prevItems = [], nextItems = []) {
  const prev = Array.isArray(prevItems) ? prevItems : []
  const next = Array.isArray(nextItems) ? nextItems : []
  const prevById = new Map(prev.map((it) => [it.id, it]))
  const nextById = new Map(next.map((it) => [it.id, it]))
  return {
    prevCount: prev.length, nextCount: next.length,
    created: next.filter((it) => !prevById.has(it.id)).map((it) => ({ id: it.id, title: it.title, sessionKeys: it.sessionKeys || [], status: it.status })),
    removed: prev.filter((it) => !nextById.has(it.id)).map((it) => ({ id: it.id, title: it.title })),
    changed: next.filter((it) => { const p = prevById.get(it.id); if (!p) return false; return JSON.stringify([p.title, p.summary, p.status, p.sessionKeys, p.samples, p.nextSteps]) !== JSON.stringify([it.title, it.summary, it.status, it.sessionKeys, it.samples, it.nextSteps]) }).map((it) => ({ id: it.id, title: it.title, sessionKeys: it.sessionKeys || [], status: it.status })),
    legacyPreserved: prev.filter((it) => it.legacy && nextById.has(it.id)).length,
  }
}

// 从影子预览里安全认领新会话项：只认领 `wi:sc-` 新项；当前台账里已有的项/会话归属优先（progress/任务绑定永远赢）。
// 若预览项里部分会话已被当前台账认领，只保留仍未归属的会话并重算确定性 id；不覆盖/不删除任何现有项。
export function adoptShadowPreviewItems(baseItems = [], previewItems = []) {
  const base = Array.isArray(baseItems) ? baseItems : []
  const ids = new Set(base.map((it) => it.id))
  const keys = new Set(base.flatMap((it) => Array.isArray(it.sessionKeys) ? it.sessionKeys : []))
  const adopted = []
  for (const p of (Array.isArray(previewItems) ? previewItems : [])) {
    if (!p || typeof p !== 'object') continue
    if (p.legacy || p.frozen) continue // 历史/冻结项永不认领
    const pid = String(p.id || '')
    if (!pid.startsWith('wi:sc-') || ids.has(pid)) continue
    const pk = uniq(p.sessionKeys)
    if (!pk.length) continue
    const free = pk.filter((k) => !keys.has(k))
    if (!free.length) continue
    let item
    if (free.length === pk.length) {
      item = {
        ...p, sessionKeys: [...free], sessionIds: [...uniq(p.sessionIds)],
        samples: [...(Array.isArray(p.samples) ? p.samples : [])], nextSteps: [...(Array.isArray(p.nextSteps) ? p.nextSteps : [])],
        agents: [...uniq(p.agents)], roles: [...uniq(p.roles)], groups: [...uniq(p.groups)],
      }
    } else {
      let nid = 'wi:sc-' + sha(free.slice().sort().join('|'), 10)
      let salt = 1
      while (ids.has(nid) || adopted.some((x) => x.id === nid)) { nid = 'wi:sc-' + sha(free.slice().sort().join('|') + '|' + salt, 10); salt += 1 }
      item = {
        ...p, id: nid, sessionKeys: [...free], sessionIds: free.map((k) => String(k).replace(/^[^:]+:/, '')), sessionCount: free.length,
        samples: [...(Array.isArray(p.samples) ? p.samples : [])], nextSteps: [...(Array.isArray(p.nextSteps) ? p.nextSteps : [])],
        agents: [...uniq(p.agents)], roles: [...uniq(p.roles)], groups: [...uniq(p.groups)], legacy: false, frozen: false, origin: 'insight',
      }
    }
    if (ids.has(item.id)) continue
    for (const k of item.sessionKeys) keys.add(k)
    ids.add(item.id)
    adopted.push(item)
  }
  return adopted
}

// 影子期间“已归属活跃项”的刷新也是预览的一部分：切 on 时只采用比当前可见项更新、且会话键完全一致的预览刷新；
// 白天 progress/任务同步若已更新过当前项（updatedAt 更新），永远保留当前项，不拿旧预览回退。
export function applyShadowPreviewUpdates(baseItems = [], previewItems = []) {
  const previewById = new Map((Array.isArray(previewItems) ? previewItems : []).filter(Boolean).map((it) => [it.id, it]))
  let updated = 0
  const items = (Array.isArray(baseItems) ? baseItems : []).map((b) => {
    if (!b || b.legacy || b.frozen) return b
    const p = previewById.get(b.id)
    if (!p || p.legacy || p.frozen) return b
    const bk = [...(Array.isArray(b.sessionKeys) ? b.sessionKeys : [])].sort()
    const pk = [...(Array.isArray(p.sessionKeys) ? p.sessionKeys : [])].sort()
    if (JSON.stringify(bk) !== JSON.stringify(pk)) return b
    if (!(Number(p.updatedAt) > Number(b.updatedAt || 0))) return b
    updated += 1
    return {
      ...b,
      samples: [...(Array.isArray(p.samples) ? p.samples : [])],
      nextSteps: [...(Array.isArray(p.nextSteps) ? p.nextSteps : [])],
      status: p.status || b.status,
      archiveReady: p.archiveReady ?? b.archiveReady,
      recentAt: Math.max(Number(b.recentAt) || 0, Number(p.recentAt) || 0),
      summary: b.summary || p.summary || '',
      updatedAt: p.updatedAt,
    }
  })
  return { items: updated ? items : (Array.isArray(baseItems) ? baseItems : []), updated }
}
