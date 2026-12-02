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
import { getAntigravityHome, loadConversationMetadata, scanAllConversations } from './scanner.mjs'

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

/**
 * Normalize a workspace URI or OS path for case-insensitive cross-platform comparison.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (!s) return ''
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '')
    try {
      s = decodeURIComponent(s)
    } catch {
      // keep raw if malformed percent-encoding
    }
    if (/^\/[a-zA-Z]:/.test(s)) s = s.slice(1)
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '')
  return s.toLowerCase()
}

function matchesWorkspaceFilter(candidateUris, filterSet) {
  if (!filterSet || filterSet.size === 0) return true
  if (!Array.isArray(candidateUris) || candidateUris.length === 0) return false
  for (const uri of candidateUris) {
    const norm = normalizeWorkspacePath(uri)
    if (norm && filterSet.has(norm)) return true
  }
  return false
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
    this.antigravityHome = options.antigravityHome || getAntigravityHome()
    this.rulesPath = join(this.dataDir, 'rules.json')
    this.customCostMapPath = join(this.dataDir, 'cost-map.json')
    this.activeConversationPath = join(this.dataDir, 'active-conversation.json')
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
   * Read the last active conversation hint written by lifecycle hooks.
   * @returns {Promise<{conversationId:string,hookEventName?:string|null,workspacePaths?:string[],updatedAt:number}|null>}
   */
  async readActiveConversation() {
    try {
      const parsed = JSON.parse(await readFile(this.activeConversationPath, 'utf8'))
      if (parsed && typeof parsed.conversationId === 'string' && parsed.conversationId.trim()) {
        return {
          conversationId: parsed.conversationId.trim(),
          hookEventName: typeof parsed.hookEventName === 'string' ? parsed.hookEventName : null,
          workspacePaths: Array.isArray(parsed.workspacePaths) ? parsed.workspacePaths : [],
          updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0,
        }
      }
    } catch {
      // no active-conversation hint yet
    }
    return null
  }

  /**
   * Resolve the best "Current Conversation" candidate using:
   * 1. Explicit host conversation ID (sidecar / URL / tool arg)
   * 2. Live updated conversation IDs (fs.watch / hook notify), root-normalized
   * 3. Active hook hint (`active-conversation.json`), root-normalized
   * 4. Most recently modified root conversation matching optional workspace URIs
   * 5. Most recently modified root conversation overall
   *
   * @param {Array<any>} conversations
   * @param {{hostConversationId?:string|null,workspaceUris?:string[],recentConversationIds?:string[]}} [options]
   */
  async resolveCurrentConversation(conversations, options = {}) {
    const convById = new Map()
    for (const c of conversations) convById.set(c.id, c)

    let metadataCache = null
    const getMetadata = () => {
      if (!metadataCache) {
        metadataCache = loadConversationMetadata(this.antigravityHome)
      }
      return metadataCache
    }

    const getTitle = (id) => {
      if (!id) return null
      return convById.get(id)?.title || getMetadata().get(id)?.title || null
    }

    const resolveRoot = (id) => {
      if (!id) return null
      let curr = id
      const seen = new Set()
      while (curr && !seen.has(curr)) {
        seen.add(curr)
        const parent = convById.get(curr)?.parentId || getMetadata().get(curr)?.parentId || ''
        if (!parent) break
        curr = parent
      }
      return curr
    }

    const hostId = typeof options.hostConversationId === 'string' && options.hostConversationId.trim()
      ? options.hostConversationId.trim()
      : null
    if (hostId) {
      return {
        id: hostId,
        title: getTitle(hostId),
        source: 'host',
        exact: true,
        waitingForNew: !convById.has(hostId),
      }
    }

    const filterSet = new Set(
      (Array.isArray(options.workspaceUris) ? options.workspaceUris : [])
        .map(normalizeWorkspacePath)
        .filter(Boolean),
    )

    const getWorkspaceUris = (id, fallbackPaths = []) => {
      const fromConv = convById.get(id)?.workspaceUris
      if (Array.isArray(fromConv) && fromConv.length > 0) return fromConv
      const fromMeta = getMetadata().get(id)?.workspaceUris
      if (Array.isArray(fromMeta) && fromMeta.length > 0) return fromMeta
      return Array.isArray(fallbackPaths) ? fallbackPaths : []
    }

    const matchesFilter = (id, fallbackPaths = []) => {
      if (filterSet.size === 0) return true
      const uris = getWorkspaceUris(id, fallbackPaths)
      if (uris.length === 0) return false
      return matchesWorkspaceFilter(uris, filterSet)
    }

    const latestRoot = conversations.find((c) => !c.parentId) || conversations[0] || null
    const latestWorkspaceRoot = filterSet.size > 0
      ? (
          conversations.find((c) => !c.parentId && matchesWorkspaceFilter(c.workspaceUris, filterSet)) ||
          conversations.find((c) => matchesWorkspaceFilter(c.workspaceUris, filterSet)) ||
          null
        )
      : null

    const recentIds = Array.isArray(options.recentConversationIds) ? options.recentConversationIds : []
    for (let i = recentIds.length - 1; i >= 0; i -= 1) {
      const rawId = recentIds[i]
      if (typeof rawId !== 'string' || !rawId.trim()) continue
      const rootId = resolveRoot(rawId.trim())
      if (!rootId) continue
      const uris = getWorkspaceUris(rootId)
      if (filterSet.size > 0 && uris.length > 0 && !matchesWorkspaceFilter(uris, filterSet)) continue
      return {
        id: rootId,
        title: getTitle(rootId),
        source: 'live',
        exact: false,
        waitingForNew: !convById.has(rootId),
      }
    }

    const active = await this.readActiveConversation()
    if (active?.conversationId) {
      const rootId = resolveRoot(active.conversationId)
      const activeConv = rootId ? convById.get(rootId) : null
      const candidateMatchesWorkspace = filterSet.size === 0 || matchesFilter(rootId, active.workspacePaths)
      if (rootId && candidateMatchesWorkspace) {
        const baseline = latestWorkspaceRoot || latestRoot
        if (activeConv) {
          const activeTime = Math.max(active.updatedAt || 0, activeConv.lastModifiedMs || 0)
          if (!baseline || activeTime >= (baseline.lastModifiedMs || 0) - 5_000) {
            return {
              id: rootId,
              title: activeConv.title,
              source: 'hook',
              exact: false,
              waitingForNew: false,
            }
          }
        } else if (Date.now() - (active.updatedAt || 0) < 5 * 60_000) {
          return {
            id: rootId,
            title: getTitle(rootId),
            source: 'hook',
            exact: false,
            waitingForNew: true,
          }
        }
      }
    }

    if (latestWorkspaceRoot) {
      return {
        id: latestWorkspaceRoot.id,
        title: latestWorkspaceRoot.title,
        source: 'workspace',
        exact: false,
        waitingForNew: false,
      }
    }

    if (latestRoot) {
      return {
        id: latestRoot.id,
        title: latestRoot.title,
        source: 'latest',
        exact: false,
        waitingForNew: false,
      }
    }

    return {
      id: null,
      title: null,
      source: null,
      exact: false,
      waitingForNew: false,
    }
  }

  /**
   * Build a detailed cost report for a single conversation (including its subagents).
   * @param {string|null} [conversationId]
   * @param {{fallbackToLatest?:boolean,followCurrent?:boolean,hostConversationId?:string|null,workspaceUris?:string[],recentConversationIds?:string[]}} [options]
   */
  async getConversationCost(conversationId, options = {}) {
    if (!this.index) await this.init()
    const fallbackToLatest = options.fallbackToLatest !== false
    const followCurrent = Boolean(options.followCurrent)
    const normalizedId = typeof conversationId === 'string' && conversationId.trim()
      ? conversationId.trim()
      : null
    const conversations = await scanAllConversations({
      antigravityHome: this.antigravityHome,
      dataDir: this.dataDir,
    })
    const activeInfo = await this.resolveCurrentConversation(conversations, {
      hostConversationId: options.hostConversationId ?? null,
      workspaceUris: options.workspaceUris,
      recentConversationIds: options.recentConversationIds,
    })

    const effectiveId = followCurrent && !normalizedId ? activeInfo.id : normalizedId
    const effectiveFallback = followCurrent && !normalizedId
      ? (!activeInfo.exact && !activeInfo.waitingForNew && fallbackToLatest)
      : fallbackToLatest

    if (conversations.length === 0) {
      return {
        found: false,
        requestedId: effectiveId,
        waitingForCurrent: Boolean(activeInfo.exact || activeInfo.waitingForNew),
        activeConversationId: activeInfo.id,
        activeConversationTitle: activeInfo.title,
        activeSource: activeInfo.source,
        conversations: [],
      }
    }

    const target = effectiveId
      ? conversations.find(c => c.id === effectiveId)
      : (effectiveFallback ? conversations[0] : null)

    if (!target) {
      return {
        found: false,
        requestedId: effectiveId,
        waitingForCurrent: Boolean(
          activeInfo.exact ||
          activeInfo.waitingForNew ||
          (!effectiveFallback && (Boolean(effectiveId) || followCurrent)),
        ),
        activeConversationId: activeInfo.id,
        activeConversationTitle: activeInfo.title,
        activeSource: activeInfo.source,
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
    const subtree = collectSubtree(target.id)
    const subagents = subtree.map(summarizeConv)
    const combinedTotals = zeroTotals()
    const combinedModelMap = new Map()
    const dayMap = new Map()
    const callsInSession = []
    let maxTimeMs = 0
    const now = Date.now()

    for (const conv of [target, ...subtree]) {
      const isSubagent = conv.id !== target.id
      for (const row of conv.rows) {
        const priced = this.priceRow(row)
        if (!combinedModelMap.has(row.model)) {
          const entry = priced.entry
          const phaseInfo = entry ? phaseAt(entry, now) : { state: 'flat', nextAt: null }
          combinedModelMap.set(row.model, {
            provider: row.provider,
            model: row.model,
            resolvedKey: priced.resolution.key,
            status: priced.resolution.status,
            rates: entry ? perMillion(standardRates(entry)) : null,
            phase: phaseInfo.state,
            nextChangeMs: phaseInfo.nextAt,
            subagentCalls: 0,
            subagentCost: 0,
            ...zeroTotals(),
          })
        }
        const modelRow = combinedModelMap.get(row.model)
        addPricedCall(modelRow, row, priced)
        if (isSubagent) {
          modelRow.subagentCalls += 1
          if (priced.priced) modelRow.subagentCost += priced.cost
        }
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
        compacted: Boolean(target.compacted),
      }
    }

    const combinedModels = [...combinedModelMap.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls)

    return {
      found: true,
      conversation: {
        id: target.id,
        title: target.title,
        workspaceUris: target.workspaceUris,
        lastModifiedMs: target.lastModifiedMs,
      },
      totals: combinedTotals,
      models: combinedModels,
      context,
      self: selfSummary,
      subagents,
      seriesMode,
      series,
      activeConversationId: activeInfo.id,
      activeConversationTitle: activeInfo.title,
      activeSource: activeInfo.source,
      conversations: conversations.map(c => ({ id: c.id, title: c.title, lastModifiedMs: c.lastModifiedMs })),
    }
  }
}
