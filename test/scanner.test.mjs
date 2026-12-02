import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inferProvider, loadConversationMetadata, scanTranscriptFile } from '../lib/scanner.mjs'
import { LiveCoordinator } from '../lib/live.mjs'
import { forecastBucketQuota, normalizeQuotaSummary, summarizeQuotaPools } from '../lib/quota.mjs'
import { CostStore } from '../lib/store.mjs'

test('LiveCoordinator debounces rapid triggers and wakes long-poll waiters', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-cost-live-'))
  const live = new LiveCoordinator({ dataDir: dir, antigravityHome: dir, debounceMs: 40 })
  await live.start()
  try {
    const startVer = live.version
    const waitPromise = live.waitForUpdate(startVer, 2000)
    live.trigger()
    live.trigger()
    live.trigger()
    const res = await waitPromise
    assert.equal(res.changed, true)
    assert.equal(res.version, startVer + 1)
  } finally {
    await live.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('summarizeQuotaPools groups Gemini and Claude/GPT quota pools', () => {
  const pools = summarizeQuotaPools([
    { label: 'Gemini 4 Hydrogen (Medium)', quotaInfo: { remainingFraction: 0.823, resetTime: '2026-11-30T10:00:00Z' } },
    { label: 'Claude Opus 5.5 (Medium)', quotaInfo: { remainingFraction: 1.0, resetTime: '2026-11-30T12:00:00Z' } },
    { label: 'GPT-OSS 120B (Medium)', quotaInfo: { remainingFraction: 0.95, resetTime: '2026-11-30T12:00:00Z' } },
  ])
  assert.equal(pools.length, 2)
  assert.equal(pools[0].name, 'Gemini Models')
  assert.equal(pools[0].remainingPct, 82.3)
  assert.equal(pools[1].name, 'Claude & GPT')
  assert.equal(pools[1].remainingPct, 95)
})

test('normalizeQuotaSummary and forecastBucketQuota compute 5h/weekly forecasts', () => {
  const now = Date.parse('2026-11-30T15:30:00Z')
  const groups = normalizeQuotaSummary({
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: 0.85,
              resetTime: '2026-12-07T05:30:00Z', // 158h left -> 10h elapsed, 15% used -> 1.5%/h -> ~56.7h ETA < 158h
            },
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: 0.9,
              resetTime: '2026-11-30T18:30:00Z', // 3h left -> 2h elapsed, 10% used -> 5%/h -> 15% used in 3h -> 75% left
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0 },
          ],
        },
      ],
    },
  }, now)

  assert.equal(groups.length, 2)
  assert.equal(groups[0].name, 'Gemini Models')
  assert.equal(groups[0].buckets[0].window, '5h')
  assert.equal(groups[0].buckets[0].forecast.status, 'ok')
  assert.equal(groups[0].buckets[0].forecast.sufficient, true)
  assert.equal(groups[0].buckets[0].forecast.projectedRemainingAtResetPct, 75)

  assert.equal(groups[0].buckets[1].window, 'weekly')
  assert.equal(groups[0].buckets[1].forecast.status, 'at_risk')
  assert.equal(groups[0].buckets[1].forecast.sufficient, false)
  assert.ok(groups[0].buckets[1].forecast.etaMs < 158 * 3_600_000)

  assert.equal(groups[1].name, 'Claude & GPT')
  assert.equal(groups[1].buckets[0].forecast.status, 'exhausted')
  assert.equal(groups[1].buckets[1].forecast.status, 'idle')

  const tight = forecastBucketQuota({
    window: '5h',
    remainingFraction: 0.55,
    resetTime: '2026-11-30T18:00:00Z', // 2.5h left, 2.5h elapsed -> 45% used -> 10% left at reset
  }, now)
  assert.equal(tight.status, 'tight')
  assert.equal(tight.sufficient, true)
  assert.equal(tight.projectedRemainingAtResetPct, 10)

  // Weekly < 1 day elapsed is treated as 1 full day: 10% used in 10h -> 10%/day -> ~24.2% left at reset
  const weeklyFirstDay = forecastBucketQuota({
    window: 'weekly',
    remainingFraction: 0.9,
    resetTime: '2026-12-07T05:30:00Z', // 158h (~6.583d) left, 10h elapsed (< 1d -> 1d)
  }, now)
  assert.equal(weeklyFirstDay.status, 'ok')
  assert.equal(weeklyFirstDay.sufficient, true)
  assert.ok(weeklyFirstDay.projectedRemainingAtResetPct > 20)
})

test('inferProvider maps Antigravity model prefixes', () => {
  assert.equal(inferProvider('gemini-2.5-pro'), 'gemini')
  assert.equal(inferProvider('gemini-4-hydrogen-medium'), 'gemini')
  assert.equal(inferProvider('claude-sonnet-4-5'), 'anthropic')
  assert.equal(inferProvider('gpt-5'), 'openai')
  assert.equal(inferProvider('deepseek-chat'), 'deepseek')
})

test('scanTranscriptFile parses billable steps and skips empty/invalid lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-cost-scan-'))
  try {
    const file = join(dir, 'transcript.jsonl')
    await writeFile(file, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }),
      'not-json',
      JSON.stringify({
        step_index: 1,
        model: 'gemini-2.5-pro',
        created_at: '2026-11-30T05:00:00Z',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
      }),
    ].join('\n'))
    const rows = await scanTranscriptFile(file)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].provider, 'gemini')
    assert.equal(rows[0].model, 'gemini-2.5-pro')
    assert.equal(rows[0].usage.input, 1000)
    assert.equal(rows[0].usage.cacheRead, 500)
    assert.equal(rows[0].usage.output, 200)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('CostStore aggregates report and supports custom mapping rules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-cost-store-'))
  try {
    const agyHome = join(root, 'agy')
    const dataDir = join(root, 'data')
    const logDir = join(agyHome, 'brain', 'conv-1', '.system_generated', 'logs')
    await mkdir(logDir, { recursive: true })
    const todayIso = new Date().toISOString()
    await writeFile(join(logDir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        model: 'gemini-4-hydrogen-medium',
        created_at: todayIso,
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 100_000,
      }),
    ].join('\n'))

    const store = new CostStore({ dataDir, antigravityHome: agyHome })
    await store.init()

    const effortPriced = store.priceRow({
      provider: 'gemini',
      model: 'gemini-2.5-pro-high',
      timeMs: Date.now(),
      usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 },
    })
    assert.equal(effortPriced.priced, true)
    assert.ok(effortPriced.cost > 0)

    const xhighPriced = store.priceRow({
      provider: 'gemini',
      model: 'gemini-2.5-pro-xhigh',
      timeMs: Date.now(),
      usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 },
    })
    assert.equal(xhighPriced.priced, true)
    assert.ok(xhighPriced.cost > 0)

    const before = await store.getReport({ range: 'all', groupBy: 'model' })
    assert.equal(before.scanned.total, 1)
    assert.equal(before.totals.calls, 1)
    assert.equal(before.totals.unpricedCalls, 1)

    await store.setMapping({ provider: 'gemini', model: 'gemini-4-hydrogen-medium', key: 'gemini/gemini-2.5-pro' })
    const tieredPriced = store.priceRow({
      provider: 'gemini',
      model: 'gemini-4-hydrogen-tiered-high',
      timeMs: Date.now(),
      usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 },
    })
    assert.equal(tieredPriced.priced, true)
    assert.ok(tieredPriced.cost > 0)
    const after = await store.getReport({ range: 'all', groupBy: 'model' })
    assert.equal(after.totals.unpricedCalls, 0)
    assert.ok(after.totals.cost > 0)
    assert.equal(after.seriesMode, 'hourly')
    assert.equal(after.series.length, 24)
    assert.ok(after.series.some(b => b.cost > 0 && b.inputTokens > 0))

    const session = await store.getConversationCost('conv-1')
    assert.equal(session.found, true)
    assert.equal(session.totals.calls, 1)
    assert.equal(session.totals.turns, 1)
    assert.equal(session.seriesMode, 'hourly')
    assert.equal(session.series.length, 24)
    assert.ok(session.series.some(b => b.cost > 0 && b.inputTokens > 0))
    assert.equal(session.context.currentTokens, 1_100_000)
    assert.equal(session.context.maxTokens, 1_048_576)
    assert.ok(session.context.pct > 100)

    // Without fallbackToLatest, missing or omitted conversationId returns placeholder state
    const noFallback = await store.getConversationCost(undefined, { fallbackToLatest: false })
    assert.equal(noFallback.found, false)
    assert.equal(noFallback.requestedId, null)
    assert.equal(noFallback.conversations.length, 1)
    assert.equal(noFallback.conversations[0].id, 'conv-1')

    const missingId = await store.getConversationCost('conv-unstarted', { fallbackToLatest: false })
    assert.equal(missingId.found, false)
    assert.equal(missingId.requestedId, 'conv-unstarted')
    assert.equal(missingId.conversations.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('LiveCoordinator tracks conversationIds updated since sinceVersion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-cost-live-ids-'))
  const live = new LiveCoordinator({ dataDir: dir, antigravityHome: dir, debounceMs: 30 })
  await live.start()
  try {
    const startVer = live.version
    const waitPromise = live.waitForUpdate(startVer, 2000)
    live.trigger('conv-new-1')
    const res = await waitPromise
    assert.equal(res.changed, true)
    assert.deepEqual(res.conversationIds, ['conv-new-1'])

    const nextVer = live.version
    const waitHttp = live.waitForUpdate(nextVer, 2000)
    await fetch(`http://127.0.0.1:${live.port}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-hook-2', hookEventName: 'PreInvocation' }),
    })
    const httpRes = await waitHttp
    assert.equal(httpRes.changed, true)
    assert.deepEqual(httpRes.conversationIds, ['conv-hook-2'])
  } finally {
    await live.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('CostStore followCurrent resolves host, hook, subagent-to-root, workspace, and pinned modes', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'agy-cost-current-'))
  try {
    const agyHome = join(root, 'agy')
    const dataDir = join(root, 'data')
    await mkdir(agyHome, { recursive: true })
    await mkdir(dataDir, { recursive: true })

    const writeConv = async (id, ts) => {
      const logDir = join(agyHome, 'brain', id, '.system_generated', 'logs')
      await mkdir(logDir, { recursive: true })
      await writeFile(join(logDir, 'transcript.jsonl'), [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
        JSON.stringify({
          step_index: 1,
          model: 'gemini-2.5-pro',
          created_at: ts,
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
        }),
      ].join('\n'))
    }

    await writeConv('conv-ws-a', '2026-12-01T10:00:00Z')
    await writeConv('conv-sub-a', '2026-12-01T10:05:00Z')
    await writeConv('conv-ws-b', '2026-12-01T11:00:00Z')

    const db = new DatabaseSync(join(agyHome, 'conversation_summaries.db'))
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          workspace_uris TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          last_modified_time TEXT
        );
      `)
      const ins = db.prepare(`
        INSERT INTO conversation_summaries
        (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth, last_modified_time)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      ins.run('conv-ws-a', 'Workspace A Chat', JSON.stringify(['file:///g:/proj-a']), '', 0, '2026-12-01T10:00:00Z')
      ins.run('conv-sub-a', 'Subagent A', JSON.stringify(['file:///g:/proj-a']), 'conv-ws-a', 1, '2026-12-01T10:05:00Z')
      ins.run('conv-ws-b', 'Workspace B Chat', JSON.stringify(['file:///g:/proj-b']), '', 0, '2026-12-01T11:00:00Z')
    } finally {
      db.close()
    }

    const store = new CostStore({ dataDir, antigravityHome: agyHome })
    await store.init()

    // 1. Default followCurrent picks latest root conversation (conv-ws-b)
    const latest = await store.getConversationCost(undefined, { followCurrent: true })
    assert.equal(latest.found, true)
    assert.equal(latest.conversation.id, 'conv-ws-b')
    assert.equal(latest.activeConversationId, 'conv-ws-b')
    assert.equal(latest.activeSource, 'latest')

    // 2. Workspace URI filter narrows Current Conversation to Workspace A
    const wsScoped = await store.getConversationCost(undefined, {
      followCurrent: true,
      workspaceUris: ['G:\\proj-a\\'],
    })
    assert.equal(wsScoped.found, true)
    assert.equal(wsScoped.conversation.id, 'conv-ws-a')
    assert.equal(wsScoped.activeConversationId, 'conv-ws-a')
    assert.equal(wsScoped.activeSource, 'workspace')

    // 3. Hook hint pointing at a subagent normalizes up to its root parent conversation
    await writeFile(join(dataDir, 'active-conversation.json'), JSON.stringify({
      conversationId: 'conv-sub-a',
      hookEventName: 'PostInvocation',
      workspacePaths: ['g:\\proj-a'],
      updatedAt: Date.parse('2026-12-01T12:00:00Z'),
    }))
    const fromSubHook = await store.getConversationCost(undefined, { followCurrent: true })
    assert.equal(fromSubHook.found, true)
    assert.equal(fromSubHook.conversation.id, 'conv-ws-a')
    assert.equal(fromSubHook.activeConversationId, 'conv-ws-a')
    assert.equal(fromSubHook.activeSource, 'hook')

    // 4. Pinned mode keeps pinned conversation while still reporting activeConversationId
    const pinned = await store.getConversationCost('conv-ws-b', {
      followCurrent: false,
      fallbackToLatest: false,
    })
    assert.equal(pinned.found, true)
    assert.equal(pinned.conversation.id, 'conv-ws-b')
    assert.equal(pinned.activeConversationId, 'conv-ws-a')
    assert.equal(pinned.activeConversationTitle, 'Workspace A Chat')

    // 5. Explicit hostConversationId for a brand-new conversation waits instead of falling back
    const hostWaiting = await store.getConversationCost(undefined, {
      followCurrent: true,
      hostConversationId: 'conv-brand-new',
    })
    assert.equal(hostWaiting.found, false)
    assert.equal(hostWaiting.waitingForCurrent, true)
    assert.equal(hostWaiting.activeConversationId, 'conv-brand-new')
    assert.equal(hostWaiting.activeSource, 'host')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('CostStore defaults antigravityHome and resolves live/hook updates without explicit option', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-cost-default-home-'))
  const prevEnv = process.env.ANTIGRAVITY_HOME
  try {
    const agyHome = join(root, 'agy')
    const dataDir = join(root, 'data')
    const logDir = join(agyHome, 'brain', 'conv-default-1', '.system_generated', 'logs')
    await mkdir(logDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(logDir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        model: 'gemini-2.5-pro',
        created_at: '2026-12-01T10:00:00Z',
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
    ].join('\n'))
    await writeFile(join(dataDir, 'active-conversation.json'), JSON.stringify({
      conversationId: 'conv-default-1',
      hookEventName: 'PostInvocation',
      updatedAt: Date.now(),
    }))

    process.env.ANTIGRAVITY_HOME = agyHome
    assert.ok(loadConversationMetadata(undefined) instanceof Map)

    const store = new CostStore({ dataDir })
    await store.init()
    assert.equal(store.antigravityHome, agyHome)

    const fromHook = await store.getConversationCost(undefined, { followCurrent: true })
    assert.equal(fromHook.found, true)
    assert.equal(fromHook.conversation.id, 'conv-default-1')
    assert.equal(fromHook.activeSource, 'hook')

    const fromLive = await store.getConversationCost(undefined, {
      followCurrent: true,
      recentConversationIds: ['conv-default-1'],
    })
    assert.equal(fromLive.found, true)
    assert.equal(fromLive.conversation.id, 'conv-default-1')
    assert.equal(fromLive.activeSource, 'live')
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_HOME
    else process.env.ANTIGRAVITY_HOME = prevEnv
    await rm(root, { recursive: true, force: true })
  }
})

test('CostStore getConversationCost merges subagent models into combined session.models', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'agy-cost-submodels-'))
  try {
    const agyHome = join(root, 'agy')
    const dataDir = join(root, 'data')
    await mkdir(agyHome, { recursive: true })
    await mkdir(dataDir, { recursive: true })

    const writeConv = async (id, entries) => {
      const logDir = join(agyHome, 'brain', id, '.system_generated', 'logs')
      await mkdir(logDir, { recursive: true })
      await writeFile(join(logDir, 'transcript.jsonl'), entries.map(e => JSON.stringify(e)).join('\n'))
    }

    await writeConv('conv-root', [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' },
      {
        step_index: 1,
        model: 'gemini-2.5-pro',
        created_at: '2026-12-01T10:00:00Z',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
      },
    ])
    await writeConv('conv-sub-1', [
      {
        step_index: 0,
        model: 'gemini-2.5-pro',
        created_at: '2026-12-01T10:01:00Z',
        input_tokens: 2000,
        cache_read_tokens: 0,
        output_tokens: 200,
      },
      {
        step_index: 1,
        model: 'gemini-2.5-flash',
        created_at: '2026-12-01T10:02:00Z',
        input_tokens: 3000,
        cache_read_tokens: 0,
        output_tokens: 300,
      },
    ])

    const db = new DatabaseSync(join(agyHome, 'conversation_summaries.db'))
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          workspace_uris TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          last_modified_time TEXT
        );
      `)
      const ins = db.prepare(`
        INSERT INTO conversation_summaries
        (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth, last_modified_time)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      ins.run('conv-root', 'Root Chat', '[]', '', 0, '2026-12-01T10:00:00Z')
      ins.run('conv-sub-1', 'Research Subagent', '[]', 'conv-root', 1, '2026-12-01T10:02:00Z')
    } finally {
      db.close()
    }

    const store = new CostStore({ dataDir, antigravityHome: agyHome })
    await store.init()

    const session = await store.getConversationCost('conv-root')
    assert.equal(session.found, true)
    assert.equal(session.self.models.length, 1)
    assert.equal(session.subagents.length, 1)
    assert.equal(session.models.length, 2)

    const pro = session.models.find(m => m.model === 'gemini-2.5-pro')
    const flash = session.models.find(m => m.model === 'gemini-2.5-flash')
    assert.ok(pro && flash)
    assert.equal(pro.calls, 2)
    assert.equal(pro.subagentCalls, 1)
    assert.ok(pro.subagentCost > 0)
    assert.equal(flash.calls, 1)
    assert.equal(flash.subagentCalls, 1)
    assert.equal(flash.subagentCost, flash.cost)

    const sumModelCost = session.models.reduce((acc, m) => acc + m.cost, 0)
    assert.ok(Math.abs(sumModelCost - session.totals.cost) < 1e-12)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
