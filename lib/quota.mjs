/**
 * Fetch current Antigravity account usage/quota status from the local Language Server.
 * Discovers the running Language Server via env vars or `~/.gemini/antigravity/daemon/hub_*.json`.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { getAntigravityHome } from './scanner.mjs'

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

/**
 * Fetch account usage status from the local Antigravity Language Server.
 * @param {string} [antigravityHome]
 */
export async function fetchAccountUsage(antigravityHome = getAntigravityHome()) {
  const endpoints = await listEndpoints(antigravityHome)
  for (const ep of endpoints) {
    try {
      const res = await fetch(
        `http://${ep.addr}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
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
      if (!res.ok) continue
      const data = await res.json()
      const us = data?.userStatus
      if (!us) continue
      const pools = summarizeQuotaPools(us.cascadeModelConfigData?.clientModelConfigs)
      return {
        available: true,
        tierName: us.userTier?.name || us.planStatus?.planInfo?.planName || null,
        promptCredits: us.planStatus?.availablePromptCredits ?? null,
        flowCredits: us.planStatus?.availableFlowCredits ?? null,
        pools,
      }
    } catch {
      // try next hub file
    }
  }
  return { available: false }
}
