// 外部「关注」+「值得做」主动建议：
// - watches.json = 老板配置的关注项；到点由心跳生成「查看」执行任务，结果回写关注页（不进任务配置）
// - suggestions.json = 主动筛出的「值得做」候选/建议；默认每天评审一次；只先说“发现什么、为什么”，
//   老板同意后才调研或动手。
import { createHash } from 'node:crypto'
import { sanitizeWatch, isWatchDue, watchFrequencyLabel, proposalSim } from './watch.js'
import { localDateString } from './store.js'
import { collectInsightSessions, parseJsonObjects } from './insight.js'

const sha = (s, n = 10) => createHash('sha1').update(String(s)).digest('hex').slice(0, n)
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}
const when = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '-')
const TYPE_LABEL = { optimize: '优化现有任务', reference: '参考资料', external: '外部新机会', followup: '未完成的下一步', risk: '风险' }

export function createProactive({ store, llm }) {
  let discoveryActive = false
  let initWatchesActive = false

  // ── 关注清单（配置） ─────────────────────────────────────────────────────
  function listWatches() { return store.loadWatches() }

  function saveWatch(input) {
    const st = store.loadWatches()
    const id = input && input.id ? String(input.id) : ''
    const idx = id ? st.items.findIndex((x) => x.id === id) : -1
    if (!String((input && input.topic) ?? '').trim() && (idx < 0 || input.topic !== undefined)) throw new Error('topic（关注什么话题）必填')
    const w = sanitizeWatch(input || {}, idx >= 0 ? st.items[idx] : {})
    if (!w.topic) throw new Error('topic（关注什么话题）必填')
    if (idx >= 0) st.items[idx] = w
    else st.items.push(w)
    st.updatedAt = Date.now()
    store.saveWatches(st)
    store.appendAudit({ type: 'watch_saved', id: w.id, topic: w.topic, created: idx < 0, origin: w.origin })
    return w
  }

  function removeWatch(id) {
    const st = store.loadWatches()
    const i = st.items.findIndex((x) => x.id === String(id || ''))
    if (i < 0) return false
    const [w] = st.items.splice(i, 1)
    st.updatedAt = Date.now()
    store.saveWatches(st)
    store.appendAudit({ type: 'watch_removed', id: w.id, topic: w.topic })
    return true
  }

  // 到点关注项 → 生成「查看」执行任务；同一周期内不重复生成。
  function queueDueWatches(now = Date.now()) {
    const st = store.loadWatches()
    const due = st.items.filter((w) => isWatchDue(w, now))
    if (!due.length) return []
    const tasks = store.loadTasks()
    const queued = []
    for (const w of due) {
      const taskId = 'task-watch-' + String(w.id).replace(/^w:/, '') + '-' + now.toString(36)
      queued.push({ watch: w, taskId, prevQueuedAt: Number(w.lastQueuedAt) || 0, prevTaskId: String(w.lastTaskId || '') })
      w.lastQueuedAt = now
      w.lastTaskId = taskId
      if (!tasks.some((x) => x.id === taskId)) {
        tasks.push({
          id: taskId,
          title: ('查看：' + w.topic).slice(0, 90),
          status: 'doing',
          source: 'watch-check',
          agent: w.agent || '大总管',
          watchId: w.id,
          nextStep: '按关注项去查看并回报结果',
          notes: `去哪看：${w.sources || '自行搜索/浏览器'}\n什么情况值得说：${w.condition || '有新变化才说'}\n多久看一次：${watchFrequencyLabel(w)}`,
          createdAt: now, updatedAt: now,
        })
      }
    }
    store.saveWatches(st)
    store.saveTasks(tasks)
    store.appendAudit({ type: 'watch_checks_queued', count: queued.length, ids: queued.map((q) => q.watch.id) })
    return queued
  }

  function rollbackQueuedWatches(queued) {
    if (!queued || !queued.length) return
    const st = store.loadWatches()
    for (const q of queued) {
      const w = st.items.find((x) => x.id === q.watch.id)
      if (w) { w.lastQueuedAt = q.prevQueuedAt; w.lastTaskId = q.prevTaskId }
    }
    st.updatedAt = Date.now()
    store.saveWatches(st)
    const ids = new Set(queued.map((q) => q.taskId))
    store.saveTasks(store.loadTasks().filter((t) => !ids.has(t.id)))
    store.appendAudit({ type: 'watch_checks_rolled_back', count: queued.length })
  }

  function watchQueuePrompt(queued) {
    const lines = [`【关注 · 到点查看（${queued.length} 条）】以下是老板在「关注」页配置的关注项到期了；每条已记成一条查看任务（source=watch-check，不用再建任务档案/派活）：`]
    for (const q of queued) {
      const w = q.watch
      lines.push(`- [查看任务 ${q.taskId}] 关注项 ${w.id}《${w.topic}》`)
      lines.push(`  关注什么：${w.topic}`)
      lines.push(`  去哪里看：${w.sources || '老板没指定，自己用搜索/浏览器找权威来源'}${w.agent ? `；指定交给：${w.agent}` : ''}`)
      lines.push(`  什么情况值得说：${w.condition || '出现值得老板知道的实质新变化'}`)
      lines.push(`  多久看一次：${watchFrequencyLabel(w)}；上次结果：${(w.lastResult || '（还没看过）').slice(0, 180)}`)
    }
    lines.push('怎么做：逐项用自己的浏览/搜索工具，或按条目说明交给指定 agent 去查看（只读；不改配置/服务、不发帖/回复、不登录新账号）。')
    lines.push('看完每条**必须**调用 dazongguan_watch action=record 回写：{id:关注项 id, taskId:查看任务 id, summary:"这次看到什么（一两句）", worthTelling:true/false, worthDoing:true/false, relatedTaskIds:[], failed:false}。')
    lines.push('  查不到/被登录挡住/打不开：**不要编内容**，record 时传 failed:true、summary 写清原因（第 2 次会告诉老板这个源看不了）。')
    lines.push('- 值得说：在本轮回复里直接告诉老板「看到了什么 + 来源链接」，不要编；')
    lines.push('- 没新变化/不值得说：不用向老板提，只 record（会安静归档，不占任务页）；')
    lines.push('- 发现可能值得做的（尤其能优化/补充/参考现有未完成任务）：worthDoing=true 并带上 relatedTaskIds，系统会在每天一次的「值得做」评审里统一考虑；不要当场调研或动手。')
    return lines.join('\n')
  }

  // 大总管看完关注项后回写结果；无事的查看任务自动归档。
  function recordWatch(args = {}) {
    const id = String(args.id || '')
    const st = store.loadWatches()
    const w = st.items.find((x) => x.id === id)
    if (!w) throw new Error('没有这个关注项：' + id)
    const now = Date.now()
    const summary = clip(args.summary || '', 600)
    const failed = args.failed === true
    const worthTelling = args.worthTelling === true
    const worthDoing = args.worthDoing === true
    w.lastCheckedAt = now
    w.lastResultAt = now
    let tellBoss = false
    if (failed) {
      w.lastResult = ''
      w.lastWorthTelling = false
      w.lastWorthDoing = false
      w.lastError = clip(summary || '这次没能查看', 240)
      w.failCount = (Number(w.failCount) || 0) + 1
      if (w.failCount >= 2 && !w.failedNotified) { tellBoss = true; w.failedNotified = true }
    } else {
      w.lastResult = summary || '已查看，无新变化'
      w.lastWorthTelling = worthTelling
      w.lastWorthDoing = worthDoing
      w.lastError = ''
      w.failCount = 0
      w.failedNotified = false
    }
    w.lastRelatedTaskIds = Array.isArray(args.relatedTaskIds) ? args.relatedTaskIds.map(String).filter(Boolean).slice(0, 6) : []
    store.saveWatches(st)

    const taskId = String(args.taskId || w.lastTaskId || '')
    const tasks = store.loadTasks()
    const tk = tasks.find((t) => t.id === taskId && t.source === 'watch-check') || tasks.find((t) => t.source === 'watch-check' && t.watchId === id && t.status !== 'done')
    if (tk) {
      tk.status = 'done'
      tk.resultSummary = failed ? ('查看失败：' + w.lastError) : w.lastResult
      tk.nextStep = failed ? '' : ((worthTelling || worthDoing) ? '本次查看到值得关注的内容，已在会话里说明' : '')
      tk.archived = failed ? true : !(worthTelling || worthDoing) // 没事/失败不留任务页；关注页能看到失败原因
      tk.updatedAt = now
      store.saveTasks(tasks)
    }
    store.appendAudit({ type: failed ? 'watch_check_failed' : 'watch_checked', id: w.id, taskId: tk?.id || '', worthTelling, worthDoing, failCount: w.failCount || 0, tellBoss })
    return { ok: true, watch: w, taskId: tk?.id || '', archived: tk ? !!tk.archived : false, failed, failCount: w.failCount || 0, tellBoss }
  }

  // ── 首次行为洞察时自动生成初始关注清单（最多 3 条） ─────────────────────
  async function ensureInitialWatches(settings, now = Date.now()) {
    const st = store.loadWatches()
    if (st.seeded) return { skipped: 'seeded', count: st.items.length }
    if ((st.items || []).length) {
      st.seeded = true; st.seededAt = now; st.updatedAt = now; store.saveWatches(st)
      return { skipped: 'existing', count: st.items.length }
    }
    if (!settings?.llm?.enabled || !llm?.complete) return { skipped: 'llm-disabled' }
    if (initWatchesActive) return { skipped: 'running' }
    initWatchesActive = true
    try {
      const { sessions } = await collectInsightSessions(settings, now, 0)
      const userLines = []
      const seenTexts = new Set()
      const urlHosts = new Set()
      for (const s of sessions.slice(0, 150)) {
        for (const t of (s.userTexts || [])) {
          const raw = String(t || '').trim()
          if (!raw || raw.length < 4) continue
          for (const m of raw.matchAll(/https?:\/\/[^\s，。；）)\]}>]+/g)) {
            try { const u = new URL(m[0]); if (u.hostname) urlHosts.add(u.hostname) } catch { /* ignore */ }
          }
          const c = clip(raw, 150)
          const k = c.slice(0, 60)
          if (seenTexts.has(k)) continue
          seenTexts.add(k)
          userLines.push(c)
          if (userLines.length >= 55) break
        }
        if (userLines.length >= 55) break
      }
      const ledgerItems = (store.loadLedger().items || []).filter((x) => x.status !== 'done')
      const habits = (store.loadHabits().habits || []).filter((h) => h.status !== 'retired')
      const lines = [
        '你是「大总管」的关注项初始化分析层。根据下面老板最近的会话片段、工作项、习惯，找出老板**反复在关注、且可以去外部来源查看**的话题，生成初始「关注清单」（最多 3 条，宁少勿多）。',
        '只收：在会话里至少出现约 2 次/跨 2 个会话反复提到、且能指出去看的地方的话题（如某个产品的价格、某类新闻/资讯、某个仓库/人物/公司的新动向、某个长期等的外部条件）。',
        '不要收：内部开发任务的当前进度、一次性提问、个人隐私、纯工作安排、没有明确外部来源的东西。看不出来就一条都不要。',
        '每条要有：topic（≤40字，看什么）；sources（去哪里看：具体网站/搜索词/站点/关键词/账号/仓库，例如「Hacker News 首页；OpenAI/Anthropic 官方博客」「京东/淘宝/闲鱼搜索：16GB DDR5 5600 笔记本内存」「某 GitHub 仓库 releases」）；condition（什么情况值得告诉老板，具体一句）；frequency（hourly|daily|weekly，默认 daily）；at（HH:MM，默认 09:00）；why（依据：来自哪些话题/会话/为什么判断是长期关注）。',
        '输出 JSON Lines，每行一个对象；不要数组、不要 markdown 代码块：',
        '{"topic":"","sources":"","condition":"","frequency":"daily","at":"09:00","why":""}',
        '',
        '【老板最近说过的话（片段）】', userLines.join('\n') || '（无）',
        '',
        '【常出现的网址域名】', [...urlHosts].slice(0, 20).join('、') || '（无）',
        '',
        '【当前活跃工作项（仅供理解老板在忙什么，不要照搬成关注项）】',
        ...(ledgerItems.slice(0, 15).map((x) => `- ${x.title}：${String(x.summary || '').slice(0, 80)}`) || []),
        '',
        '【长期习惯】', ...(habits.slice(0, 15).map((h) => `- ${h.statement}`) || []),
      ]
      const r = await llm.complete(lines.join('\n'), { system: '你是严谨的中文分析助手，只输出 JSON Lines。', maxTokens: 2000 })
      const arr = parseJsonObjects(r.text)
      const items = []
      for (const it of arr) {
        if (items.length >= 3) break
        if (!it || !String(it.topic || '').trim() || !String(it.sources || '').trim()) continue
        if (items.some((x) => proposalSim(x.topic, it.topic) >= 0.6)) continue
        const w = sanitizeWatch({ topic: it.topic, sources: it.sources, condition: it.condition || '', frequency: ['hourly', 'daily', 'weekly'].includes(it.frequency) ? it.frequency : 'daily', at: it.at || '09:00', origin: 'insight', evidence: it.why || '', enabled: true }, {})
        w.createdAt = now; w.updatedAt = now
        items.push(w)
      }
      st.items = items; st.seeded = true; st.seededAt = now; st.updatedAt = now
      store.saveWatches(st)
      store.appendAudit({ type: 'watches_bootstrapped', count: items.length, parsed: arr.length })
      return { seeded: true, count: items.length }
    } catch (e) {
      store.appendAudit({ type: 'watches_bootstrap_error', error: String(e?.message || e).slice(0, 160) })
      return { error: String(e?.message || e) }
    } finally {
      initWatchesActive = false
    }
  }

  // ── 「值得做」的主动建议 ─────────────────────────────────────────────────
  function expireSuggestions(st, now) {
    let changed = false
    for (const sg of st.items || []) {
      if (!['pending', 'offered'].includes(sg.status)) continue
      const base = Number(sg.offeredAt) || Number(sg.createdAt) || 0
      if (base && now - base > 3 * 86400000) { sg.status = 'expired'; sg.expiredAt = now; changed = true }
    }
    return changed
  }

  function discoveryPrompt({ tasks, watches, habits, items, prior }) {
    const active = tasks.filter((t) => ['todo', 'doing', 'waiting', 'review', 'paused'].includes(t.status))
    const recentWatches = watches.filter((w) => w.enabled !== false && (w.lastResult || w.lastCheckedAt)).sort((a, b) => (Number(b.lastResultAt) || 0) - (Number(a.lastResultAt) || 0)).slice(0, 15)
    const lines = [
      '你是「大总管」的机会评审层。根据下面**已经存在**的信息，找出 0-2 件老板可能自己没想到、但值得提出去做的具体事情。',
      '',
      '硬性门槛（全部满足才算）：',
      '1. 有据：evidence 必须能指向下面的任务 id / 关注项话题 / 已有资料，不许编造；',
      '2. 跟老板有关：能挂到正在做的项目、长期习惯、关注项或反复出现的痛点；',
      '3. 可行动：一句话能说清下一步具体做什么、建议交给谁；',
      '4. 不重复：不要重复已有任务，也不要重复最近 30 天已提过的建议（含已拒绝/已采纳）；',
      '5. 有价值/时效：做了能省时间、避免损失、推进卡住的事或抓住机会；只是“值得知道”的不要放进来。',
      '',
      '特别要求：**外部关注得到的新发现，如果能优化、补充、参考现有未完成任务，或正好满足它等待的外部条件，优先考虑**；relatedTaskIds 写关联的现有任务 id。',
      '不要建议泛泛的“去检查/去调研/去跟进”；必须是具体可执行的一步。最多 2 条，没有就输出空。',
      '',
      '【当前未完成任务（id｜状态｜标题｜负责｜下一步｜等什么/备注）】',
      ...(active.slice(0, 40).map((t) => `- ${t.id}｜${t.status}｜${clip(t.title, 60)}｜${t.agent || '-'}｜${clip(t.nextStep || '', 120) || '-'}｜${t.status === 'paused' ? ('恢复条件：' + clip(t.resumeWhen || '', 80)) : ''}`)),
      active.length ? '' : '（无未完成任务）', '',
      '【最近的外部关注结果（关注项｜条件｜上次看到的｜值得做标记）】',
      ...(recentWatches.map((w) => `- ${clip(w.topic, 50)}｜${clip(w.condition || '', 80)}｜${clip(w.lastResult || '', 160)}｜worthDoing=${!!w.lastWorthDoing}${w.lastRelatedTaskIds?.length ? '｜关联：' + w.lastRelatedTaskIds.join(',') : ''}`)),
      recentWatches.length ? '' : '（无关注结果）', '',
      '【长期用户习惯】', ...(habits.slice(0, 18).map((h) => `- ${h.statement}`)), habits.length ? '' : '（无）', '',
      '【工作台账里的活跃项摘要（辅助理解）】', ...(items.filter((i) => i.status !== 'done').slice(0, 15).map((i) => `- ${clip(i.title, 50)}：${clip(i.summary || '', 110)}${i.suggestion ? '｜建议：' + clip(i.suggestion, 80) : ''}`)),
      '',
      '【最近 30 天已提过的建议（含已拒绝/已采纳/待回应；不要重复）】', ...(prior.slice(-25).map((s) => `- [${s.status}] ${clip(s.title, 60)}｜${clip(s.why || '', 100)}`)),
      prior.length ? '' : '（无）', '',
      '只输出 JSON Lines，每行一条候选建议（不要数组、不要 markdown 代码块）：',
      '{"title":"标题≤30字","why":"为什么值得做（1-2句）","evidence":"证据（任务id/关注项/链接/数据）","nextStep":"第一步具体做什么（一句话）","agent":"建议交给的 agent（可空）","relatedTaskIds":["task-..."],"type":"optimize|reference|external|followup|risk","confidence":"high|medium|low"}',
    ]
    return lines.join('\n')
  }

  async function maybeRunDiscovery(now = Date.now(), opts = {}) {
    const settings = store.loadSettings()
    const cfg = settings.discovery || { enabled: true, hours: 24 }
    if (!cfg.enabled && !opts.force) return { skipped: 'disabled' }
    const st = store.loadSuggestions()
    const hours = Number(cfg.hours) || 24
    if (!opts.force && st.lastRunAt && now - Number(st.lastRunAt) < hours * 3600000) return { skipped: 'not-due' }
    if (!opts.force && st.pausedUntil && now < Number(st.pausedUntil)) return { skipped: 'reject-pause', until: st.pausedUntil }
    if (discoveryActive) return { skipped: 'running' }
    if (!settings.llm?.enabled) return { skipped: 'llm-disabled' }
    if (!llm?.complete) return { skipped: 'no-llm' }
    discoveryActive = true
    try {
      const tasks = store.loadTasks().filter((t) => !t.archived)
      const watches = store.loadWatches().items
      const habits = (store.loadHabits().habits || []).filter((h) => h.status !== 'retired')
      const items = store.loadLedger().items || []
      const prior = (st.items || []).filter((sg) => (Number(sg.createdAt) || 0) >= now - 30 * 86400000 || ['pending', 'offered'].includes(sg.status))
      const r = await llm.complete(discoveryPrompt({ tasks, watches, habits, items, prior }), { system: '你是严谨的中文分析助手，只输出 JSON Lines。', maxTokens: 1800 })
      const arr = parseJsonObjects(r.text)
      const fresh = []
      for (const it of arr) {
        if (fresh.length >= 2) break
        if (!it || !String(it.title || '').trim() || !String(it.why || '').trim() || !String(it.evidence || '').trim()) continue
        const title = clip(it.title, 60)
        if (prior.some((p) => proposalSim(p.title, title) >= 0.55)) continue
        if (tasks.some((t) => !t.archived && proposalSim(t.title, title) >= 0.75)) continue
        if (fresh.some((p) => proposalSim(p.title, title) >= 0.55)) continue
        const rel = (Array.isArray(it.relatedTaskIds) ? it.relatedTaskIds : []).map(String).filter((id) => tasks.some((t) => t.id === id))
        fresh.push({
          id: 'sg:' + sha(title + '|' + now, 10),
          title,
          why: clip(it.why, 300),
          evidence: clip(typeof it.evidence === 'string' ? it.evidence : JSON.stringify(it.evidence), 500),
          nextStep: clip(it.nextStep || '', 240),
          agent: clip(it.agent || '', 40),
          relatedTaskIds: rel,
          type: ['optimize', 'reference', 'external', 'followup', 'risk'].includes(it.type) ? it.type : 'followup',
          confidence: ['high', 'medium', 'low'].includes(it.confidence) ? it.confidence : 'medium',
          status: 'pending', createdAt: now, offeredAt: 0,
        })
      }
      expireSuggestions(st, now)
      st.items = [...(st.items || []), ...fresh].slice(-100)
      st.lastRunAt = now
      st.lastRunStatus = 'ok'
      st.updatedAt = now
      store.saveSuggestions(st)
      store.appendAudit({ type: 'discovery_run', candidates: fresh.length, parsed: arr.length, status: 'ok' })
      return { ok: true, candidates: fresh.length, ids: fresh.map((x) => x.id) }
    } catch (e) {
      st.lastRunAt = now
      st.lastRunStatus = 'error: ' + String(e?.message || e).slice(0, 140)
      st.updatedAt = now
      expireSuggestions(st, now)
      store.saveSuggestions(st)
      store.appendAudit({ type: 'discovery_error', error: String(e?.message || e).slice(0, 160) })
      return { ok: false, error: String(e?.message || e) }
    } finally { discoveryActive = false }
  }

  // 每天最多正式提 1 条：取最早的 pending，标 offered 并记当天日期。
  function takeSuggestionToOffer(now = Date.now()) {
    const st = store.loadSuggestions()
    let changed = expireSuggestions(st, now)
    const today = localDateString(new Date(now))
    let offer = null
    const pausedByRejects = st.pausedUntil && now < Number(st.pausedUntil)
    if (!pausedByRejects && st.lastOfferedDate !== today && !(st.items || []).some((sg) => sg.status === 'offered')) {
      const next = (st.items || []).find((sg) => sg.status === 'pending')
      if (next) {
        offer = { id: next.id, prevLastOfferedDate: st.lastOfferedDate || '', offeredAt: now }
        next.status = 'offered'
        next.offeredAt = now
        st.lastOfferedDate = today
        changed = true
      }
    }
    if (changed) {
      st.updatedAt = now
      store.saveSuggestions(st)
      if (offer) store.appendAudit({ type: 'suggestion_offered', id: offer.id })
    }
    return offer ? { ...offer, item: (st.items || []).find((x) => x.id === offer.id) } : null
  }

  function revertSuggestionOffer(offer) {
    if (!offer) return
    const st = store.loadSuggestions()
    const it = (st.items || []).find((x) => x.id === offer.id)
    if (it && it.status === 'offered' && Number(it.offeredAt) === Number(offer.offeredAt)) { it.status = 'pending'; it.offeredAt = 0 }
    st.lastOfferedDate = offer.prevLastOfferedDate || ''
    st.updatedAt = Date.now()
    store.saveSuggestions(st)
  }

  function suggestionPrompt(offer) {
    const s = offer.item
    if (!s) return ''
    const rel = (s.relatedTaskIds || []).length ? `\n- 可能关联的现有任务：${s.relatedTaskIds.join(', ')}` : ''
    return `\n\n【主动建议 · 顺带一提（今天唯一 1 条）】\n系统今天从已有任务/关注/台账里筛出一条可能「值得做」的事（建议 id=${s.id}）。请你只在汇报末尾用一小段告诉老板：「发现了什么值得做、为什么」，最后问他要不要做（回「做」或「不做」即可）。\n- 标题：${s.title}\n- 为什么值得做：${s.why}\n- 证据：${s.evidence}${rel}\n- 建议下一步：${s.nextStep || '（由你给出一句具体建议）'}\n注意：**只提一嘴——不要先去调研、不要调用额外工具、不要派活或动手**；调研要花 token，等老板同意后才开始。老板若回「做/不做」，请调用 dazongguan_suggestions action=respond {id:"${s.id}", decision:"accept"|"reject"}，并按工具返回的指示继续。`
  }

  function listSuggestions() { return store.loadSuggestions() }

  function resumeSuggestions() {
    const st = store.loadSuggestions()
    st.pausedUntil = 0
    st.rejectStreak = 0
    st.updatedAt = Date.now()
    store.saveSuggestions(st)
    store.appendAudit({ type: 'suggestion_resumed' })
    return { ok: true }
  }

  function respondSuggestion(input = {}) {
    const id = String(input.id || '')
    const decision = String(input.decision || '').toLowerCase()
    if (!['accept', 'reject'].includes(decision)) throw new Error('decision 只能是 accept 或 reject')
    const st = store.loadSuggestions()
    const sg = (st.items || []).find((x) => x.id === id)
    if (!sg) throw new Error('没有这条主动建议：' + id)
    if (sg.status === 'accepted' || sg.status === 'rejected') return { ok: true, already: true, text: `这条建议已经处理过（${sg.status === 'accepted' ? '已采纳' : '已拒绝'}）。` }
    if (sg.status === 'expired') return { ok: false, text: '这条建议已过期（超过 3 天没回应），不要再提；如老板现在想做，请按他新的指示直接处理。' }

    const now = Date.now()
    sg.respondedAt = now
    let text = ''
    let taskId = ''
    let linked = false
    let paused = false
    if (decision === 'reject') {
      sg.status = 'rejected'
      sg.rejectedAt = now
      sg.rejectNote = clip(input.note || '', 100)
      st.rejectStreak = (Number(st.rejectStreak) || 0) + 1
      if (st.rejectStreak >= 3) {
        st.pausedUntil = now + 7 * 86400000
        st.rejectStreak = 0
        text = '已记下：不做。连续 3 次拒绝，主动建议先暂停 7 天（期间不再找、也不再提）；想提前恢复可以跟大总管说「继续找值得做的事」。'
      } else {
        text = `已记下：不做。同类建议 14 天内不再提（已连续拒绝 ${st.rejectStreak} 次，连续 3 次会自动暂停 7 天）。`
      }
    } else {
      sg.status = 'accepted'
      st.rejectStreak = 0
      const tasks = store.loadTasks()
      const open = (sg.relatedTaskIds || []).map((tid) => tasks.find((t) => t.id === tid)).filter(Boolean).find((t) => ['todo', 'doing', 'waiting', 'review', 'paused'].includes(t.status) && !t.archived)
      if (open) {
        linked = true
        taskId = open.id
        paused = open.status === 'paused'
        open.notes = (String(open.notes || '') + `\n【主动建议已采纳 ${new Date(now).toLocaleString('zh-CN', { hour12: false })}】${sg.why}${sg.nextStep ? '｜建议：' + sg.nextStep : ''}｜证据：${sg.evidence}`).slice(0, 4000)
        if (!paused && !open.nextStep) open.nextStep = sg.nextStep || sg.why
        open.updatedAt = now
        store.saveTasks(tasks)
        try {
          const doss = store.loadDossiers()
          const d = doss[open.id]
          if (d) {
            d.changes = (String(d.changes || '') + `\n【外部参考/主动建议 ${new Date(now).toLocaleString('zh-CN', { hour12: false })}】${sg.why}${sg.nextStep ? '｜建议：' + sg.nextStep : ''}｜证据：${sg.evidence}`).slice(0, 4000)
            d.sources = [...new Set([...(d.sources || []), '主动建议 ' + sg.id])].slice(0, 30)
            d.updatedAt = now
            store.saveDossiers(doss)
          }
        } catch { /* dossier 更新不影响采纳 */ }
        text = paused
          ? `已采纳，原任务 ${taskId} 当前是暂停；参考已记入它的备注/档案。未自动解冻；请和老板确认是否解冻或另做。`
          : `已采纳，参考/下一步已记入原任务 ${taskId} 的备注/档案。请按原任务的原负责 agent 原会话续接处理（不要重复建任务）；先按老板同意范围调研/动手。`
      } else {
        taskId = 'task-proactive-' + String(sg.id).replace(/^sg:/, '') + '-' + now.toString(36).slice(-4)
        store.upsertTask({
          id: taskId,
          title: clip(sg.title, 90),
          status: 'doing',
          source: 'proactive',
          agent: sg.agent || '大总管',
          nextStep: sg.nextStep || sg.why,
          notes: `【来自主动建议】${sg.why}\n证据：${sg.evidence}`,
          evidence: sg.evidence,
        })
        text = `已采纳，转成正式任务 ${taskId}。请按正常流程：需要调研/派活时用 dazongguan_dossier / dazongguan_dispatch；不要重复建档。`
      }
      sg.acceptedTaskId = taskId
    }
    st.updatedAt = now
    store.saveSuggestions(st)
    store.appendAudit({ type: 'suggestion_responded', id: sg.id, decision, taskId, linked, paused })
    return { ok: true, taskId, linked, paused, decision, text }
  }

  return {
    listWatches, saveWatch, removeWatch, queueDueWatches, rollbackQueuedWatches, watchQueuePrompt, recordWatch, ensureInitialWatches,
    maybeRunDiscovery, takeSuggestionToOffer, revertSuggestionOffer, suggestionPrompt, listSuggestions, respondSuggestion, resumeSuggestions,
    TYPE_LABEL,
  }
}
