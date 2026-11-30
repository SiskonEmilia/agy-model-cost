import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'

const mcpApp = new McpApp({ name: 'agy-model-cost', version: '0.1.0' }, {})

function fmtUsd(n) {
  if (!Number.isFinite(n) || n === 0) return '$0.00'
  if (n < 0.001) return `$${n.toFixed(5)}`
  if (n < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toFixed(2)}`
}

function fmtTok(n) {
  if (!Number.isFinite(n) || n === 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

function fmtRate(n) {
  if (!Number.isFinite(n) || n === 0) return '-'
  return `$${n.toFixed(2)}`
}

function calcCacheHit(totals) {
  if (!totals) return '0.0'
  const denom = (totals.input || 0) + (totals.cacheRead || 0)
  if (denom <= 0) return '0.0'
  return (((totals.cacheRead || 0) / denom) * 100).toFixed(1)
}

function fmtResetIn(isoTime) {
  if (!isoTime) return ''
  const ms = Date.parse(isoTime) - Date.now()
  if (!Number.isFinite(ms) || ms <= 0) return 'Resetting soon'
  const totalMin = Math.floor(ms / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) return `Resets in ${days}d ${hours}h`
  if (hours > 0) return `Resets in ${hours}h ${mins}m`
  return `Resets in ${mins}m`
}

/**
 * Track incremental positive deltas for a scoped metric object, accumulating
 * consecutive updates while an existing badge is still animating.
 */
function useMetricDeltas(scopeKey, metrics) {
  const prevRef = useRef({ scopeKey: null, metrics: null })
  const timersRef = useRef(new Map())
  const [deltas, setDeltas] = useState({})

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
    }
  }, [])

  useEffect(() => {
    if (!metrics) return
    if (prevRef.current.scopeKey !== scopeKey || !prevRef.current.metrics) {
      for (const t of timersRef.current.values()) clearTimeout(t)
      timersRef.current.clear()
      prevRef.current = { scopeKey, metrics }
      setDeltas({})
      return
    }
    const prev = prevRef.current.metrics
    prevRef.current = { scopeKey, metrics }

    const changedKeys = []
    for (const key of Object.keys(metrics)) {
      const diff = (metrics[key] ?? 0) - (prev[key] ?? 0)
      if (diff > 1e-9) changedKeys.push([key, diff])
    }
    if (changedKeys.length === 0) return

    setDeltas((curr) => {
      const next = { ...curr }
      for (const [key, diff] of changedKeys) {
        const existing = next[key]
        next[key] = {
          value: (existing?.value || 0) + diff,
          seq: (existing?.seq || 0) + 1,
        }
      }
      return next
    })

    for (const [key] of changedKeys) {
      const oldTimer = timersRef.current.get(key)
      if (oldTimer) clearTimeout(oldTimer)
      const timer = setTimeout(() => {
        timersRef.current.delete(key)
        setDeltas((curr) => {
          if (!(key in curr)) return curr
          const copy = { ...curr }
          delete copy[key]
          return copy
        })
      }, 1800)
      timersRef.current.set(key, timer)
    }
  }, [scopeKey, metrics])

  return deltas
}

function UsageChart({ series, seriesMode, chartMetric, onMetricChange }) {
  const [hoveredBar, setHoveredBar] = useState(null)

  const maxBarValue = useMemo(() => {
    if (!series?.length) return 1
    let max = 0
    for (const item of series) {
      const val = chartMetric === 'cost'
        ? (item.cost || 0)
        : (item.inputTokens || 0) + (item.cacheReadTokens || 0) + (item.cacheWriteTokens || 0) + (item.outputTokens || 0)
      if (val > max) max = val
    }
    return max || 1
  }, [series, chartMetric])

  return (
    <div className="card">
      <div className="section-header">
        <h2 className="section-title">
          {seriesMode === 'hourly' ? '24h Usage' : 'Daily Usage'}
          {hoveredBar ? ` · ${hoveredBar.date || `${hoveredBar.hour}:00`}: ${fmtUsd(hoveredBar.cost)} (${fmtTok((hoveredBar.inputTokens || 0) + (hoveredBar.cacheReadTokens || 0) + (hoveredBar.outputTokens || 0))} tok)` : ''}
        </h2>
        <div className="pill-group">
          <button className={`pill ${chartMetric === 'cost' ? 'active' : ''}`} onClick={() => onMetricChange('cost')}>Cost</button>
          <button className={`pill ${chartMetric === 'tokens' ? 'active' : ''}`} onClick={() => onMetricChange('tokens')}>Tokens</button>
        </div>
      </div>

      {!series?.length ? (
        <div className="empty">No usage in selected range.</div>
      ) : (
        <>
          <div className="chart-wrap">
            {series.map((item, idx) => {
              const total = chartMetric === 'cost'
                ? (item.cost || 0)
                : (item.inputTokens || 0) + (item.cacheReadTokens || 0) + (item.cacheWriteTokens || 0) + (item.outputTokens || 0)
              const heightPct = total > 0 ? Math.max(4, (total / maxBarValue) * 100) : 0
              const offPeak = item.offpeakCost || 0
              const peak = item.peakCost || 0
              const flat = Math.max(0, (item.cost || 0) - offPeak - peak)
              const segs = chartMetric === 'cost'
                ? [
                    { v: flat, color: '#3b82f6' },
                    { v: offPeak, color: '#22c55e' },
                    { v: peak, color: '#eab308' },
                  ]
                : [
                    { v: item.cacheReadTokens || 0, color: '#93c5fd' },
                    { v: item.inputTokens || 0, color: '#3b82f6' },
                    { v: item.outputTokens || 0, color: '#1d4ed8' },
                  ]
              return (
                <div
                  key={item.date ?? item.hour ?? idx}
                  className="bar-col"
                  onMouseEnter={() => setHoveredBar(item)}
                  onMouseLeave={() => setHoveredBar(null)}
                >
                  <div className="bar-stack" style={{ height: `${heightPct}%` }}>
                    {segs.map((s, si) => s.v > 0 ? (
                      <div key={si} style={{ height: `${(s.v / (total || 1)) * 100}%`, background: s.color, minHeight: '2px' }} />
                    ) : null)}
                  </div>
                </div>
              )
            })}
          </div>
          <div className="chart-axis">
            <span>{seriesMode === 'hourly' ? '00:00' : series[0]?.date}</span>
            {seriesMode === 'hourly' && <span>06:00</span>}
            {seriesMode === 'hourly' && <span>12:00</span>}
            {seriesMode === 'hourly' && <span>18:00</span>}
            <span>{seriesMode === 'hourly' ? '23:00' : series[series.length - 1]?.date}</span>
          </div>
          <div className="chart-legend">
            {chartMetric === 'cost' ? (
              <>
                <span className="legend-item"><span className="dot" style={{ background: '#3b82f6' }} />Standard</span>
                <span className="legend-item"><span className="dot" style={{ background: '#eab308' }} />Peak</span>
                <span className="legend-item"><span className="dot" style={{ background: '#22c55e' }} />Off-Peak</span>
              </>
            ) : (
              <>
                <span className="legend-item"><span className="dot" style={{ background: '#93c5fd' }} />Cache Read</span>
                <span className="legend-item"><span className="dot" style={{ background: '#3b82f6' }} />Input</span>
                <span className="legend-item"><span className="dot" style={{ background: '#1d4ed8' }} />Output</span>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export default function App() {
  const [tab, setTab] = useState('global')
  const [range, setRange] = useState('all')
  const [groupBy, setGroupBy] = useState('model')
  const [chartMetric, setChartMetric] = useState('cost')
  const [excludedProviders, setExcludedProviders] = useState([])
  const [report, setReport] = useState(null)
  const [session, setSession] = useState(null)
  const [accountUsage, setAccountUsage] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [loading, setLoading] = useState(true)
  const [refreshingMap, setRefreshingMap] = useState(false)
  const [editingRoute, setEditingRoute] = useState(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState([])
  const [error, setError] = useState(null)
  const versionRef = useRef(0)
  const connectedRef = useRef(false)

  const callServer = useCallback(async (name, args = {}) => {
    const res = await mcpApp.callServerTool({ name, arguments: args })
    return res?.structuredContent || {}
  }, [])

  const loadReport = useCallback(async (nextRange = range, nextGroup = groupBy, nextExcluded = excludedProviders) => {
    setLoading(true)
    try {
      const data = await callServer('app_get_report', {
        range: nextRange,
        groupBy: nextGroup,
        excludedProviders: nextExcluded,
      })
      if (data.report) setReport(data.report)
      setError(null)
    } catch (err) {
      setError(err?.message || 'Failed to load report')
    } finally {
      setLoading(false)
    }
  }, [callServer, range, groupBy, excludedProviders])

  const loadSession = useCallback(async (conversationId) => {
    try {
      const data = await callServer('app_get_session', conversationId ? { conversationId } : {})
      if (data.session) setSession(data.session)
    } catch (err) {
      setError(err?.message || 'Failed to load conversation')
    }
  }, [callServer])

  const loadAccountUsage = useCallback(async () => {
    try {
      const data = await callServer('app_get_account_usage', {})
      if (data.accountUsage) setAccountUsage(data.accountUsage)
    } catch {
      // optional
    }
  }, [callServer])

  useEffect(() => {
    mcpApp.ontoolinput = () => {
      setLoading(true)
    }
    mcpApp.ontoolresult = (result) => {
      const sc = result?.structuredContent
      if (sc?.view === 'session') setTab('session')
      else if (sc?.view === 'global') setTab('global')
      if (sc?.report) setReport(sc.report)
      if (sc?.session) setSession(sc.session)
      if (sc?.accountUsage) setAccountUsage(sc.accountUsage)
      if (typeof sc?.version === 'number') versionRef.current = sc.version
      setLoading(false)
    }
    mcpApp.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme)
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
    }

    mcpApp.connect().then(async () => {
      connectedRef.current = true
      const ctx = mcpApp.getHostContext()
      if (ctx?.theme) applyDocumentTheme(ctx.theme)
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
      const data = await callServer('app_wait_update', {
        sinceVersion: 0,
        range: 'all',
        groupBy: 'model',
        excludedProviders: [],
      }).catch(() => ({}))
      if (typeof data.version === 'number') versionRef.current = data.version
      if (data.report) setReport(data.report)
      if (data.session) setSession(data.session)
      if (data.accountUsage) setAccountUsage(data.accountUsage)
      setLoading(false)
    }).catch((err) => {
      setError(err?.message || 'Failed to connect to host')
      setLoading(false)
    })
  }, [callServer])

  useEffect(() => {
    if (!autoRefresh) return
    let cancelled = false
    let waiting = false

    const waitLoop = async () => {
      if (cancelled || waiting) return
      waiting = true
      try {
        while (!cancelled && connectedRef.current && document.visibilityState === 'visible') {
          const data = await callServer('app_wait_update', {
            sinceVersion: versionRef.current,
            conversationId: session?.conversation?.id,
            range,
            groupBy,
            excludedProviders,
          })
          if (cancelled) break
          if (typeof data.version === 'number') versionRef.current = data.version
          if (data.changed) {
            if (data.report) setReport(data.report)
            if (data.session) setSession(data.session)
            if (data.accountUsage) setAccountUsage(data.accountUsage)
          }
        }
      } catch {
        // retry gently if connection hiccups
        if (!cancelled) setTimeout(() => { waiting = false; waitLoop() }, 2000)
        return
      }
      waiting = false
    }

    waitLoop()
    const onVisible = () => {
      if (document.visibilityState === 'visible') waitLoop()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [autoRefresh, callServer, session?.conversation?.id, range, groupBy, excludedProviders])

  useEffect(() => {
    if (!editingRoute) return
    let cancelled = false
    callServer('app_search_cost_map', { query: searchQuery, limit: 30 }).then((data) => {
      if (!cancelled && data.items) setSearchResults(data.items)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [editingRoute, searchQuery, callServer])

  const handleRangeChange = (next) => {
    setRange(next)
    loadReport(next, groupBy, excludedProviders)
  }

  const handleGroupChange = (next) => {
    setGroupBy(next)
    loadReport(range, next, excludedProviders)
  }

  const toggleProvider = (provider) => {
    const next = excludedProviders.includes(provider)
      ? excludedProviders.filter(p => p !== provider)
      : [...excludedProviders, provider]
    setExcludedProviders(next)
    loadReport(range, groupBy, next)
  }

  const handleRefreshCostMap = async () => {
    setRefreshingMap(true)
    try {
      await callServer('app_refresh_cost_map', {})
      await Promise.all([loadReport(), loadSession(session?.conversation?.id)])
    } catch (err) {
      setError(err?.message || 'Failed to refresh LiteLLM cost map')
    } finally {
      setRefreshingMap(false)
    }
  }

  const handleSelectMapping = async (route, key) => {
    await callServer('app_set_mapping', {
      provider: route.provider,
      model: route.model,
      key,
    })
    setEditingRoute(null)
    setSearchQuery('')
    await Promise.all([loadReport(), loadSession(session?.conversation?.id)])
  }

  const totalTokens = report
    ? report.totals.input + report.totals.cacheRead + report.totals.cacheWrite + report.totals.output
    : 0
  const cacheHitPct = calcCacheHit(report?.totals)

  const globalMetrics = useMemo(() => {
    if (!report) return null
    return {
      cost: report.totals.cost,
      tokens: totalTokens,
      calls: report.totals.calls,
      turns: report.totals.turns || 0,
    }
  }, [report, totalTokens])

  const sessionMetrics = useMemo(() => {
    if (!session?.found) return null
    return {
      cost: session.totals.cost,
      tokens: session.totals.input + session.totals.cacheRead + session.totals.cacheWrite + session.totals.output,
      calls: session.totals.calls,
      turns: session.totals.turns || 0,
      context: session.context?.currentTokens || 0,
    }
  }, [session])

  const globalDeltas = useMetricDeltas(`global:${range}:${excludedProviders.join(',')}`, globalMetrics)
  const sessionDeltas = useMetricDeltas(`session:${session?.conversation?.id || ''}`, sessionMetrics)

  return (
    <div className="app">
      <header className="header">
        <div className="title-group">
          <div>
            <h1 className="title">Model Cost</h1>
            <div className="subtitle">
              {report ? `${report.scanned.total} conversations · ${report.costMap?.count || 0} LiteLLM models` : 'Scanning local logs...'}
            </div>
          </div>
        </div>

        <div className="tabs">
          <button className={`tab ${tab === 'global' ? 'active' : ''}`} onClick={() => setTab('global')}>
            Global
          </button>
          <button className={`tab ${tab === 'session' ? 'active' : ''}`} onClick={() => setTab('session')}>
            Conversation
          </button>
          <button className={`tab ${tab === 'mappings' ? 'active' : ''}`} onClick={() => setTab('mappings')}>
            Price Mapping
            {report?.mappings?.some(m => m.status !== 'matched') ? ' •' : ''}
          </button>
        </div>

        <div className="actions">
          <button
            className={`pill ${autoRefresh ? 'active' : ''}`}
            onClick={() => setAutoRefresh(v => !v)}
            title="Auto-refresh when conversation logs update"
          >
            {autoRefresh ? 'Live' : 'Paused'}
          </button>
          <button className="btn" onClick={handleRefreshCostMap} disabled={refreshingMap}>
            {refreshingMap ? 'Updating...' : 'Update Cost Map'}
          </button>
          <button className="btn btn-primary" onClick={() => Promise.all([loadReport(), loadSession(session?.conversation?.id), loadAccountUsage()])} disabled={loading}>
            {loading ? 'Loading...' : 'Refresh'}
          </button>
        </div>
      </header>

      {accountUsage?.available && (
        <div className="account-bar">
          <div className="account-header">
            <div className="account-tier">
              <span className="badge badge-ok">{accountUsage.tierName || 'Account'}</span>
              {accountUsage.promptCredits !== null && (
                <span className="subtitle">Prompt Credits: {accountUsage.promptCredits}</span>
              )}
              {accountUsage.flowCredits !== null && (
                <span className="subtitle">· Flow Credits: {accountUsage.flowCredits}</span>
              )}
            </div>
            <span className="subtitle">Active quota window</span>
          </div>
          <div className="account-pools-grid">
            {accountUsage.pools.map((pool) => {
              const barColor = pool.remainingPct <= 20 ? '#dc2626' : pool.remainingPct <= 50 ? '#eab308' : '#22c55e'
              return (
                <div key={pool.name} className="pool-card">
                  <div className="pool-top">
                    <span className="pool-name">{pool.name}</span>
                    <span className="pool-pct" style={{ color: barColor }}>
                      {pool.remainingPct}% left
                    </span>
                  </div>
                  <div className="pool-track">
                    <div
                      className="pool-fill"
                      style={{
                        width: `${Math.max(2, Math.min(100, pool.remainingPct))}%`,
                        background: barColor,
                      }}
                    />
                  </div>
                  {pool.resetTime && (
                    <div className="subtitle" style={{ marginTop: 4 }}>
                      {fmtResetIn(pool.resetTime)}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {error && (
        <div className="card" style={{ borderColor: '#dc2626', color: '#dc2626' }}>
          {error}
        </div>
      )}

      {tab === 'global' && report && (
        <>
          <div className="toolbar">
            <div className="pill-group">
              {[
                ['all', 'All Time'],
                ['today', 'Today'],
                ['7d', '7 Days'],
                ['30d', '30 Days'],
              ].map(([id, label]) => (
                <button
                  key={id}
                  className={`pill ${range === id ? 'active' : ''}`}
                  onClick={() => handleRangeChange(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="pill-group">
              <span className="subtitle">Group by:</span>
              <select value={groupBy} onChange={(e) => handleGroupChange(e.target.value)}>
                <option value="model">Model</option>
                <option value="conversation">Conversation</option>
                <option value="provider">Provider</option>
                <option value="day">Day</option>
                <option value="phase">Peak / Off-Peak</option>
              </select>
            </div>
          </div>

          {report.providers.length > 0 && (
            <div className="pill-group">
              <span className="subtitle">Sources:</span>
              {report.providers.map((p) => (
                <button
                  key={p.provider}
                  className={`pill ${p.excluded ? 'excluded' : ''}`}
                  onClick={() => toggleProvider(p.provider)}
                  title="Click to toggle provider in totals"
                >
                  {p.provider} ({fmtUsd(p.cost)})
                </button>
              ))}
            </div>
          )}

          <div className="kpi-grid">
            <div className="card">
              <div className="kpi-label">Total Spend</div>
              <div className="kpi-value-row">
                <div className="kpi-value">{fmtUsd(report.totals.cost)}</div>
                {globalDeltas.cost && (
                  <span key={`gc-${globalDeltas.cost.seq}`} className="delta-pop">+{fmtUsd(globalDeltas.cost.value)}</span>
                )}
              </div>
              <div className="kpi-sub">
                Peak {fmtUsd(report.totals.peakCost)} · Off-Peak {fmtUsd(report.totals.offPeakCost)}
              </div>
            </div>
            <div className="card">
              <div className="kpi-label">Total Tokens</div>
              <div className="kpi-value-row">
                <div className="kpi-value">{fmtTok(totalTokens)}</div>
                {globalDeltas.tokens && (
                  <span key={`gt-${globalDeltas.tokens.seq}`} className="delta-pop">+{fmtTok(globalDeltas.tokens.value)}</span>
                )}
              </div>
              <div className="kpi-sub">Cache hit {cacheHitPct}%</div>
            </div>
            <div className="card">
              <div className="kpi-label">Calls / Turns</div>
              <div className="kpi-value-row">
                <div className="kpi-value">{report.totals.calls} / {report.totals.turns ?? 0}</div>
                {(globalDeltas.calls || globalDeltas.turns) && (
                  <span key={`gn-${globalDeltas.calls?.seq || 0}-${globalDeltas.turns?.seq || 0}`} className="delta-pop">
                    +{globalDeltas.calls?.value || 0}{globalDeltas.turns ? ` / +${globalDeltas.turns.value}` : ''}
                  </span>
                )}
              </div>
              <div className="kpi-sub">{report.scanned.cached}/{report.scanned.total} cached logs</div>
            </div>
            <div className="card">
              <div className="kpi-label">Unpriced Calls</div>
              <div className="kpi-value" style={{ color: report.totals.unpricedCalls > 0 ? '#dc2626' : 'inherit' }}>
                {report.totals.unpricedCalls}
              </div>
              <div className="kpi-sub">
                {report.totals.unpricedCalls > 0 ? 'Map in Price Mapping tab' : 'All models priced'}
              </div>
            </div>
          </div>

          <UsageChart
            series={report.series}
            seriesMode={report.seriesMode}
            chartMetric={chartMetric}
            onMetricChange={setChartMetric}
          />

          <div className="card">
            <div className="section-header">
              <h2 className="section-title">Breakdown</h2>
            </div>
            {report.groups.length === 0 ? (
              <div className="empty">No data</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th className="num">Cost</th>
                    <th className="num">Share</th>
                    <th className="num">Calls</th>
                    <th className="num">Input</th>
                    <th className="num">Cache Read</th>
                    <th className="num">Output</th>
                  </tr>
                </thead>
                <tbody>
                  {report.groups.map((g) => {
                    const share = report.totals.cost > 0 ? (g.cost / report.totals.cost) * 100 : 0
                    return (
                      <tr key={g.key}>
                        <td>{g.label}</td>
                        <td className="num">{fmtUsd(g.cost)}</td>
                        <td className="num">
                          <span className="bar-track"><span className="bar-fill" style={{ width: `${Math.min(100, share)}%` }} /></span>
                        </td>
                        <td className="num">{g.calls}</td>
                        <td className="num">{fmtTok(g.input)}</td>
                        <td className="num">{fmtTok(g.cacheRead)}</td>
                        <td className="num">{fmtTok(g.output)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      {tab === 'session' && (
        <div className="card">
          <div className="section-header">
            <h2 className="section-title">Conversation Detail</h2>
            {session?.conversations?.length > 0 && (
              <select
                value={session?.conversation?.id || ''}
                onChange={(e) => loadSession(e.target.value)}
              >
                {session.conversations.map((c) => (
                  <option key={c.id} value={c.id}>{c.title}</option>
                ))}
              </select>
            )}
          </div>

          {!session?.found ? (
            <div className="empty">No conversation logs found.</div>
          ) : (
            <>
              <div className="kpi-grid" style={{ marginBottom: 14 }}>
                <div className="card">
                  <div className="kpi-label">Total (with Subagents)</div>
                  <div className="kpi-value-row">
                    <div className="kpi-value">{fmtUsd(session.totals.cost)}</div>
                    {sessionDeltas.cost && (
                      <span key={`sc-${sessionDeltas.cost.seq}`} className="delta-pop">+{fmtUsd(sessionDeltas.cost.value)}</span>
                    )}
                  </div>
                  <div className="kpi-sub">
                    Self {fmtUsd(session.self.totals.cost)} · {session.subagents.length} subagents
                  </div>
                </div>
                <div className="card">
                  <div className="kpi-label">Total Tokens</div>
                  <div className="kpi-value-row">
                    <div className="kpi-value">
                      {fmtTok(session.totals.input + session.totals.cacheRead + session.totals.cacheWrite + session.totals.output)}
                    </div>
                    {sessionDeltas.tokens && (
                      <span key={`st-${sessionDeltas.tokens.seq}`} className="delta-pop">+{fmtTok(sessionDeltas.tokens.value)}</span>
                    )}
                  </div>
                  <div className="kpi-sub">
                    Cache hit {calcCacheHit(session.totals)}% · {fmtTok(session.totals.input)} / {fmtTok(session.totals.cacheRead)} / {fmtTok(session.totals.output)}
                  </div>
                </div>
                <div className="card">
                  <div className="kpi-label">Calls / Turns</div>
                  <div className="kpi-value-row">
                    <div className="kpi-value">{session.totals.calls} / {session.totals.turns ?? 0}</div>
                    {(sessionDeltas.calls || sessionDeltas.turns) && (
                      <span key={`sn-${sessionDeltas.calls?.seq || 0}-${sessionDeltas.turns?.seq || 0}`} className="delta-pop">
                        +{sessionDeltas.calls?.value || 0}{sessionDeltas.turns ? ` / +${sessionDeltas.turns.value}` : ''}
                      </span>
                    )}
                  </div>
                  <div className="kpi-sub">{session.totals.unpricedCalls} unpriced</div>
                </div>
                <div className="card">
                  <div className="kpi-label">Context Window</div>
                  <div className="kpi-value-row">
                    <div className="kpi-value">
                      {session.context
                        ? (session.context.pct !== null
                            ? `${session.context.pct.toFixed(1)}%`
                            : fmtTok(session.context.currentTokens))
                        : '-'}
                    </div>
                    {sessionDeltas.context && (
                      <span key={`sx-${sessionDeltas.context.seq}`} className="delta-pop">+{fmtTok(sessionDeltas.context.value)}</span>
                    )}
                  </div>
                  <div className="kpi-sub">
                    {session.context
                      ? (session.context.maxTokens
                          ? `${fmtTok(session.context.currentTokens)} / ${fmtTok(session.context.maxTokens)}`
                          : `${fmtTok(session.context.currentTokens)} (max unknown)`)
                      : 'No turns yet'}
                  </div>
                  {session.context?.pct !== null && session.context?.pct !== undefined && (
                    <div className="ctx-track">
                      <div
                        className="ctx-fill"
                        style={{
                          width: `${Math.min(100, session.context.pct)}%`,
                          background: session.context.pct >= 85 ? '#dc2626' : session.context.pct >= 60 ? '#eab308' : '#3b82f6',
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>

              <div style={{ marginBottom: 14 }}>
                <UsageChart
                  series={session.series}
                  seriesMode={session.seriesMode}
                  chartMetric={chartMetric}
                  onMetricChange={setChartMetric}
                />
              </div>

              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Pricing</th>
                    <th className="num">In / 1M</th>
                    <th className="num">Cache / 1M</th>
                    <th className="num">Out / 1M</th>
                    <th className="num">Calls</th>
                    <th className="num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {session.self.models.map((m) => (
                    <tr key={m.model}>
                      <td>{m.model}</td>
                      <td>
                        {m.resolvedKey ? (
                          <span className={`badge ${m.phase === 'offpeak' ? 'badge-offpeak' : m.phase === 'peak' ? 'badge-peak' : 'badge-ok'}`}>
                            {m.resolvedKey}
                          </span>
                        ) : (
                          <span className="badge badge-err">Unpriced</span>
                        )}
                      </td>
                      <td className="num">{m.rates ? fmtRate(m.rates.input) : '-'}</td>
                      <td className="num">{m.rates ? fmtRate(m.rates.cacheRead) : '-'}</td>
                      <td className="num">{m.rates ? fmtRate(m.rates.output) : '-'}</td>
                      <td className="num">{m.calls}</td>
                      <td className="num">{fmtUsd(m.cost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}

      {tab === 'mappings' && report && (
        <div className="card">
          <div className="section-header">
            <h2 className="section-title">Model Price Mapping</h2>
            <span className="subtitle">Map Antigravity model IDs to LiteLLM cost-map keys</span>
          </div>
          {report.mappings.length === 0 ? (
            <div className="empty">No model calls recorded yet.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Provider / Model</th>
                  <th>Status</th>
                  <th>Resolved Key</th>
                  <th className="num">Calls</th>
                  <th className="num">Action</th>
                </tr>
              </thead>
              <tbody>
                {report.mappings.map((m) => {
                  const id = `${m.provider}/${m.model}`
                  const isEditing = editingRoute && editingRoute.provider === m.provider && editingRoute.model === m.model
                  return (
                    <React.Fragment key={id}>
                      <tr>
                        <td><code>{id}</code></td>
                        <td>
                          <span className={`badge ${m.status === 'matched' ? 'badge-ok' : m.status === 'ambiguous' ? 'badge-warn' : 'badge-err'}`}>
                            {m.status}
                          </span>
                        </td>
                        <td>{m.resolvedKey ? <code>{m.resolvedKey}</code> : '-'}</td>
                        <td className="num">{m.calls}</td>
                        <td className="num">
                          <button className="btn" onClick={() => { setEditingRoute(isEditing ? null : m); setSearchQuery(m.model) }}>
                            {isEditing ? 'Close' : 'Map'}
                          </button>
                        </td>
                      </tr>
                      {isEditing && (
                        <tr>
                          <td colSpan={5}>
                            <div className="picker-popover">
                              <div className="toolbar">
                                <input
                                  type="text"
                                  value={searchQuery}
                                  onChange={(e) => setSearchQuery(e.target.value)}
                                  placeholder="Search LiteLLM model key (e.g. gemini-2.5-pro, claude-sonnet-4)..."
                                  style={{ flex: 1 }}
                                />
                                {m.source === 'rule' && (
                                  <button className="btn" onClick={() => handleSelectMapping(m, null)}>
                                    Clear Rule
                                  </button>
                                )}
                              </div>
                              <div className="picker-list">
                                {searchResults.map((item) => (
                                  <button
                                    key={item.key}
                                    className="picker-item"
                                    onClick={() => handleSelectMapping(m, item.key)}
                                  >
                                    <span><code>{item.key}</code></span>
                                    <span className="subtitle">
                                      In {fmtRate(item.rates.input)} · Cache {fmtRate(item.rates.cacheRead)} · Out {fmtRate(item.rates.output)}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  )
}
