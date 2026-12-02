import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SidecarApp, Response } from 'sidecar_sdk'
import { LiveCoordinator } from '../../lib/live.mjs'
import { fetchAccountUsage } from '../../lib/quota.mjs'
import { CostStore, getDefaultDataDir } from '../../lib/store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = join(__dirname, '..', '..')
const dataDir = process.env.PLUGIN_DATA || getDefaultDataDir()

const store = new CostStore({ dataDir })
await store.init()
const live = new LiveCoordinator({
  dataDir,
  antigravityHome: store.antigravityHome,
  enableHttpNotify: false,
})
await live.start()

const shutdown = async () => {
  await live.close()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

function parseExcludedProviders(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean)
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(',').map(s => s.trim()).filter(Boolean)
  }
  return []
}

function parseWorkspaceUris(raw) {
  if (Array.isArray(raw)) return raw.filter((s) => typeof s === 'string' && s.trim())
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.filter((s) => typeof s === 'string' && s.trim())
      } catch {
        // fall through to comma split
      }
    }
    return trimmed.split(',').map(s => s.trim()).filter(Boolean)
  }
  return []
}

function resolveHostId(data, app) {
  if (typeof data?.hostConversationId === 'string' && data.hostConversationId.trim()) {
    return data.hostConversationId.trim()
  }
  if (typeof app.config?.conversationId === 'string' && app.config.conversationId.trim()) {
    return app.config.conversationId.trim()
  }
  return null
}

function resolvePinnedId(data) {
  return typeof data?.conversationId === 'string' && data.conversationId.trim()
    ? data.conversationId.trim()
    : null
}

const app = new SidecarApp()

app.page('/', () => {
  const htmlPath = process.env.AGY_MODEL_COST_APP_HTML || join(PACKAGE_DIR, 'dist', 'index.html')
  const html = readFileSync(htmlPath, 'utf8')
  if (html.includes('/preload.js')) return html
  return html.replace('<head>', '<head>\n    <script src="/preload.js"></script>')
})

app.api('/api/init', async (data = {}) => {
  const hostConversationId = resolveHostId(data, app) || resolvePinnedId(data)
  const workspaceUris = parseWorkspaceUris(data.workspaceUris)
  const range = data.range || 'all'
  const groupBy = data.groupBy || 'model'
  const excludedProviders = parseExcludedProviders(data.excludedProviders)

  const [reportRes, sessionRes, usageRes] = await Promise.allSettled([
    store.getReport({ range, groupBy, excludedProviders }),
    store.getConversationCost(undefined, {
      followCurrent: true,
      hostConversationId,
      workspaceUris,
      fallbackToLatest: !hostConversationId,
    }),
    fetchAccountUsage(),
  ])
  const report = reportRes.status === 'fulfilled' ? reportRes.value : null
  const rawSession = sessionRes.status === 'fulfilled' ? sessionRes.value : null
  const accountUsage = usageRes.status === 'fulfilled' ? usageRes.value : { available: false }

  return {
    view: 'session',
    version: live.version,
    hostConversationId,
    report,
    session: rawSession
      ? {
          ...rawSession,
          waitingForCurrent: Boolean(rawSession.waitingForCurrent || !rawSession.found),
        }
      : null,
    accountUsage,
  }
}, 'GET')

app.api('/api/report', async (data = {}) => {
  const report = await store.getReport({
    range: data.range || 'all',
    groupBy: data.groupBy || 'model',
    excludedProviders: parseExcludedProviders(data.excludedProviders),
  })
  return { report }
}, 'GET')

app.api('/api/session', async (data = {}) => {
  const followCurrent = data.followCurrent === 'true' || data.followCurrent === true
  const hostConversationId = resolveHostId(data, app)
  const pinnedId = resolvePinnedId(data)
  const workspaceUris = parseWorkspaceUris(data.workspaceUris)
  const allowFallback = data.allowFallback === 'true' || data.allowFallback === true
  const rawSession = await store.getConversationCost(
    followCurrent ? undefined : pinnedId,
    {
      followCurrent,
      hostConversationId,
      workspaceUris,
      fallbackToLatest: followCurrent ? !hostConversationId : allowFallback,
    },
  )
  return {
    session: {
      ...rawSession,
      waitingForCurrent: Boolean(rawSession.waitingForCurrent || (!allowFallback && !rawSession.found)),
    },
  }
}, 'GET')

app.api('/api/account-usage', async () => {
  const accountUsage = await fetchAccountUsage()
  return { accountUsage }
}, 'GET')

app.api('/api/wait-update', async (data = {}) => {
  const sinceVersion = Number.isFinite(Number(data.sinceVersion))
    ? Number(data.sinceVersion)
    : live.version
  const waitResult = await live.waitForUpdate(sinceVersion, 25_000)
  if (!waitResult.changed) {
    return { changed: false, version: waitResult.version }
  }

  const followCurrent = data.followCurrent === 'true' || data.followCurrent === true
  const hostConversationId = resolveHostId(data, app)
  const pinnedId = resolvePinnedId(data)
  const workspaceUris = parseWorkspaceUris(data.workspaceUris)
  const waitingForCurrent = data.waitingForCurrent === 'true' || data.waitingForCurrent === true
  let sessionPromise
  if (followCurrent) {
    sessionPromise = store.getConversationCost(undefined, {
      followCurrent: true,
      hostConversationId,
      workspaceUris,
      recentConversationIds: waitResult.conversationIds || [],
      fallbackToLatest: !hostConversationId,
    })
  } else if (pinnedId) {
    sessionPromise = store.getConversationCost(pinnedId, {
      fallbackToLatest: false,
      hostConversationId,
      workspaceUris,
    }).then((s) => ({ ...s, waitingForCurrent: Boolean(s.waitingForCurrent || !s.found) }))
  } else if (waitingForCurrent) {
    sessionPromise = store.getConversationCost(undefined, {
      followCurrent: true,
      hostConversationId,
      workspaceUris,
      recentConversationIds: waitResult.conversationIds || [],
      fallbackToLatest: false,
    })
  } else {
    sessionPromise = store.getConversationCost(undefined, {
      followCurrent: true,
      hostConversationId,
      workspaceUris,
      recentConversationIds: waitResult.conversationIds || [],
    })
  }

  const [reportRes, sessionRes, usageRes] = await Promise.allSettled([
    store.getReport({
      range: data.range || 'all',
      groupBy: data.groupBy || 'model',
      excludedProviders: parseExcludedProviders(data.excludedProviders),
    }),
    sessionPromise,
    fetchAccountUsage(),
  ])
  const report = reportRes.status === 'fulfilled' ? reportRes.value : null
  const session = sessionRes.status === 'fulfilled' ? sessionRes.value : null
  const accountUsage = usageRes.status === 'fulfilled' ? usageRes.value : null

  return {
    changed: true,
    version: waitResult.version,
    report,
    session,
    accountUsage,
  }
}, 'GET')

app.api('/api/cost-map/search', async (data = {}) => {
  const limit = Number.isFinite(Number(data.limit)) ? Number(data.limit) : 25
  const items = store.searchCostMap(data.query || '', limit)
  return { items }
}, 'GET')

app.api('/api/cost-map/refresh', async () => {
  const costMap = await store.refreshCostMap()
  return { costMap }
}, 'POST')

app.api('/api/mapping', async (data = {}) => {
  if (!data.model) {
    return new Response(JSON.stringify({ error: 'model is required' }), {
      status: 400,
      contentType: 'application/json',
    })
  }
  const rules = await store.setMapping({
    provider: data.provider,
    model: data.model,
    key: data.key ?? null,
  })
  return { rules }
}, 'POST')

app.run()
