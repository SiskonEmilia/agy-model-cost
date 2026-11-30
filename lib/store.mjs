/**
 * Cost-map store, custom mapping rules, and report/session aggregation.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import {
  count, dailySeries, dayKey, hourBuckets, indexCostMap, perMillion, phaseAt,
  priceUsage, rangeWindow, resolveKey, standardRates,
} from './pricing.mjs'
import { scanAllConversations } from './scanner.mjs'

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLED_COST_MAP_PATH = join(PACKAGE_DIR, 'data', 'cost-map.json')
const LITELLM_COST_MAP_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

/**
 * Default data directory when `--data-dir` is not provided.
 * @returns {string}
 */
export function getDefaultDataDir() {
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-model-cost')
}

const EFFORT_SUFFIX_RE = /(?:-tiered)?-(?:low|medium|high|xhigh|minimal|none|max|thinking)$|-tiered$/i

/**
 * Strip trailing thinking-effort / tiered suffix (e.g. `gemini-2.5-pro-high` or `gemini-4-hydrogen-tiered-high`).
 * @param {string} model
 * @returns {string}
 */
export function stripEffortSuffix(model) {
  return typeof model === 'string' ? model.replace(EFFORT_SUFFIX_RE, '') : ''
}

function zeroTotals() {
  return {
    cost: 0,
    peakCost: 0,
    offPeakCost: 0,
    flatCost: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    calls: 0,
    turns: 0,
    unpricedCalls: 0,
  }
}

function addPricedCall(target, row, priced) {
  target.calls += 1
  target.input += row.usage.input
  target.cacheRead += row.usage.cacheRead
  target.cacheWrite += row.usage.cacheWrite
  target.output += row.usage.output
  if (!priced.priced) {
    target.unpricedCalls += 1
    return
  }
  target.cost += priced.cost
  if (priced.phase === 'offpeak') target.offPeakCost += priced.cost
  else if (priced.phase === 'peak') target.peakCost += priced.cost
  else target.flatCost += priced.cost
}

export class CostStore {
  /**
   * @param {{dataDir?:string,antigravityHome?:string}} options
   */
  constructor(options = {}) {
    this.dataDir = options.dataDir || getDefaultDataDir()
    this.antigravityHome = options.antigravityHome
    this.rulesPath = join(this.dataDir, 'rules.json')
    this.customCostMapPath = join(this.dataDir, 'cost-map.json')
    this.index = null
    this.costMapMeta = { source: 'bundled', generatedAt: null, count: 0 }
    this.rules = []
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true })
    await this.loadCostMap()
    await this.loadRules()
  }

  async loadCostMap() {
    let raw = null
    let source = 'bundled'
    try {
      raw = JSON.parse(await readFile(this.customCostMapPath, 'utf8'))
      source = 'refreshed'
    } catch {
      raw = JSON.parse(await readFile(BUNDLED_COST_MAP_PATH, 'utf8'))
    }
    const entries = raw && typeof raw.entries === 'object' ? raw.entries : raw
    this.index = indexCostMap(entries)
    this.costMapMeta = {
      source,
      generatedAt: raw?.generatedAt || null,
      count: this.index.entries.size,
    }
  }

  async loadRules() {
    try {
      const parsed = JSON.parse(await readFile(this.rulesPath, 'utf8'))
      if (Array.isArray(parsed)) {
        this.rules = parsed.filter(r => r && typeof r.model === 'string' && typeof r.key === 'string')
        return
      }
    } catch {
      // no rules file yet
    }
    this.rules = []
  }

  async saveRules() {
    await mkdir(this.dataDir, { recursive: true })
    await writeFile(this.rulesPath, JSON.stringify(this.rules, null, 2))
  }

  /**
   * Set or remove a custom mapping rule for `(provider, model) -> key`.
   * @param {{provider?:string,model:string,key?:string|null}} params
   */
  async setMapping({ provider = '*', model, key }) {
    if (!model) throw new Error('model is required')
    this.rules = this.rules.filter(r => !(r.model === model && (r.provider || '*') === provider))
    if (key && key.trim()) {
      this.rules.push({ provider, model, key: key.trim() })
    }
    await this.saveRules()
    return this.rules
  }

  /**
   * Fetch the latest LiteLLM Model Cost Map from GitHub and cache it locally.
   */
  async refreshCostMap() {
    const res = await fetch(LITELLM_COST_MAP_URL)
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching LiteLLM cost map`)
    const entries = await res.json()
    delete entries.sample_spec
    const payload = {
      source: 'litellm',
      sourceUrl: LITELLM_COST_MAP_URL,
      generatedAt: new Date().toISOString(),
      entries,
    }
    await mkdir(this.dataDir, { recursive: true })
    await writeFile(this.customCostMapPath, JSON.stringify(payload))
    await this.loadCostMap()
    return this.costMapMeta
  }

  /**
   * Search available cost-map keys.
   * @param {string} query
   * @param {number} limit
   */
  searchCostMap(query = '', limit = 30) {
    const q = query.trim().toLowerCase()
    const results = []
    for (const [key, entry] of this.index.entries) {
      if (q && !key.toLowerCase().includes(q)) continue
      results.push({
        key,
        rates: perMillion(standardRates(entry)),
        hasOffPeak: Boolean(entry.offPeak),
      })
      if (results.length >= limit) break
    }
    return results
  }

  /**
   * Price one call row using the loaded cost map and custom rules.
   * Falls back to stripping trailing thinking-effort suffixes (e.g. `-medium`, `-high`).
   */
  priceRow(row) {
    let resolution = resolveKey(this.index, row.provider, row.model, this.rules)
    if (!resolution) {
      const baseModel = stripEffortSuffix(row.model)
      if (baseModel && baseModel !== row.model) {
        resolution = resolveKey(this.index, row.provider, baseModel, this.rules)
        if (!resolution && Array.isArray(this.rules) && this.rules.length > 0) {
          const lowerBase = baseModel.toLowerCase()
          const lowerProv = typeof row.provider === 'string' ? row.provider.toLowerCase() : null
          const siblingRule = this.rules.find((r) => {
            const rProv = (r.provider || '*').toLowerCase()
            const provMatch = rProv === '*' || (lowerProv !== null && rProv === lowerProv)
            return provMatch && stripEffortSuffix(r.model).toLowerCase() === lowerBase
          })
          if (siblingRule) {
            resolution = resolveKey(this.index, row.provider, siblingRule.model, this.rules)
          }
        }
      }
    }
    const entry = resolution ? resolution.entry : null
    if (!entry) {
      return {
        priced: false,
        cost: 0,
        phase: 'flat',
        resolution: {
          key: null,
          status: 'unpriced',
          source: 'none',
          candidates: [],
        },
        rates: null,
        entry: null,
      }
    }
    const priced = priceUsage(entry, {
      inputTokens: row.usage.input,
      outputTokens: row.usage.output,
      cacheReadTokens: row.usage.cacheRead,
      cacheWriteTokens: row.usage.cacheWrite,
    }, row.timeMs)
    return {
      priced: true,
      ...priced,
      resolution: {
        key: resolution.key,
        status: resolution.ambiguous ? 'ambiguous' : 'matched',
        source: resolution.via,
        candidates: resolution.candidates || [],
      },
      entry,
    }
  }

  /**
   * Build a global report across all Antigravity conversations.
   * @param {{range?:string,groupBy?:string,excludedProviders?:string[]}} options
   */
  async getReport(options = {}) {
    if (!this.index) await this.init()
    const rangeId = options.range || 'all'
    const groupBy = options.groupBy || 'model'
    const excluded = new Set(options.excludedProviders || [])
    const now = Date.now()
    const window = rangeWindow(rangeId, now)

    const conversations = await scanAllConversations({
      antigravityHome: this.antigravityHome,
      dataDir: this.dataDir,
    })

    const totals = zeroTotals()
    const providerMap = new Map()
    const groupMap = new Map()
    const dayMap = new Map()
    const mappingMap = new Map()
    const callsInWindow = []
    let cachedCount = 0

    for (const conv of conversations) {
      if (conv.fromCache) cachedCount += 1
      let convHasIncludedCall = false
      for (const row of conv.rows) {
        const routeKey = `${row.provider}\0${row.model}`
        const priced = this.priceRow(row)
        if (!mappingMap.has(routeKey)) {
          const entry = priced.entry
          const phaseInfo = entry ? phaseAt(entry, now) : { state: 'flat', nextAt: null }
          mappingMap.set(routeKey, {
            provider: row.provider,
            model: row.model,
            resolvedKey: priced.resolution.key,
            status: priced.resolution.status,
            source: priced.resolution.source,
            candidates: priced.resolution.candidates || [],
            rates: entry ? perMillion(standardRates(entry)) : null,
            phase: phaseInfo.state,
            calls: 0,
          })
        }
        mappingMap.get(routeKey).calls += 1

        if (window.start !== null && row.timeMs < window.start) continue
        if (window.end !== null && row.timeMs > window.end) continue

        if (!providerMap.has(row.provider)) {
          providerMap.set(row.provider, { provider: row.provider, ...zeroTotals(), excluded: excluded.has(row.provider) })
        }
        addPricedCall(providerMap.get(row.provider), row, priced)

        if (excluded.has(row.provider)) continue

        addPricedCall(totals, row, priced)
        convHasIncludedCall = true
        callsInWindow.push({
          time: row.timeMs,
          cost: priced.priced ? priced.cost : 0,
          phase: priced.phase,
          inputTokens: row.usage.input,
          outputTokens: row.usage.output,
          cacheReadTokens: row.usage.cacheRead,
          cacheWriteTokens: row.usage.cacheWrite,
        })

        const dk = row.timeMs > 0 ? dayKey(row.timeMs) : 'unknown'
        if (dk !== 'unknown') {
          if (!dayMap.has(dk)) {
            dayMap.set(dk, {
              date: dk,
              cost: 0,
              peakCost: 0,
              offpeakCost: 0,
              requests: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            })
          }
          const b = dayMap.get(dk)
          b.requests += 1
          b.inputTokens += row.usage.input
          b.cacheReadTokens += row.usage.cacheRead
          b.cacheWriteTokens += row.usage.cacheWrite
          b.outputTokens += row.usage.output
          if (priced.priced) {
            b.cost += priced.cost
            if (priced.phase === 'offpeak') b.offpeakCost += priced.cost
            else if (priced.phase === 'peak') b.peakCost += priced.cost
          }
        }

        let gKey, gLabel
        if (groupBy === 'provider') {
          gKey = row.provider
          gLabel = row.provider
        } else if (groupBy === 'conversation') {
          gKey = conv.id
          gLabel = conv.title
        } else if (groupBy === 'day') {
          gKey = dk
          gLabel = dk
        } else if (groupBy === 'phase') {
          gKey = priced.phase
          gLabel = priced.phase === 'offpeak' ? 'Off-Peak' : priced.phase === 'peak' ? 'Peak' : 'Standard'
        } else {
          gKey = row.model
          gLabel = row.model
        }
        if (!groupMap.has(gKey)) {
          groupMap.set(gKey, { key: gKey, label: gLabel, ...zeroTotals() })
        }
        addPricedCall(groupMap.get(gKey), row, priced)
      }
      if (convHasIncludedCall) {
        totals.turns += conv.turns || 0
      }
    }

    const groups = [...groupMap.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls)
    const providers = [...providerMap.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls)
    const mappings = [...mappingMap.values()].sort((a, b) => b.calls - a.calls)

    let seriesMode = 'daily'
    let series = dailySeries(dayMap, window)
    if (series.length === 1 && series[0].date) {
      seriesMode = 'hourly'
      series = hourBuckets(callsInWindow, series[0].date)
    }

    const conversationList = conversations.map(c => ({
      id: c.id,
      title: c.title,
      parentId: c.parentId,
      lastModifiedMs: c.lastModifiedMs,
      calls: c.rows.length,
    }))

    return {
      generatedAt: now,
      range: rangeId,
      groupBy,
      totals,
      providers,
      groups,
      seriesMode,
      series,
      mappings,
      conversations: conversationList,
      scanned: {
        total: conversations.length,
        cached: cachedCount,
      },
      costMap: this.costMapMeta,
      rules: this.rules,
    }
  }

  /**
   * Build a detailed cost report for a single conversation (including its subagents).
   * @param {string|null} [conversationId]
   * @param {{fallbackToLatest?:boolean}} [options]
   */
  async getConversationCost(conversationId, options = {}) {
    if (!this.index) await this.init()
    const fallbackToLatest = options.fallbackToLatest !== false
    const normalizedId = typeof conversationId === 'string' && conversationId.trim()
      ? conversationId.trim()
      : null
    const conversations = await scanAllConversations({
      antigravityHome: this.antigravityHome,
      dataDir: this.dataDir,
    })
    if (conversations.length === 0) {
      return { found: false, requestedId: normalizedId, conversations: [] }
    }

    const target = normalizedId
      ? conversations.find(c => c.id === normalizedId)
      : (fallbackToLatest ? conversations[0] : null)

    if (!target) {
      return {
        found: false,
        requestedId: normalizedId,
        conversations: conversations.map(c => ({
          id: c.id,
          title: c.title,
          lastModifiedMs: c.lastModifiedMs,
        })),
      }
    }

    const childrenByParent = new Map()
    for (const c of conversations) {
      if (!c.parentId) continue
      if (!childrenByParent.has(c.parentId)) childrenByParent.set(c.parentId, [])
      childrenByParent.get(c.parentId).push(c)
    }

    const collectSubtree = (rootId) => {
      const result = []
      const queue = [...(childrenByParent.get(rootId) || [])]
      const seen = new Set([rootId])
      while (queue.length > 0) {
        const child = queue.shift()
        if (seen.has(child.id)) continue
        seen.add(child.id)
        result.push(child)
        for (const grand of childrenByParent.get(child.id) || []) {
          queue.push(grand)
        }
      }
      return result
    }

    const summarizeConv = (conv) => {
      const totals = zeroTotals()
      const modelMap = new Map()
      const now = Date.now()
      for (const row of conv.rows) {
        const priced = this.priceRow(row)
        addPricedCall(totals, row, priced)
        if (!modelMap.has(row.model)) {
          const entry = priced.entry
          const phaseInfo = entry ? phaseAt(entry, now) : { state: 'flat', nextAt: null }
          modelMap.set(row.model, {
            provider: row.provider,
            model: row.model,
            resolvedKey: priced.resolution.key,
            status: priced.resolution.status,
            rates: entry ? perMillion(standardRates(entry)) : null,
            phase: phaseInfo.state,
            nextChangeMs: phaseInfo.nextAt,
            ...zeroTotals(),
          })
        }
        addPricedCall(modelMap.get(row.model), row, priced)
      }
      return {
        id: conv.id,
        title: conv.title,
        totals: { ...totals, turns: conv.turns || 0 },
        models: [...modelMap.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls),
      }
    }

    const selfSummary = summarizeConv(target)
    const subagents = collectSubtree(target.id).map(summarizeConv)
    const combinedTotals = zeroTotals()
    const dayMap = new Map()
    const callsInSession = []
    let maxTimeMs = 0

    for (const conv of [target, ...collectSubtree(target.id)]) {
      for (const row of conv.rows) {
        const priced = this.priceRow(row)
        if (row.timeMs > maxTimeMs) maxTimeMs = row.timeMs
        callsInSession.push({
          time: row.timeMs,
          cost: priced.priced ? priced.cost : 0,
          phase: priced.phase,
          inputTokens: row.usage.input,
          outputTokens: row.usage.output,
          cacheReadTokens: row.usage.cacheRead,
          cacheWriteTokens: row.usage.cacheWrite,
        })
        const dk = row.timeMs > 0 ? dayKey(row.timeMs) : 'unknown'
        if (dk !== 'unknown') {
          if (!dayMap.has(dk)) {
            dayMap.set(dk, {
              date: dk,
              cost: 0,
              peakCost: 0,
              offpeakCost: 0,
              requests: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            })
          }
          const b = dayMap.get(dk)
          b.requests += 1
          b.inputTokens += row.usage.input
          b.cacheReadTokens += row.usage.cacheRead
          b.cacheWriteTokens += row.usage.cacheWrite
          b.outputTokens += row.usage.output
          if (priced.priced) {
            b.cost += priced.cost
            if (priced.phase === 'offpeak') b.offpeakCost += priced.cost
            else if (priced.phase === 'peak') b.peakCost += priced.cost
          }
        }
      }
    }

    for (const part of [selfSummary, ...subagents]) {
      combinedTotals.cost += part.totals.cost
      combinedTotals.peakCost += part.totals.peakCost
      combinedTotals.offPeakCost += part.totals.offPeakCost
      combinedTotals.flatCost += part.totals.flatCost
      combinedTotals.input += part.totals.input
      combinedTotals.cacheRead += part.totals.cacheRead
      combinedTotals.cacheWrite += part.totals.cacheWrite
      combinedTotals.output += part.totals.output
      combinedTotals.calls += part.totals.calls
      combinedTotals.turns += part.totals.turns || 0
      combinedTotals.unpricedCalls += part.totals.unpricedCalls
    }

    let seriesMode = 'daily'
    let series = dayMap.size > 0
      ? dailySeries(dayMap, { id: 'all', start: null, end: maxTimeMs || Date.now() })
      : []
    if (series.length === 1 && series[0].date) {
      seriesMode = 'hourly'
      series = hourBuckets(callsInSession, series[0].date)
    }

    const lastRow = target.rows.length > 0 ? target.rows[target.rows.length - 1] : null
    let context = null
    if (lastRow) {
      const promptTokens = lastRow.usage.input + lastRow.usage.cacheRead + lastRow.usage.cacheWrite
      const outputTokens = lastRow.usage.output
      const currentTokens = promptTokens + outputTokens
      const pricedLast = this.priceRow(lastRow)
      const maxTokens = count(pricedLast.entry?.max_input_tokens) || count(pricedLast.entry?.max_tokens) || null
      const pct = maxTokens ? (currentTokens / maxTokens) * 100 : null
      context = {
        currentTokens,
        promptTokens,
        outputTokens,
        maxTokens,
        pct,
        model: lastRow.model,
      }
    }

    return {
      found: true,
      conversation: {
        id: target.id,
        title: target.title,
        workspaceUris: target.workspaceUris,
        lastModifiedMs: target.lastModifiedMs,
      },
      totals: combinedTotals,
      context,
      self: selfSummary,
      subagents,
      seriesMode,
      series,
      conversations: conversations.map(c => ({ id: c.id, title: c.title, lastModifiedMs: c.lastModifiedMs })),
    }
  }
}
