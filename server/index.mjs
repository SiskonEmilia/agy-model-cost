import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { LiveCoordinator } from '../lib/live.mjs'
import { fetchAccountUsage } from '../lib/quota.mjs'
import { CostStore, getDefaultDataDir } from '../lib/store.mjs'

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const APP_URI = 'ui://agy-model-cost/app.html'

function parseDataDir(argv) {
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length).trim()
      if (value) return value
    }
  }
  return getDefaultDataDir()
}

function formatUsd(n) {
  if (!Number.isFinite(n) || n === 0) return '$0.00'
  if (n < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toFixed(2)}`
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

const dataDir = parseDataDir(process.argv.slice(2))
const store = new CostStore({ dataDir })
await store.init()
const live = new LiveCoordinator({ dataDir, antigravityHome: store.antigravityHome })
await live.start()

const shutdown = async () => {
  await live.close()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

const server = new McpServer(
  { name: 'agy-model-cost', version: '0.1.0' },
  { capabilities: { resources: {}, tools: {} } },
)

server.registerResource(
  'Model Cost App',
  APP_URI,
  {
    description: 'Interactive Model Cost dashboard for Antigravity',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { prefersBorder: false },
    },
  },
  async () => {
    const htmlPath = process.env.AGY_MODEL_COST_APP_HTML || join(PACKAGE_DIR, 'dist', 'index.html')
    const text = await readFile(htmlPath, 'utf8')
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text,
        },
      ],
    }
  },
)

server.registerTool(
  'open_model_cost',
  {
    title: 'Model Cost',
    description: 'Open the global Model Cost dashboard.',
    inputSchema: {
      view: z.enum(['global', 'session']).optional(),
      conversationId: z.string().optional(),
      range: z.enum(['all', 'today', '7d', '30d']).optional(),
    },
    _meta: {
      ui: { resourceUri: APP_URI, visibility: ['app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'Model Cost' },
        ],
      },
    },
  },
  async (args = {}) => {
    const view = args.view || 'global'
    const range = args.range || 'all'
    const requestedId = typeof args.conversationId === 'string' && args.conversationId.trim()
      ? args.conversationId.trim()
      : null
    const [reportRes, sessionRes, usageRes] = await Promise.allSettled([
      store.getReport({ range, groupBy: 'model' }),
      store.getConversationCost(requestedId, {
        followCurrent: !requestedId,
        hostConversationId: requestedId,
      }),
      fetchAccountUsage(),
    ])
    const report = reportRes.status === 'fulfilled' ? reportRes.value : null
    const session = sessionRes.status === 'fulfilled' ? sessionRes.value : null
    const accountUsage = usageRes.status === 'fulfilled' ? usageRes.value : { available: false }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { view, version: live.version, report, session, accountUsage },
    }
  },
)

server.registerTool(
  'get_conversation_cost',
  {
    title: 'Session Cost',
    description: 'Open the current conversation cost detail.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { resourceUri: APP_URI, visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const requestedId = typeof args.conversationId === 'string' && args.conversationId.trim()
      ? args.conversationId.trim()
      : null
    const [session, accountUsage] = await Promise.all([
      store.getConversationCost(requestedId, {
        followCurrent: !requestedId,
        hostConversationId: requestedId,
        fallbackToLatest: !requestedId,
      }),
      fetchAccountUsage(),
    ])
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        view: 'session',
        version: live.version,
        session: {
          ...session,
          waitingForCurrent: Boolean(session.waitingForCurrent || (requestedId && !session.found)),
        },
        accountUsage,
      },
    }
  },
)

server.registerTool(
  'app_get_report',
  {
    title: 'Get Global Cost Report',
    description: 'App-only tool to fetch filtered global cost report.',
    inputSchema: {
      range: z.enum(['all', 'today', '7d', '30d']).optional(),
      groupBy: z.enum(['model', 'provider', 'conversation', 'day', 'phase']).optional(),
      excludedProviders: z.array(z.string()).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args = {}) => {
    const report = await store.getReport(args)
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { version: live.version, report },
    }
  },
)

server.registerTool(
  'app_get_session',
  {
    title: 'Get Session Cost Detail',
    description: 'App-only tool to fetch one conversation cost detail.',
    inputSchema: {
      conversationId: z.string().optional(),
      allowFallback: z.boolean().optional(),
      followCurrent: z.boolean().optional(),
      hostConversationId: z.string().optional(),
      workspaceUris: z.array(z.string()).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args = {}) => {
    const allowFallback = args.allowFallback !== false
    const followCurrent = Boolean(args.followCurrent)
    const hostConversationId = typeof args.hostConversationId === 'string' && args.hostConversationId.trim()
      ? args.hostConversationId.trim()
      : null
    const session = await store.getConversationCost(
      followCurrent ? undefined : args.conversationId,
      {
        fallbackToLatest: followCurrent ? !hostConversationId : allowFallback,
        followCurrent,
        hostConversationId,
        workspaceUris: args.workspaceUris,
      },
    )
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        version: live.version,
        session: {
          ...session,
          waitingForCurrent: Boolean(session.waitingForCurrent || (!allowFallback && !session.found)),
        },
      },
    }
  },
)

server.registerTool(
  'app_set_mapping',
  {
    title: 'Set Model Price Mapping',
    description: 'App-only tool to map a model to a LiteLLM cost-map key.',
    inputSchema: {
      provider: z.string().optional(),
      model: z.string(),
      key: z.string().nullable().optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args) => {
    const rules = await store.setMapping(args)
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { rules },
    }
  },
)

server.registerTool(
  'app_search_cost_map',
  {
    title: 'Search LiteLLM Cost Map',
    description: 'App-only tool to search LiteLLM cost-map entries.',
    inputSchema: {
      query: z.string().optional(),
      limit: z.number().optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args = {}) => {
    const items = store.searchCostMap(args.query || '', args.limit || 25)
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { items },
    }
  },
)

server.registerTool(
  'app_refresh_cost_map',
  {
    title: 'Refresh LiteLLM Cost Map',
    description: 'App-only tool to download the latest LiteLLM cost map.',
    inputSchema: {},
    _meta: { ui: { visibility: ['app'] } },
  },
  async () => {
    const costMap = await store.refreshCostMap()
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { costMap },
    }
  },
)

server.registerTool(
  'app_get_account_usage',
  {
    title: 'Get Account Usage',
    description: 'App-only tool to fetch current account quota usage.',
    inputSchema: {},
    _meta: { ui: { visibility: ['app'] } },
  },
  async () => {
    const accountUsage = await fetchAccountUsage()
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { accountUsage },
    }
  },
)

server.registerTool(
  'app_wait_update',
  {
    title: 'Wait for Log Update',
    description: 'App-only long-poll tool: blocks until a hook or file watch event advances the version, or times out.',
    inputSchema: {
      sinceVersion: z.number().optional(),
      conversationId: z.string().optional(),
      followCurrent: z.boolean().optional(),
      hostConversationId: z.string().optional(),
      workspaceUris: z.array(z.string()).optional(),
      waitingForCurrent: z.boolean().optional(),
      range: z.enum(['all', 'today', '7d', '30d']).optional(),
      groupBy: z.enum(['model', 'provider', 'conversation', 'day', 'phase']).optional(),
      excludedProviders: z.array(z.string()).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args = {}) => {
    const waitResult = await live.waitForUpdate(args.sinceVersion ?? live.version, 25_000)
    if (!waitResult.changed) {
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { changed: false, version: waitResult.version },
      }
    }
    const followCurrent = Boolean(args.followCurrent)
    const hasExplicitId = typeof args.conversationId === 'string' && args.conversationId.trim().length > 0
    const hostConversationId = typeof args.hostConversationId === 'string' && args.hostConversationId.trim()
      ? args.hostConversationId.trim()
      : null
    const waitingForCurrent = Boolean(args.waitingForCurrent)
    let sessionPromise
    if (followCurrent) {
      sessionPromise = store.getConversationCost(undefined, {
        followCurrent: true,
        hostConversationId,
        workspaceUris: args.workspaceUris,
        recentConversationIds: waitResult.conversationIds || [],
        fallbackToLatest: !hostConversationId,
      })
    } else if (hasExplicitId) {
      sessionPromise = store.getConversationCost(args.conversationId, {
        fallbackToLatest: false,
        hostConversationId,
        workspaceUris: args.workspaceUris,
      }).then((s) => ({ ...s, waitingForCurrent: Boolean(s.waitingForCurrent || !s.found) }))
    } else if (waitingForCurrent) {
      sessionPromise = store.getConversationCost(undefined, {
        followCurrent: true,
        hostConversationId,
        workspaceUris: args.workspaceUris,
        recentConversationIds: waitResult.conversationIds || [],
        fallbackToLatest: false,
      })
    } else {
      sessionPromise = store.getConversationCost(undefined, {
        followCurrent: true,
        hostConversationId,
        workspaceUris: args.workspaceUris,
        recentConversationIds: waitResult.conversationIds || [],
      })
    }

    const [reportRes, sessionRes, usageRes] = await Promise.allSettled([
      store.getReport({
        range: args.range || 'all',
        groupBy: args.groupBy || 'model',
        excludedProviders: args.excludedProviders || [],
      }),
      sessionPromise,
      fetchAccountUsage(),
    ])
    const report = reportRes.status === 'fulfilled' ? reportRes.value : null
    const session = sessionRes.status === 'fulfilled' ? sessionRes.value : null
    const accountUsage = usageRes.status === 'fulfilled' ? usageRes.value : null
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { changed: true, version: waitResult.version, report, session, accountUsage },
    }
  },
)

const transport = new StdioServerTransport()
await server.connect(transport)
