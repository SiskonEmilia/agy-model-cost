/**
 * Fetch current Antigravity account usage/quota status from the local Language Server.
 * Returns `{ available: false }` gracefully if the RPC env vars are absent or unreachable.
 */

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

/**
 * Fetch account usage status from the local Antigravity Language Server.
 */
export async function fetchAccountUsage() {
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387'
  if (!token) return { available: false }

  try {
    const res = await fetch(
      `http://${addr}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token,
        },
        body: '{}',
        signal: AbortSignal.timeout(1500),
      },
    )
    if (!res.ok) return { available: false }
    const data = await res.json()
    const us = data?.userStatus
    if (!us) return { available: false }
    const pools = summarizeQuotaPools(us.cascadeModelConfigData?.clientModelConfigs)
    return {
      available: true,
      tierName: us.userTier?.name || us.planStatus?.planInfo?.planName || null,
      promptCredits: us.planStatus?.availablePromptCredits ?? null,
      flowCredits: us.planStatus?.availableFlowCredits ?? null,
      pools,
    }
  } catch {
    return { available: false }
  }
}
