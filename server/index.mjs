import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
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
    description: 'Open the interactive Model Cost dashboard showing global spend, daily/hourly charts, per-model breakdowns, and LiteLLM price mappings.',
    inputSchema: {
      view: z.enum(['global', 'session']).optional(),
      conversationId: z.string().optional(),
      range: z.enum(['all', 'today', '7d', '30d']).optional(),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'Model Cost' },
          { type: 'aux_pane', title: 'Model Cost' },
        ],
      },
    },
  },
  async (args = {}) => {
    const view = args.view || 'global'
    const range = args.range || 'all'
    const [report, session] = await Promise.all([
      store.getReport({ range, groupBy: 'model' }),
      store.getConversationCost(args.conversationId),
    ])
    const totalTokens = report.totals.input + report.totals.cacheRead + report.totals.cacheWrite + report.totals.output
    const summary = [
      `Model Cost (${range}): ${formatUsd(report.totals.cost)} across ${report.scanned.total} conversations (${report.totals.calls} calls, ${formatTokens(totalTokens)} tokens).`,
      report.totals.unpricedCalls > 0
        ? `${report.totals.unpricedCalls} calls are unpriced (map models in the Price Mapping tab).`
        : null,
    ].filter(Boolean).join(' ')

    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: { view, report, session },
    }
  },
)

server.registerTool(
  'get_conversation_cost',
  {
    title: 'Conversation Cost',
    description: 'Show model spend, token usage, subagent attribution, and per-model rates for a specific conversation (or the latest active conversation).',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  async (args = {}) => {
    const session = await store.getConversationCost(args.conversationId)
    if (!session.found) {
      return {
        content: [{ type: 'text', text: 'No conversation logs found yet.' }],
        structuredContent: { view: 'session', session },
      }
    }
    const totalTokens = session.totals.input + session.totals.cacheRead + session.totals.cacheWrite + session.totals.output
    const subText = session.subagents.length > 0 ? ` (includes ${session.subagents.length} subagents)` : ''
    const summary = `Conversation "${session.conversation.title}": ${formatUsd(session.totals.cost)}${subText}, ${session.totals.calls} calls, ${formatTokens(totalTokens)} tokens.`
    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: { view: 'session', session },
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
      structuredContent: { report },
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
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args = {}) => {
    const session = await store.getConversationCost(args.conversationId)
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { session },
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

const transport = new StdioServerTransport()
await server.connect(transport)
