/**
 * Fetch current Antigravity account usage/quota status from the local Language Server.
 * Discovers the running Language Server via env vars or `~/.gemini/antigravity/daemon/hub_*.json`.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { getAntigravityHome } from './scanner.mjs'

const DAY_MS = 24 * 3_600_000
const WINDOW_DURATION_MS = {
  '5h': 5 * 3_600_000,
  weekly: 7 * DAY_MS,
}

/**
 * Forecast whether a quota bucket will last until its reset time based on current burn rate.
 * @param {{window?:string,remainingFraction?:number,resetTime?:string|null}} bucket
 * @param {number} [nowMs]
 */
export function forecastBucketQuota(bucket, nowMs = Date.now()) {
  const windowKey = bucket?.window === 'weekly' ? 'weekly' : '5h'
  const windowMs = WINDOW_DURATION_MS[windowKey]
  const remainingFraction = typeof bucket?.remainingFraction === 'number' ? bucket.remainingFraction : 1
  const remainingPct = Math.max(0, Math.min(100, remainingFraction * 100))
  const usedPct = 100 - remainingPct
  const resetTime = bucket?.resetTime || null

  if (remainingPct <= 0) {
    return {
      status: 'exhausted',
      sufficient: false,
      etaMs: 0,
      burnRatePerHour: null,
      projectedRemainingAtResetPct: 0,
    }
  }
  if (usedPct <= 0.01 || !resetTime) {
    return {
      status: 'idle',
      sufficient: true,
      etaMs: null,
      burnRatePerHour: 0,
      projectedRemainingAtResetPct: 100,
    }
  }

  const resetMs = Date.parse(resetTime)
  if (!Number.isFinite(resetMs)) {
    return {
      status: 'unknown',
      sufficient: null,
      etaMs: null,
      burnRatePerHour: null,
      projectedRemainingAtResetPct: null,
    }
  }

  const remainingMs = Math.max(0, resetMs - nowMs)
  if (remainingMs <= 0) {
    return {
      status: 'resetting',
      sufficient: true,
      etaMs: null,
      burnRatePerHour: null,
      projectedRemainingAtResetPct: Math.round(remainingPct * 10) / 10,
    }
  }

  const elapsedMs = windowMs - remainingMs
  // For weekly windows, estimate by daily average and treat < 1 elapsed day as 1 day.
  const effectiveElapsedMs = windowKey === 'weekly' ? Math.max(DAY_MS, elapsedMs) : elapsedMs
  if (effectiveElapsedMs <= 60_000) {
    return {
      status: 'early',
      sufficient: true,
      etaMs: null,
      burnRatePerHour: null,
      projectedRemainingAtResetPct: null,
    }
  }

  const burnRatePerMs = usedPct / effectiveElapsedMs
  const burnRatePerHour = Math.round(burnRatePerMs * 3_600_000 * 100) / 100
  const etaMs = Math.round(remainingPct / burnRatePerMs)
  const projectedRemainingAtResetPct = Math.round(
    Math.max(0, remainingPct - burnRatePerMs * remainingMs) * 10,
  ) / 10
  const sufficient = etaMs >= remainingMs
  const status = !sufficient ? 'at_risk' : (projectedRemainingAtResetPct < 15 ? 'tight' : 'ok')

  return {
    status,
    sufficient,
    etaMs,
    burnRatePerHour,
    projectedRemainingAtResetPct,
  }
}

/**
 * Normalize `RetrieveUserQuotaSummary` response into dual-window (5h + weekly) groups with forecasts.
 * @param {{response?:{groups?:Array<any>},groups?:Array<any>}|null|undefined} summaryData
 * @param {number} [nowMs]
 */
export function normalizeQuotaSummary(summaryData, nowMs = Date.now()) {
  const rawGroups = summaryData?.response?.groups || summaryData?.groups
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return []

  return rawGroups.map((group) => {
    const rawName = String(group?.displayName || '')
    const name = /claude|gpt/i.test(rawName) ? 'Claude & GPT' : (rawName || 'Models')
    const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : []
    const buckets = rawBuckets
      .filter((b) => b && typeof b.remainingFraction === 'number')
      .map((b) => {
        const windowKey = b.window === 'weekly' ? 'weekly' : '5h'
        const pct = Math.max(0, Math.min(100, b.remainingFraction * 100))
        return {
          bucketId: b.bucketId || `${name}-${windowKey}`,
          window: windowKey,
          label: windowKey === 'weekly' ? 'Weekly' : '5h Window',
          remainingPct: Math.round(pct * 10) / 10,
          usedPct: Math.round((100 - pct) * 10) / 10,
          resetTime: b.resetTime || null,
          description: b.description || null,
          forecast: forecastBucketQuota({
            window: windowKey,
            remainingFraction: b.remainingFraction,
            resetTime: b.resetTime || null,
          }, nowMs),
        }
      })
      .sort((a, b) => (a.window === '5h' ? -1 : 1) - (b.window === '5h' ? -1 : 1))

    return {
      name,
      description: group?.description || null,
      buckets,
    }
  }).filter((g) => g.buckets.length > 0)
}

/**
 * Group `clientModelConfigs` into quota pools (Gemini vs Claude & GPT).
 * @param {Array<{label?:string,quotaInfo?:{remainingFraction?:number,resetTime?:string}}>} configs
 */
export function summarizeQuotaPools(configs) {
  if (!Array.isArray(configs) || configs.length === 0) return []
  const pools = new Map()
  for (const cfg of configs) {
    if (!cfg?.quotaInfo || typeof cfg.quotaInfo.remainingFraction !== 'number') continue
    const label = String(cfg.label || '')
    const poolName = /^(claude|gpt)/i.test(label) ? 'Claude & GPT' : 'Gemini Models'
    const pct = Math.max(0, Math.min(100, cfg.quotaInfo.remainingFraction * 100))
    const prev = pools.get(poolName)
    if (!prev || pct < prev.remainingPct) {
      pools.set(poolName, {
        name: poolName,
        remainingPct: Math.round(pct * 10) / 10,
        resetTime: cfg.quotaInfo.resetTime || null,
      })
    }
  }
  return [...pools.values()]
}

async function listEndpoints(antigravityHome) {
  const candidates = []
  if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
    candidates.push({
      addr: process.env.ANTIGRAVITY_LS_ADDRESS || '127.0.0.1:5387',
      token: process.env.ANTIGRAVITY_CSRF_TOKEN,
    })
  }
  const daemonDir = join(antigravityHome, 'daemon')
  try {
    const names = await readdir(daemonDir)
    const hubFiles = []
    for (const name of names) {
      if (!/^hub_\d+\.json$/.test(name)) continue
      const fullPath = join(daemonDir, name)
      try {
        const s = await stat(fullPath)
        hubFiles.push({ fullPath, mtimeMs: s.mtimeMs })
      } catch {
        // ignore
      }
    }
    hubFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const f of hubFiles) {
      try {
        const info = JSON.parse(await readFile(f.fullPath, 'utf8'))
        if (info?.httpPort && info?.csrfToken) {
          candidates.push({
            addr: `127.0.0.1:${info.httpPort}`,
            token: info.csrfToken,
          })
        }
      } catch {
        // ignore malformed hub json
      }
    }
  } catch {
    // daemon dir absent
  }
  return candidates
}

async function callLanguageServer(ep, method) {
  const res = await fetch(
    `http://${ep.addr}/exa.language_server_pb.LanguageServerService/${method}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': ep.token,
      },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    },
  )
  if (!res.ok) return null
  return res.json()
}

/**
 * Fetch account usage status from the local Antigravity Language Server.
 * @param {string} [antigravityHome]
 */
export async function fetchAccountUsage(antigravityHome = getAntigravityHome()) {
  const endpoints = await listEndpoints(antigravityHome)
  for (const ep of endpoints) {
    try {
      const [statusRes, summaryRes] = await Promise.allSettled([
        callLanguageServer(ep, 'GetUserStatus'),
        callLanguageServer(ep, 'RetrieveUserQuotaSummary'),
      ])
      const data = statusRes.status === 'fulfilled' ? statusRes.value : null
      const summaryData = summaryRes.status === 'fulfilled' ? summaryRes.value : null
      const us = data?.userStatus
      const groups = normalizeQuotaSummary(summaryData)
      if (!us && groups.length === 0) continue
      const pools = summarizeQuotaPools(us?.cascadeModelConfigData?.clientModelConfigs)
      return {
        available: true,
        tierName: us?.userTier?.name || us?.planStatus?.planInfo?.planName || null,
        promptCredits: us?.planStatus?.availablePromptCredits ?? null,
        flowCredits: us?.planStatus?.availableFlowCredits ?? null,
        groups,
        pools,
      }
    } catch {
      // try next hub file
    }
  }
  return { available: false }
}
