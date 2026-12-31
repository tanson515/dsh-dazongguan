import './isolate-env.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sanitizeProbe, probeLabel, runProbe, sweepTaskRuntime, workItemsDue, buildRuntimeWorkBlock, markWorkDispatched, receiptWorkItem, listOpenWorkItems, ensureWorkItem, reconcileRuntimeWorkItems } from '../lib/task-runtime.js'
import { buildResumeReviewBlock } from '../lib/resume.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok - ' + name) }
  catch (e) { console.error('FAIL - ' + name + ' \n  ' + (e?.stack || e)); process.exitCode = 1 }
}

function memStore(tasks = []) {
  const data = { tasks: structuredClone(tasks), runtime: { version: 1, updatedAt: 0, items: [] }, audit: [] }
  return {
    data,
    loadTasks: () => structuredClone(data.tasks),
    upsertTask(t) {
      const i = data.tasks.findIndex((x) => x.id === t.id)
      if (i >= 0) data.tasks[i] = { ...data.tasks[i], ...structuredClone(t), updatedAt: Date.now() }
      else data.tasks.push({ createdAt: Date.now(), updatedAt: Date.now(), ...structuredClone(t) })
      return structuredClone(i >= 0 ? data.tasks[i] : data.tasks.at(-1))
    },
    patchTask(id, patch, opts = {}) {
      const i = data.tasks.findIndex((x) => x.id === id)
      if (i < 0) return null
      data.tasks[i] = { ...data.tasks[i], ...structuredClone(patch) }
      if (opts.touch === true) data.tasks[i].updatedAt = Number(opts.at) || Date.now()
      return structuredClone(data.tasks[i])
    },
    appendAudit(e) { data.audit.push({ ts: Date.now(), ...e }) },
    loadRuntime: () => structuredClone(data.runtime),
    saveRuntime(r) { data.runtime = structuredClone(r) },
    // 测试夹具默认 auto，保留旧探针用例；显式 manual/observe 的分支在下方单独验证。
    loadSettings: () => ({ tasks: { defaultAdvancePolicy: 'auto' } }),
  }
}

await ok('N15 probe whitelist rejects arbitrary commands/non-local targets/invalid file paths; valid specs normalize', () => {
  assert.equal(sanitizeProbe({ kind: 'shell', command: 'rm -rf' }), null)
  assert.equal(sanitizeProbe({ kind: 'exec', cmd: 'whoami' }), null)
  assert.equal(sanitizeProbe({ kind: 'http', url: 'http://example.com/' }), null, 'http probe restricted to loopback')
  assert.equal(sanitizeProbe({ kind: 'http', url: 'file:///C:/Windows' }), null)
  assert.equal(sanitizeProbe({ kind: 'tcp', host: '8.8.8.8', port: 53 }), null)
  assert.equal(sanitizeProbe({ kind: 'file', path: 'relative.txt' }), null)
  assert.equal(sanitizeProbe({ kind: 'pythonModules', modules: [] }), null)
  assert.equal(sanitizeProbe({ kind: 'pythonModules', modules: ['requests; rm -rf /'] }), null)
  assert.equal(sanitizeProbe({ kind: 'pythonModules', modules: ['pkg.sub'] }), null, 'nested modules rejected: find_spec would import parent package')
  const py = sanitizeProbe({ kind: 'pythonModules', modules: ['requests', 'pip', 'requests'], executable: 'python' })
  assert.deepEqual(py.modules, ['requests', 'pip']); assert.equal(py.kind, 'pythonModules')
  const http = sanitizeProbe({ kind: 'http', url: 'http://127.0.0.1:4317/health', expectStatus: 200, extra: 'drop' })
  assert.equal(http.url, 'http://127.0.0.1:4317/health'); assert.equal(http.extra, undefined)
  assert.ok(probeLabel(py).includes('requests')); assert.ok(probeLabel({ kind: 'manual', question: '朋友是否已复测' }).includes('人工核查'))
  assert.equal(sanitizeProbe(JSON.stringify({ kind: 'file', path: path.resolve('package.json') })).kind, 'file')
  const fsOnce = sanitizeProbe({ kind: 'file', path: path.resolve('package.json') })
  assert.equal(sanitizeProbe(fsOnce).modifiedWithinMinutes, 0, 'sanitizing an already-normalized file probe is idempotent (0 must not clamp to 1)')
})

await ok('N15 real read-only probes: file/pythonModules met/not_met, manual never fakes met', async () => {
  const file = await runProbe({ kind: 'file', path: path.resolve('package.json') })
  assert.equal(file.state, 'met'); assert.ok(file.summary.includes('文件存在'))
  const missing = await runProbe({ kind: 'file', path: path.resolve('definitely-missing-n15-file.xyz') })
  assert.equal(missing.state, 'not_met')
  const py = await runProbe({ kind: 'pythonModules', modules: ['json', 'sys'] })
  assert.equal(py.state, 'met'); assert.ok(py.summary.includes('json'))
  const pyMissing = await runProbe({ kind: 'pythonModules', modules: ['definitely_missing_module_n15'] })
  assert.equal(pyMissing.state, 'not_met'); assert.ok(pyMissing.summary.includes('definitely_missing_module_n15'))
  const manual = await runProbe({ kind: 'manual', question: '朋友是否已用新链接复测' })
  assert.equal(manual.state, 'unknown'); assert.ok(manual.summary.includes('需人工核实'))
  assert.equal((await runProbe({ kind: 'shell', command: 'echo hi' })).state, 'error')
})

await ok('N15 deterministic sweep: met probe auto-resumes paused→doing + unique durable work item; receipt/dispatch cooldown', async () => {
  const now = Date.now()
  const store = memStore([{ id: 'rt-p1', title: '探针恢复测试', status: 'paused', agent: 'opencode', resumeWhen: '文件出现', resumeEveryMinutes: 60, resumeProbe: { kind: 'file', path: path.resolve('package.json') } }, { id: 'rt-done', title: '无关任务', status: 'done' }])
  let calls = 0
  const fakeProbe = async () => { calls += 1; return { state: 'met', summary: '探针确认文件已就绪' } }
  const r1 = await sweepTaskRuntime(store, now, { probe: fakeProbe })
  assert.equal(calls, 1); assert.equal(r1.probed, 1); assert.equal(r1.resumed, 1); assert.equal(r1.workCreated, 1)
  const t = store.loadTasks().find((x) => x.id === 'rt-p1')
  assert.equal(t.status, 'doing'); assert.equal(t.resumedBy, 'probe'); assert.equal(t.resumedAt, now)
  assert.equal(t.resumeCheckState, 'met'); assert.equal(t.resumeCheckNote, '探针确认文件已就绪'); assert.ok(t.activeWorkId)
  const open = listOpenWorkItems(store)
  assert.equal(open.length, 1); assert.equal(open[0].kind, 'resume'); assert.equal(open[0].taskId, 'rt-p1'); assert.equal(open[0].status, 'queued')
  assert.equal(open[0].taskId && t.updatedAt, now, 'real paused→doing transition does touch updatedAt')
  assert.ok(store.data.audit.some((a) => a.type === 'runtime_resumed') && store.data.audit.some((a) => a.type === 'runtime_work_created'))
  await sweepTaskRuntime(store, now + 1000, { probe: fakeProbe })
  assert.equal(calls, 1, 'already doing not probed again'); assert.equal(listOpenWorkItems(store).length, 1, 'no duplicate work item')
  const due = workItemsDue(store, now)
  const block = buildRuntimeWorkBlock(due)
  assert.ok(block.includes('【任务运行时工作单 · 必须处理') && block.includes(open[0].id) && block.includes('dazongguan_work action=receipt') && block.includes('outcome=done 或 blocked'))
  assert.equal(markWorkDispatched(store, [open[0].id], now), 1)
  assert.equal(workItemsDue(store, now + 60000).length, 0, 'dispatched item waits for receipt/cooldown')
  assert.equal(workItemsDue(store, now + 10 * 60000).length, 1, 'unreceipted item is re-delivered after cooldown')
  assert.equal(markWorkDispatched(store, [open[0].id], now + 10 * 60000), 1)
  assert.equal(workItemsDue(store, now + 29 * 60000).length, 0, 'second retry backs off to 20 minutes')
  assert.equal(workItemsDue(store, now + 30 * 60000).length, 1, 'exponential retry due after 20 minutes')
  assert.equal(receiptWorkItem(store, open[0].id, 'done', '已回原会话续派并核对').ok, true)
  assert.equal(listOpenWorkItems(store).length, 0)
  assert.equal(receiptWorkItem(store, open[0].id, 'done', '重复回执').ok, false)
  assert.ok(store.data.audit.some((a) => a.type === 'runtime_work_receipt'))
  assert.equal(store.loadTasks().find((x) => x.id === 'rt-p1').activeWorkId, '', 'done receipt clears stale activeWorkId')
})

await ok('N15 not_met stays paused with next check/backoff; error backs off; manual creates work item instead of faking success', async () => {
  const now = Date.now()
  const base = { title: '未满足测试', status: 'paused', updatedAt: 1798000000000, resumeProbe: { kind: 'file', path: path.resolve('missing-n15.xyz') }, resumeEveryMinutes: 30 }
  const store = memStore([{ ...base, id: 'rt-not' }, { ...base, id: 'rt-err' }, { ...base, id: 'rt-man', resumeProbe: { kind: 'manual', question: '朋友是否已复测' } }])
  let n = 0
  const p = async (probe) => {
    n += 1
    if (probe.kind === 'manual') return { state: 'unknown', summary: '需人工核实' }
    if (store.data.tasks.find((x) => x.id === 'rt-err') && probe.kind === 'file') {
      const one = store.data.tasks.find((x) => x.id === 'rt-not' && x.status === 'paused' && x.resumeCheckState === 'not_met')
      return one ? { state: 'error', summary: '探针临时错误' } : { state: 'not_met', summary: '文件还不存在' }
    }
    return { state: 'not_met', summary: '文件还不存在' }
  }
  await sweepTaskRuntime(store, now, { probe: p })
  let not = store.loadTasks().find((x) => x.id === 'rt-not'), err = store.loadTasks().find((x) => x.id === 'rt-err'), man = store.loadTasks().find((x) => x.id === 'rt-man')
  assert.equal(not.status, 'paused'); assert.equal(not.resumeCheckState, 'not_met'); assert.equal(not.resumeNextCheckAt, now + 30 * 60000)
  assert.equal(err.status, 'paused'); assert.equal(err.resumeCheckState, 'error'); assert.ok(err.resumeNextCheckAt <= now + 5 * 60000, 'error short backoff')
  assert.equal(man.status, 'paused'); assert.equal(man.resumeCheckState, 'unknown'); assert.ok(man.resumeNextCheckAt > now)
  assert.equal(not.updatedAt, 1798000000000, 'routine not_met probe must not touch updatedAt')
  assert.equal(err.updatedAt, 1798000000000, 'probe error must not touch updatedAt')
  const wi = listOpenWorkItems(store)
  assert.equal(wi.length, 1); assert.equal(wi[0].kind, 'manual_check'); assert.equal(wi[0].taskId, 'rt-man')
  assert.ok(wi[0].instruction.includes('朋友是否已复测'))
  const before = n
  await sweepTaskRuntime(store, now + 30000, { probe: p })
  assert.equal(n, before, 'all not due before nextCheckAt')
})

await ok('N15 doneProbe verification passes only on met; failure reopens task and creates verification work; retry after re-done', async () => {
  const now = Date.now()
  const store = memStore([{ id: 'rt-v', title: '完成验收测试', status: 'done', doneProbe: { kind: 'file', path: path.resolve('package.json') } }])
  const fail = await sweepTaskRuntime(store, now, { probe: async () => ({ state: 'not_met', summary: '验收文件还不存在' }) })
  assert.equal(fail.reopened, 1); assert.equal(fail.verified, 0)
  let t = store.loadTasks().find((x) => x.id === 'rt-v')
  assert.equal(t.status, 'doing'); assert.equal(t.verification.status, 'failed'); assert.ok(t.nextStep.includes('自动验收未通过'))
  assert.ok(t.nextStep.includes('验收文件还不存在'))
  const wi = listOpenWorkItems(store).find((x) => x.taskId === 'rt-v')
  assert.equal(wi.kind, 'verification_fix')
  assert.equal(t.activeWorkId, wi.id, 'verification failure work is linked to reopened task')
  await new Promise((r) => setTimeout(r, 5))
  store.upsertTask({ id: 'rt-v', status: 'done', nextStep: '重新说做完了' })
  const pass = await sweepTaskRuntime(store, now + 10, { probe: async () => ({ state: 'met', summary: '验收文件存在且有效' }) })
  assert.equal(pass.verified, 1); assert.equal(pass.reopened, 0)
  t = store.loadTasks().find((x) => x.id === 'rt-v')
  assert.equal(t.status, 'done'); assert.equal(t.verification.status, 'passed'); assert.equal(t.verification.summary, '验收文件存在且有效')
  assert.equal(t.activeWorkId, '')
  assert.equal(listOpenWorkItems(store).filter((x) => x.taskId === 'rt-v').length, 0, 'passing verification cancels stale fix work item')
  assert.equal(store.loadRuntime().items.find((x) => x.id === wi.id).status, 'cancelled')
  assert.ok(store.data.audit.some((a) => a.type === 'task_verified' && a.ok === true))
  assert.ok(store.data.audit.some((a) => a.type === 'task_reopened'))
  const noProbe = memStore([{ id: 'rt-legacy', title: '旧任务', status: 'done' }])
  const legacy = await sweepTaskRuntime(noProbe, Date.now(), { probe: async () => { throw new Error('should not probe legacy') } })
  assert.equal(legacy.verified, 0); assert.equal(legacy.reopened, 0); assert.equal(noProbe.loadTasks()[0].status, 'done')
  const manualDone = memStore([{ id: 'rt-manual-done', title: '人工验收项', status: 'done', doneProbe: { kind: 'manual', question: '老板验收' } }])
  const md = await sweepTaskRuntime(manualDone, Date.now(), { probe: async () => { throw new Error('manual doneProbe must not auto probe') } })
  assert.equal(md.verified, 0); assert.equal(md.reopened, 0); assert.equal(manualDone.loadTasks()[0].status, 'done', 'manual doneProbe ignored, human review stays boss-owned')
  const blockedFix = memStore([{ id: 'rt-v-block', title: '验收修复受阻', status: 'done', doneProbe: { kind: 'file', path: path.resolve('package.json') }, resumeEveryMinutes: 15 }])
  await sweepTaskRuntime(blockedFix, now, { probe: async () => ({ state: 'not_met', summary: '还没修好' }) })
  const fixWi = listOpenWorkItems(blockedFix).find((x) => x.taskId === 'rt-v-block')
  assert.equal(receiptWorkItem(blockedFix, fixWi.id, 'blocked', '原会话暂时联系不上', now).ok, true)
  const bt = blockedFix.loadTasks().find((x) => x.id === 'rt-v-block')
  assert.equal(bt.status, 'paused'); assert.equal(bt.activeWorkId, ''); assert.ok(bt.nextStep.includes('修复受阻'))
  assert.equal(bt.resumeNextCheckAt, now + 15 * 60000)
  assert.ok(blockedFix.data.audit.some((a) => a.type === 'runtime_verification_reverted'))
})

await ok('N15 blocked resume receipt rolls back a doing task to paused with delayed retry, never leaves fake running or hot-loops', async () => {
  const now = Date.now()
  const store = memStore([{ id: 'rt-block', title: '续派失败回退测试', status: 'paused', agent: 'opencode', resumeProbe: { kind: 'file', path: path.resolve('package.json') }, resumeEveryMinutes: 30, updatedAt: 123 }])
  await sweepTaskRuntime(store, now, { probe: async () => ({ state: 'met', summary: '条件满足' }) })
  let t = store.loadTasks().find((x) => x.id === 'rt-block'); const wi = listOpenWorkItems(store).find((x) => x.taskId === 'rt-block')
  assert.equal(t.status, 'doing'); assert.equal(t.activeWorkId, wi.id)
  assert.equal(receiptWorkItem(store, wi.id, 'blocked', '原会话暂时不可用，未派出去', now).ok, true)
  t = store.loadTasks().find((x) => x.id === 'rt-block')
  assert.equal(t.status, 'paused', 'blocked continuation cannot remain falsely doing')
  assert.equal(t.activeWorkId, ''); assert.equal(t.resumedBy, ''); assert.equal(t.resumedAt, 0)
  assert.ok(t.nextStep.includes('续派受阻') && t.resumeCheckNote.includes('原会话暂时不可用'))
  assert.equal(t.resumeNextCheckAt, now + 30 * 60000, 'retry waits configured period instead of hot looping')
  assert.ok(store.data.audit.some((a) => a.type === 'runtime_resume_reverted'))
  const calls = []
  await sweepTaskRuntime(store, now + 1000, { probe: async () => { calls.push(1); return { state: 'met', summary: 'should not run before retry' } } })
  assert.equal(calls.length, 0, 'not reprobed before retryAt')
  // 模型若在调用 receipt(blocked) 前已先把任务改回 paused，也必须被排到下次周期，不能因 met 每 tick 立刻复发。
  const retryAt = t.resumeNextCheckAt
  await sweepTaskRuntime(store, retryAt, { probe: async () => ({ state: 'met', summary: '再次满足' }) })
  const wi2 = listOpenWorkItems(store).find((x) => x.taskId === 'rt-block')
  store.patchTask('rt-block', { status: 'paused', nextStep: '模型已先暂停' }, { touch: true, at: retryAt })
  assert.equal(receiptWorkItem(store, wi2.id, 'blocked', '仍派不出去', retryAt).ok, true)
  t = store.loadTasks().find((x) => x.id === 'rt-block')
  assert.equal(t.status, 'paused'); assert.equal(t.activeWorkId, '')
  assert.equal(t.resumeNextCheckAt, retryAt + 30 * 60000, 'blocked receipt after model re-pause also delays retry')
  assert.ok(store.data.audit.some((a) => a.type === 'runtime_resume_reverted' && a.alreadyPaused === true))
})

await ok('N15 structured probe paused tasks leave N14 manual block, if probe is structured the runtime owns verification', () => {
  const b = buildResumeReviewBlock([{ id: 'rt-manual-probe', title: '有探针任务', status: 'paused', resumeProbe: { kind: 'file', path: 'D:/x' }, resumeCheckState: 'not_met', resumeCheckNote: '文件还不存在' }])
  assert.equal(b.paused, 0); assert.equal(b.structuredPaused, 1)
  assert.ok(b.text.includes('结构化探针暂停任务') && b.text.includes('rt-manual-probe'))
  assert.ok(b.text.includes('未满足：文件还不存在') && b.text.includes('不要编造已实测或重复手查'), 'structured result shown; model must not fabricate/redo manual check')
  assert.ok(!b.text.includes('没有结构化探针的暂停任务'))
  const bad = buildResumeReviewBlock([{ id: 'rt-bad-probe', title: '伪结构化任务', status: 'paused', resumeProbe: { kind: 'http', url: 'http://example.com/' } }])
  assert.equal(bad.structuredPaused, 0); assert.equal(bad.paused, 1)
  assert.ok(bad.text.includes('没有结构化探针的暂停任务') && bad.text.includes('rt-bad-probe'), 'invalid/out-of-whitelist probe must fall back to N14 manual review, never be ignored by both paths')
})

await ok('N15 runtime capacity: probes run in bounded parallel pool with deadline guard; terminal pruning never drops queued work items', async () => {
  const now = Date.now()
  const tasks = [1, 2, 3, 4].map((n) => ({ id: 'rt-pool-' + n, title: '并发探针' + n, status: 'paused', resumeProbe: { kind: 'file', path: path.resolve('package.json') }, updatedAt: n }))
  const store = memStore(tasks)
  let active = 0, maxActive = 0
  const r = await sweepTaskRuntime(store, now, {
    concurrency: 2,
    probe: async () => {
      active += 1; maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 25))
      active -= 1
      return { state: 'met', summary: '并行探针满足' }
    },
  })
  assert.equal(r.resumed, 4); assert.equal(maxActive, 2, 'bounded pool uses at most concurrency 2')
  assert.equal(listOpenWorkItems(store).length, 4)
  const rtStore = memStore([])
  for (let i = 0; i < 505; i++) ensureWorkItem(rtStore, { dedupeKey: 'burst-' + i, taskId: 't-' + i, kind: 'manual_check', title: 'w' + i, instruction: 'x' }, now + i)
  assert.equal(listOpenWorkItems(rtStore).length, 505, 'all queued items retained even above 500; pruning only removes terminal items')
})

await ok('N15 orphan work orders are cancelled when their task is archived, deleted or already done, so E2 never chases a stale target', async () => {
  const now = Date.now()
  const store = memStore([
    { id: 'rt-arch', title: '将被归档', status: 'paused', resumeProbe: { kind: 'file', path: path.resolve('package.json') } },
    { id: 'rt-gone', title: '将被删除', status: 'paused', resumeProbe: { kind: 'file', path: path.resolve('package.json') } },
    { id: 'rt-finished', title: '已完成任务', status: 'paused', resumeProbe: { kind: 'file', path: path.resolve('package.json') } },
  ])
  await sweepTaskRuntime(store, now, { probe: async () => ({ state: 'met', summary: '都满足' }) })
  assert.equal(listOpenWorkItems(store).length, 3)
  store.patchTask('rt-arch', { archived: true }, { touch: true, at: now + 1 })
  store.patchTask('rt-finished', { status: 'done' }, { touch: true, at: now + 1 })
  store.data.tasks = store.data.tasks.filter((t) => t.id !== 'rt-gone')
  assert.equal(reconcileRuntimeWorkItems(store, now + 2), 3)
  assert.equal(listOpenWorkItems(store).length, 0); assert.equal(workItemsDue(store, now + 1000).length, 0)
  assert.equal(store.loadTasks().find((t) => t.id === 'rt-finished').activeWorkId, '', 'cancelled orphan clears activeWorkId on a still-present completed task')
  const all = store.loadRuntime().items
  assert.ok(all.every((x) => x.status === 'cancelled'))
  const audits = store.data.audit.filter((a) => a.type === 'runtime_work_cancelled')
  assert.equal(audits.length, 3); assert.ok(audits.every((a) => a.reason.includes('工作单自动作废')))
  assert.equal(receiptWorkItem(store, all[0].id, 'done', '迟到回执').ok, false)
})

await ok('advancePolicy manual/observe/ambiguous stops automatic resume & doneProbe verification; only auto tasks probe', async () => {
  const now = Date.now()
  const basePaused = { status: 'paused', resumeProbe: { kind: 'file', path: path.resolve('package.json') }, resumeEveryMinutes: 60 }
  const store = memStore([
    { ...basePaused, id: 'rt-auto', title: '自动任务', advancePolicy: 'auto' },
    { ...basePaused, id: 'rt-manual', title: '手动任务', advancePolicy: 'manual' },
    { ...basePaused, id: 'rt-observe', title: '观察任务', advancePolicy: 'observe' },
    { ...basePaused, id: 'rt-ambig', title: '歧义任务', advancePolicy: 'auto', syncConflict: { ambiguous: true } },
    { id: 'rt-done-auto', title: '自动验收', status: 'done', advancePolicy: 'auto', doneProbe: { kind: 'file', path: path.resolve('package.json') } },
    { id: 'rt-done-manual', title: '手动验收', status: 'done', advancePolicy: 'manual', doneProbe: { kind: 'file', path: path.resolve('package.json') } },
  ])
  const probed = []
  const r = await sweepTaskRuntime(store, now, { probe: async (p) => { probed.push(p.kind + ':' + probed.length); return { state: 'met', summary: '满足' } } })
  assert.equal(probed.length, 2, 'only explicit-auto paused task and explicit-auto done task are probed')
  assert.equal(r.resumed, 1); assert.equal(r.verified, 1)
  const byId = new Map(store.loadTasks().map((t) => [t.id, t]))
  assert.equal(byId.get('rt-auto').status, 'doing')
  assert.equal(byId.get('rt-manual').status, 'paused')
  assert.equal(byId.get('rt-observe').status, 'paused')
  assert.equal(byId.get('rt-ambig').status, 'paused')
  assert.equal(byId.get('rt-done-auto').verification.status, 'passed')
  assert.equal(byId.get('rt-done-manual').verification, undefined, 'manual doneProbe is not run by default')
})

await ok('opencode review regression: pinned status blocks runtime resume and doneProbe reopen; task is not even probed', async () => {
  const now = Date.now()
  const store = memStore([
    { id: 'rt-pin-paused', title: '锁定暂停', status: 'paused', advancePolicy: 'auto', pinnedFields: ['status'], resumeProbe: { kind: 'file', path: path.resolve('package.json') }, resumeEveryMinutes: 60 },
    { id: 'rt-pin-done', title: '锁定完成', status: 'done', advancePolicy: 'auto', pinnedFields: ['status'], doneProbe: { kind: 'file', path: path.resolve('package.json') } },
  ])
  let probed = 0
  const r = await sweepTaskRuntime(store, now, { probe: async () => { probed += 1; return { state: 'met', summary: '满足' } } })
  assert.equal(probed, 0, 'pinned status tasks must not run automatic probes')
  assert.equal(r.resumed, 0); assert.equal(r.verified, 0); assert.equal(r.reopened, 0)
  const byId = new Map(store.loadTasks().map((t) => [t.id, t]))
  assert.equal(byId.get('rt-pin-paused').status, 'paused')
  assert.equal(byId.get('rt-pin-done').status, 'done')
  assert.equal(byId.get('rt-pin-done').verification, undefined)
  assert.equal(store.loadRuntime().items.length, 0)
})

await ok('opencode review regression: probe result rechecks latest policy/pin after await; stale met/not_met cannot resume or reopen', async () => {
  const now = Date.now()
  // 1) 暂停任务探针运行期间默认策略被改成 manual（任务本身无显式策略）：回写前重读设置挡下。
  const pausedStore = memStore([{ id: 'rt-race-policy', title: '异步改策略', status: 'paused', resumeProbe: { kind: 'file', path: path.resolve('package.json') }, resumeEveryMinutes: 60 }])
  let defaultPolicy = 'auto'
  pausedStore.loadSettings = () => ({ tasks: { defaultAdvancePolicy: defaultPolicy } })
  const r1 = await sweepTaskRuntime(pausedStore, now, { probe: async () => { defaultPolicy = 'manual'; return { state: 'met', summary: '满足' } } })
  assert.equal(r1.probed, 1); assert.equal(r1.resumed, 0)
  assert.equal(pausedStore.loadTasks()[0].status, 'paused', 'policy changed during probe: must not resume')
  assert.equal(pausedStore.loadTasks()[0].resumeCheckState, undefined, 'blocked recheck does not write probe back')
  assert.equal(pausedStore.loadRuntime().items.length, 0, 'no resume work item for blocked task')
  assert.ok(pausedStore.data.audit.some((a) => a.type === 'runtime_policy_recheck_blocked' && a.taskId === 'rt-race-policy' && a.stage === 'resume' && a.policy === 'manual'))
  // 2) done 任务验收探针运行期间被锁定 status：probe not_met 不得重开/建工作单。
  const doneStore = memStore([{ id: 'rt-race-pin', title: '异步加锁', status: 'done', advancePolicy: 'auto', doneProbe: { kind: 'file', path: path.resolve('package.json') } }])
  const r2 = await sweepTaskRuntime(doneStore, now, { probe: async () => { doneStore.data.tasks[0].pinnedFields = ['status']; return { state: 'not_met', summary: '还没修好' } } })
  assert.equal(r2.probed, 0); assert.equal(r2.reopened, 0); assert.equal(r2.verified, 0)
  assert.equal(doneStore.loadTasks()[0].status, 'done')
  assert.equal(doneStore.loadTasks()[0].verification, undefined)
  assert.equal(doneStore.loadRuntime().items.length, 0)
  assert.ok(doneStore.data.audit.some((a) => a.type === 'runtime_policy_recheck_blocked' && a.taskId === 'rt-race-pin' && a.stage === 'done' && a.pinnedStatus === true))
})

await ok('opencode round2 P2-A: runtime resume/reopen preserves pinned nextStep and writes nextStep conflict', async () => {
  const now = Date.now()
  const store = memStore([
    { id: 'rt-pin-next-paused', title: '锁定下一步暂停', status: 'paused', advancePolicy: 'auto', pinnedFields: ['nextStep'], nextStep: '人工锁定下一步', resumeNextStep: '探针建议下一步', resumeProbe: { kind: 'file', path: path.resolve('package.json') }, resumeEveryMinutes: 60 },
    { id: 'rt-pin-next-same', title: '锁定下一步相同值', status: 'paused', advancePolicy: 'auto', pinnedFields: ['nextStep'], nextStep: '相同下一步', resumeNextStep: '相同下一步', resumeProbe: { kind: 'file', path: path.resolve('package.json') }, resumeEveryMinutes: 60 },
    { id: 'rt-pin-next-done', title: '锁定下一步验收', status: 'done', advancePolicy: 'auto', pinnedFields: ['nextStep'], nextStep: '人工锁定下一步', doneProbe: { kind: 'file', path: path.resolve('package.json') } },
  ])
  let calls = 0
  const r = await sweepTaskRuntime(store, now, { probe: async () => { calls += 1; return calls <= 2 ? { state: 'met', summary: '恢复条件满足' } : { state: 'not_met', summary: '验收未通过' } } })
  assert.equal(calls, 3)
  const byId = new Map(store.loadTasks().map((t) => [t.id, t]))
  const resumed = byId.get('rt-pin-next-paused')
  assert.equal(resumed.status, 'doing'); assert.equal(r.resumed, 2)
  assert.equal(resumed.nextStep, '人工锁定下一步', 'paused→doing keeps pinned nextStep')
  assert.ok(resumed.syncConflict?.fields?.includes('nextStep'))
  const same = byId.get('rt-pin-next-same')
  assert.equal(same.status, 'doing'); assert.equal(same.nextStep, '相同下一步')
  assert.ok(!same.syncConflict || !(same.syncConflict.fields || []).includes('nextStep'), 'same pinned nextStep value must not be flagged as a conflict')
  const reopened = byId.get('rt-pin-next-done')
  assert.equal(reopened.status, 'doing'); assert.equal(r.reopened, 1)
  assert.equal(reopened.nextStep, '人工锁定下一步', 'verification failure reopen keeps pinned nextStep')
  assert.ok(reopened.syncConflict?.fields?.includes('nextStep'))
})

console.log(`\n${passed} task-runtime checks passed`)
