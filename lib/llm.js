// LLM helper: uses the DSH default model (or the user's configured override)
// through the host `llm` service. Tracks token usage against a daily budget
// (0 = unlimited) and records usage in state.json.
import { localDateString } from './store.js'
import { randomUUID } from 'node:crypto'

export function createLlm(ctx, store) {
  const get = (name) => { try { return ctx.get(name) } catch { return undefined } }
  const reasoningEffortCache = new Map()

  function defaultSelection() {
    try {
      const sel = get('agentDefaultModel')?.currentSelection?.()
      if (sel && sel.provider && sel.model) return sel
    } catch { /* ignore */ }
    return null
  }

  function resolveModel(settings) {
    const sel = defaultSelection()
    return {
      provider: settings.llm.provider || sel?.provider || '',
      model: settings.llm.model || sel?.model || '',
    }
  }

  function budgetLeft(settings, state) {
    if (!settings.llm.enabled) return false
    if (!settings.llm.dailyBudget || settings.llm.dailyBudget <= 0) return true
    const today = localDateString()
    const used = state.llmDate === today ? state.llmTokensToday : 0
    return used < settings.llm.dailyBudget
  }

  // 单次 LLM 调用最多等 timeoutMs（默认 3 分钟）：流卡住时 abort，绝不让后台 job/巡检锁死
  async function complete(prompt, { system = '', maxTokens = 800, timeoutMs = 180000, reasoningEffort = '' } = {}) {
    const llm = get('llm')
    if (!llm || typeof llm.stream !== 'function') throw new Error('llm service unavailable')
    const settings = store.loadSettings()
    const state = store.loadState()
    if (!budgetLeft(settings, state)) throw new Error('LLM daily budget exhausted')
    const { provider, model } = resolveModel(settings)
    if (!provider || !model) throw new Error('no DSH default model')
    let resolvedEffort = ''
    if (reasoningEffort === 'lowest' && typeof llm.resolveModelInfo === 'function') {
      const key = provider + '|' + model
      try {
        if (reasoningEffortCache.has(key)) resolvedEffort = reasoningEffortCache.get(key) || ''
        else {
          const info = await llm.resolveModelInfo(provider, model)
          const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
          resolvedEffort = efforts.length && efforts[0]?.id != null ? String(efforts[0].id) : ''
          reasoningEffortCache.set(key, resolvedEffort)
        }
      } catch { resolvedEffort = '' }
    }
    const opts = {
      provider,
      model,
      // Stable call identity so providers like opencode-go attach x-opencode-session.
      sessionId: 'dazongguan',
      messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      signal: AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 180000)),
    }
    if (resolvedEffort) opts.reasoningEffort = resolvedEffort
    if (system) opts.system = system
    let text = ''
    let tokens = 0
    let finishKind = ''
    let usageDetail = null
    for await (const chunk of llm.stream(opts)) {
      if (chunk?.type === 'text-delta') text += chunk.text || ''
      else if (chunk?.type === 'usage') {
        const u = chunk.usage || {}
        usageDetail = { ...u }
        tokens += Number(u.totalTokens) || ((Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0))
      } else if (chunk?.type === 'finish') {
        finishKind = String(chunk.reason?.kind || '')
        if (finishKind === 'error' || finishKind === 'aborted') {
          // 适配器把失败/中止作为终态 chunk 返回而不是 throw —— 必须显式抛错，不能当成功返回半截文本
          throw new Error(chunk.reason?.failure?.message || ('llm finish ' + finishKind))
        }
      }
    }
    const today = localDateString()
    const st = store.loadState()
    if (st.llmDate !== today) { st.llmDate = today; st.llmTokensToday = 0 }
    st.llmTokensToday += tokens
    st.llmTotalTokens += tokens
    store.saveState(st)
    return { text: text.trim(), tokens, provider, model, finishKind, usage: usageDetail, reasoningEffort: resolvedEffort }
  }

  // One-sentence judgement: is this finding worth telling the user about?
  async function judge(candidate) {
    const prompt = [
      '你是一个主动助手「大总管」的判断层。下面是一条刚刚发现的信息，请判断它是否值得现在告诉用户（而不是每条都说）。',
      '只输出一个 JSON 对象，不要 markdown 代码块：{"worth": true|false, "score": 0-10, "reason": "一句话中文理由"}',
      `标题：${candidate.title}`,
      `来源：${candidate.source || ''}`,
      `摘要：${(candidate.summary || '').slice(0, 300)}`,
    ].join('\n')
    const r = await complete(prompt, { system: '你是简洁、有分寸的中文助手。', maxTokens: 200 })
    const m = r.text.match(/\{[\s\S]*\}/)
    if (!m) return { worth: true, score: null, reason: 'LLM 未返回 JSON，保留原判断' }
    try {
      const j = JSON.parse(m[0])
      return { worth: j.worth !== false, score: Number(j.score) || null, reason: String(j.reason || '').slice(0, 120) }
    } catch {
      return { worth: true, score: null, reason: 'LLM 输出无法解析，保留原判断' }
    }
  }

  return { complete, judge, budgetLeft, resolveModel, defaultSelection }
}
