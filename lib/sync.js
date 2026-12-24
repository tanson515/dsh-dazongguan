// Optional cross-device / multi-user sync. The plugin talks to a small
// self-hosted sync endpoint (see scripts/sync-server.mjs): per-user token auth,
// snapshot of user-created triggers, tasks and profile. Built-in triggers and
// settings (which may contain secrets) are not uploaded.
import { sanitizeTrigger } from './store.js'

export function createSync({ store, fetchImpl = fetch }) {
  function snapshot() {
    const s = store.loadSettings()
    return {
      version: 1,
      at: Date.now(),
      user: s.sync.user,
      triggers: store.loadTriggers().filter((t) => !t.builtin),
      tasks: store.loadTasks(),
      profile: store.loadProfile(),
    }
  }

  function headers(settings) {
    return { 'content-type': 'application/json', authorization: `Bearer ${settings.sync.token}`, 'x-dazongguan-user': settings.sync.user || '' }
  }

  async function push(settings) {
    if (!settings.sync.enabled || !settings.sync.url) return { ok: false, skipped: true }
    const res = await fetchImpl(`${String(settings.sync.url).replace(/\/$/, '')}/push`, { method: 'POST', headers: headers(settings), body: JSON.stringify(snapshot()), signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`sync push HTTP ${res.status}`)
    return { ok: true }
  }

  async function pull(settings) {
    if (!settings.sync.enabled || !settings.sync.url) return null
    const res = await fetchImpl(`${String(settings.sync.url).replace(/\/$/, '')}/pull`, { method: 'GET', headers: headers(settings), signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`sync pull HTTP ${res.status}`)
    return await res.json()
  }

  function merge(remote) {
    if (!remote || typeof remote !== 'object') return { triggers: 0, tasks: 0 }
    const curT = store.loadTriggers()
    for (const rt of Array.isArray(remote.triggers) ? remote.triggers : []) {
      if (!rt || !rt.id) continue
      const i = curT.findIndex((t) => t.id === rt.id)
      if (i < 0) curT.push(sanitizeTrigger(rt, { builtin: false }))
      else if (!curT[i].builtin && (Number(rt.updatedAt) || 0) > (Number(curT[i].updatedAt) || 0)) curT[i] = sanitizeTrigger(rt, curT[i])
    }
    store.saveTriggers(curT)

    const curK = store.loadTasks()
    for (const rt of Array.isArray(remote.tasks) ? remote.tasks : []) {
      if (!rt || !rt.id) continue
      const i = curK.findIndex((t) => t.id === rt.id)
      if (i < 0) curK.push(rt)
      else if ((Number(rt.updatedAt) || 0) > (Number(curK[i].updatedAt) || 0)) curK[i] = rt
    }
    store.saveTasks(curK)

    const curP = store.loadProfile()
    if (remote.profile && typeof remote.profile === 'object') {
      const merged = { ...curP, ...remote.profile }
      merged.interests = [...new Set([...(curP.interests || []), ...(remote.profile.interests || [])])]
      merged.topics = [...new Set([...(curP.topics || []), ...(remote.profile.topics || [])])]
      merged.habits = [...new Set([...(curP.habits || []), ...(remote.profile.habits || [])])]
      store.saveProfile(merged)
    }
    return { triggers: Array.isArray(remote.triggers) ? remote.triggers.length : 0, tasks: Array.isArray(remote.tasks) ? remote.tasks.length : 0 }
  }

  async function syncNow(settings) {
    if (!settings.sync.enabled || !settings.sync.url) return { ok: false, skipped: true }
    try {
      const remote = await pull(settings)
      const merged = merge(remote)
      await push(settings)
      const st = store.loadState()
      st.lastSyncAt = Date.now()
      store.saveState(st)
      return { ok: true, ...merged }
    } finally {
      // 手动或自动同步失败也记一次尝试时间，避免 tick 每 30 秒反复打失败请求/刷日志
      try { const st = store.loadState(); st.lastSyncAttemptAt = Date.now(); store.saveState(st) } catch { /* ignore */ }
    }
  }

  return { snapshot, push, pull, merge, syncNow }
}
