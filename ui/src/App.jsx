import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'

const mcpApp = new McpApp({ name: 'agy-model-cost', version: '0.1.0' }, {})

function isSidecarMode() {
  if (typeof window === 'undefined') return false
  return (
    Boolean(window.sidecar) ||
    window.location.protocol === 'http:' ||
    window.location.protocol === 'https:' ||
    window.location.protocol === 'sidecar:'
  )
}

function getHostConversationId() {
  if (typeof window === 'undefined') return null
  const fromBridge = window.sidecar?.conversationId
  if (typeof fromBridge === 'string' && fromBridge.trim()) return fromBridge.trim()
  const fromQuery = new URLSearchParams(window.location.search).get('conversationId')
  if (typeof fromQuery === 'string' && fromQuery.trim()) return fromQuery.trim()
  return null
}

async function sidecarRequest(path, { method = 'GET', query = null, body = null } = {}) {
  let targetUrl = path
  if (query) {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue
      params.set(k, Array.isArray(v) ? v.join(',') : String(v))
    }
    const qs = params.toString()
    if (qs) targetUrl = `${path}?${qs}`
  }
  const fetchFn = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch
  const init = { method }
  if (body !== null && method !== 'GET') {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const res = await fetchFn(targetUrl, init)
  if (!res.ok) throw new Error(`${path}: ${res.status}`)
  return res.json()
}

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

function fmtDurationMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const totalMin = Math.max(1, Math.floor(ms / 60_000))
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

function fmtForecast(forecast) {
  if (!forecast) return null
  switch (forecast.status) {
    case 'exhausted':
      return { text: 'Exhausted', cls: 'forecast-risk' }
    case 'at_risk':
      return {
        text: `Runs out in ~${fmtDurationMs(forecast.etaMs)} (before reset)`,
        cls: 'forecast-risk',
      }
    case 'tight':
      return {
        text: `Tight (~${forecast.projectedRemainingAtResetPct}% left at reset)`,
        cls: 'forecast-warn',
      }
    case 'ok':
      return {
        text: `On track (~${forecast.projectedRemainingAtResetPct}% left at reset)`,
        cls: 'forecast-ok',
      }
    case 'idle':
      return { text: 'Full (idle)', cls: 'forecast-muted' }
    case 'early':
      return { text: 'Tracking pace…', cls: 'forecast-muted' }
    case 'resetting':
      return { text: 'Resetting soon', cls: 'forecast-muted' }
    default:
      return null
  }
}

/**
 * Track incremental positive deltas and smoothly tween displayed numeric values
 * from old to new for a scoped metric object.
 */
function useMetricDeltas(scopeKey, metrics, durationMs = 550) {
  const prevRef = useRef({ scopeKey: null, metrics: null })
  const displayRef = useRef(null)
  const rafRef = useRef(null)
  const timersRef = useRef(new Map())
  const [deltas, setDeltas] = useState({})
  const [display, setDisplay] = useState(metrics)

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
    }
  }, [])

  useEffect(() => {
    if (!metrics) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      displayRef.current = null
      setDisplay(null)
      return
    }
    if (prevRef.current.scopeKey !== scopeKey || !prevRef.current.metrics) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      for (const t of timersRef.current.values()) clearTimeout(t)
      timersRef.current.clear()
      prevRef.current = { scopeKey, metrics }
      displayRef.current = metrics
      setDisplay(metrics)
      setDeltas({})
      return
    }
    const prev = prevRef.current.metrics
    prevRef.current = { scopeKey, metrics }

    const startValues = displayRef.current || prev
    const changedKeys = []
    let hasNumericChange = false
    for (const key of Object.keys(metrics)) {
      const targetVal = metrics[key]
      const prevVal = prev[key]
      if (typeof targetVal === 'number' && Number.isFinite(targetVal)) {
        const diff = targetVal - (typeof prevVal === 'number' ? prevVal : 0)
        if (diff > 1e-9) changedKeys.push([key, diff])
        const startVal = typeof startValues[key] === 'number' ? startValues[key] : targetVal
        if (Math.abs(targetVal - startVal) > 1e-9) hasNumericChange = true
      }
    }

    if (hasNumericChange) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      const reduceMotion =
        typeof document !== 'undefined' &&
        (document.hidden || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

      if (reduceMotion) {
        displayRef.current = metrics
        setDisplay(metrics)
      } else {
        const startTime = performance.now()
        const tick = (now) => {
          const progress = Math.min(1, (now - startTime) / durationMs)
          const eased = 1 - Math.pow(1 - progress, 3)
          const frame = {}
          for (const key of Object.keys(metrics)) {
            const targetVal = metrics[key]
            const startVal = startValues[key]
            if (
              typeof targetVal === 'number' &&
              Number.isFinite(targetVal) &&
              typeof startVal === 'number' &&
              Number.isFinite(startVal)
            ) {
              frame[key] = startVal + (targetVal - startVal) * eased
            } else {
              frame[key] = targetVal
            }
          }
          displayRef.current = frame
          setDisplay(frame)
          if (progress < 1) {
            rafRef.current = requestAnimationFrame(tick)
          } else {
            rafRef.current = null
            displayRef.current = metrics
            setDisplay(metrics)
          }
        }
        rafRef.current = requestAnimationFrame(tick)
      }
    } else {
      displayRef.current = metrics
      setDisplay(metrics)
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
  }, [scopeKey, metrics, durationMs])

  return { deltas, display: display || metrics }
}

function CustomSelect({
  value,
  options,
  onChange,
  placeholder = 'Select…',
  align = 'left',
  searchable = false,
  searchPlaceholder = 'Filter…',
  maxWidth,
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const rootRef = useRef(null)
  const triggerRef = useRef(null)
  const searchRef = useRef(null)
  const optionRefs = useRef([])

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) || null,
    [options, value],
  )

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter((opt) => String(opt.label).toLowerCase().includes(q))
  }, [options, query])

  useEffect(() => {
    if (!open) return undefined
    const handlePointerDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      setQuery('')
      setActiveIndex(-1)
      return
    }
    const idx = filteredOptions.findIndex((opt) => opt.value === value)
    setActiveIndex(idx >= 0 ? idx : filteredOptions.length > 0 ? 0 : -1)

    const raf = requestAnimationFrame(() => {
      if (searchable) {
        searchRef.current?.focus()
      }
      if (idx >= 0) {
        optionRefs.current[idx]?.scrollIntoView({ block: 'nearest' })
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [open])

  useEffect(() => {
    if (!open) return
    if (activeIndex >= filteredOptions.length) {
      setActiveIndex(filteredOptions.length > 0 ? 0 : -1)
    }
  }, [filteredOptions.length, activeIndex, open])

  const selectOption = useCallback(
    (opt) => {
      if (!opt) return
      setOpen(false)
      if (opt.value !== value) {
        onChange(opt.value)
      }
      triggerRef.current?.focus()
    },
    [onChange, value],
  )

  const handleKeyNav = (e) => {
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        setOpen(true)
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (filteredOptions.length === 0) return
      const next = (activeIndex + 1) % filteredOptions.length
      setActiveIndex(next)
      optionRefs.current[next]?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (filteredOptions.length === 0) return
      const next = (activeIndex - 1 + filteredOptions.length) % filteredOptions.length
      setActiveIndex(next)
      optionRefs.current[next]?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter') {
      if (activeIndex >= 0 && filteredOptions[activeIndex]) {
        e.preventDefault()
        selectOption(filteredOptions[activeIndex])
      }
    }
  }

  return (
    <div
      ref={rootRef}
      className="custom-select"
      style={maxWidth ? { maxWidth } : undefined}
      onKeyDown={handleKeyNav}
    >
      <button
        ref={triggerRef}
        type="button"
        className="custom-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        title={selectedOption ? selectedOption.label : placeholder}
      >
        <span className="custom-select-label">
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <svg
          className={`custom-select-chevron ${open ? 'open' : ''}`}
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M2.5 4.5L6 8L9.5 4.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        <div
          className={`custom-select-menu ${align === 'right' ? 'align-right' : ''}`}
          role="listbox"
        >
          {searchable && options.length >= 6 && (
            <div className="custom-select-search">
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setActiveIndex(0)
                }}
                placeholder={searchPlaceholder}
              />
            </div>
          )}
          <div className="custom-select-list">
            {filteredOptions.length === 0 ? (
              <div className="custom-select-empty">No matching items</div>
            ) : (
              filteredOptions.map((opt, idx) => {
                const isSelected = opt.value === value
                const isActive = idx === activeIndex
                return (
                  <button
                    key={opt.value}
                    ref={(el) => { optionRefs.current[idx] = el }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`custom-select-option ${isSelected ? 'selected' : ''} ${isActive ? 'active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectOption(opt)}
                    title={opt.label}
                  >
                    <span className="custom-select-option-text">{opt.label}</span>
                    {isSelected && (
                      <svg
                        className="custom-select-check"
                        width="12"
                        height="12"
                        viewBox="0 0 12 12"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M2.5 6.2L4.8 8.5L9.5 3.5"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                  </button>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function UsageChart({ series, seriesMode, chartMetric, onMetricChange }) {
  const [hover, setHover] = useState(null)
  const chartRef = useRef(null)

  const hoveredIdx = hover?.index ?? null
  const hoveredBar = hoveredIdx !== null && series?.[hoveredIdx] ? series[hoveredIdx] : null

  const trackPointer = useCallback((event) => {
    const node = chartRef.current
    const count = series?.length || 0
    if (!node || count === 0) return
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0) return
    const x = event.clientX - rect.left
    const y = event.clientY - rect.top
    const index = Math.min(count - 1, Math.max(0, Math.floor(x / (rect.width / count))))
    const flipX = x > rect.width * 0.55
    const flipY = y > rect.height * 0.5
    setHover({
      index,
      left: x + (flipX ? -12 : 12),
      top: y + (flipY ? -12 : 12),
      flipX,
      flipY,
    })
  }, [series])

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

  const renderTooltip = () => {
    if (!hover || !hoveredBar) return null
    const when = seriesMode === 'hourly'
      ? `${String(hoveredBar.hour).padStart(2, '0')}:00 – ${String((hoveredBar.hour + 1) % 24).padStart(2, '0')}:00`
      : hoveredBar.date
    const totalTokens = (hoveredBar.inputTokens || 0) + (hoveredBar.cacheReadTokens || 0) + (hoveredBar.cacheWriteTokens || 0) + (hoveredBar.outputTokens || 0)
    const primaryValue = chartMetric === 'cost' ? fmtUsd(hoveredBar.cost) : `${fmtTok(totalTokens)} tok`
    const offPeak = hoveredBar.offpeakCost || 0
    const peak = hoveredBar.peakCost || 0
    const flat = Math.max(0, (hoveredBar.cost || 0) - offPeak - peak)

    const rows = []
    if (chartMetric === 'cost') {
      if (peak > 0) rows.push({ label: 'Peak', value: fmtUsd(peak), color: '#eab308' })
      if (offPeak > 0) rows.push({ label: 'Off-Peak', value: fmtUsd(offPeak), color: '#22c55e' })
      if (flat > 0) rows.push({ label: 'Standard', value: fmtUsd(flat), color: '#3b82f6' })
    }
    if ((hoveredBar.cacheReadTokens || 0) > 0) rows.push({ label: 'Cache Read', value: fmtTok(hoveredBar.cacheReadTokens), color: '#93c5fd' })
    if ((hoveredBar.cacheWriteTokens || 0) > 0) rows.push({ label: 'Cache Write', value: fmtTok(hoveredBar.cacheWriteTokens), color: '#60a5fa' })
    if ((hoveredBar.inputTokens || 0) > 0) rows.push({ label: 'Input', value: fmtTok(hoveredBar.inputTokens), color: '#3b82f6' })
    if ((hoveredBar.outputTokens || 0) > 0) rows.push({ label: 'Output', value: fmtTok(hoveredBar.outputTokens), color: '#1d4ed8' })
    if (chartMetric !== 'cost') rows.push({ label: 'Cost', value: fmtUsd(hoveredBar.cost) })
    rows.push({ label: 'Calls', value: String(hoveredBar.requests || 0) })

    return (
      <div
        className="chart-tooltip"
        style={{
          left: `${hover.left}px`,
          top: `${hover.top}px`,
          transform: `translate(${hover.flipX ? '-100%' : '0'}, ${hover.flipY ? '-100%' : '0'})`,
        }}
      >
        <div className="chart-tooltip-head">
          <span className="chart-tooltip-when">{when}</span>
          <span className="chart-tooltip-val">{primaryValue}</span>
        </div>
        {rows.map((r) => (
          <div key={r.label} className="chart-tooltip-row">
            <span className="chart-tooltip-label">
              {r.color && <span className="dot" style={{ background: r.color }} />}
              {r.label}
            </span>
            <span className="chart-tooltip-amount">{r.value}</span>
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className="card">
      <div className="section-header">
        <h2 className="section-title">
          {seriesMode === 'hourly' ? '24h Usage' : 'Daily Usage'}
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
          <div
            ref={chartRef}
            className="chart-wrap"
            onPointerMove={trackPointer}
            onPointerLeave={() => setHover(null)}
          >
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
                    { v: item.cacheWriteTokens || 0, color: '#60a5fa' },
                    { v: item.inputTokens || 0, color: '#3b82f6' },
                    { v: item.outputTokens || 0, color: '#1d4ed8' },
                  ]
              return (
                <div
                  key={item.date ?? item.hour ?? idx}
                  className={`bar-col ${hoveredIdx === idx ? 'active' : ''}`}
                >
                  <div className="bar-stack" style={{ height: `${heightPct}%` }}>
                    {segs.map((s, si) => s.v > 0 ? (
                      <div key={si} style={{ height: `${(s.v / (total || 1)) * 100}%`, background: s.color, minHeight: '2px' }} />
                    ) : null)}
                  </div>
                </div>
              )
            })}
            {renderTooltip()}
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
  const sidecarMode = useMemo(() => isSidecarMode(), [])
  const [tab, setTab] = useState(sidecarMode ? 'session' : 'global')
  const [range, setRange] = useState('all')
  const [groupBy, setGroupBy] = useState('model')
  const [chartMetric, setChartMetric] = useState('cost')
  const [excludedProviders, setExcludedProviders] = useState([])
  const [report, setReport] = useState(null)
  const [session, setSession] = useState(null)
  const [sessionTarget, setSessionTarget] = useState({
    conversationId: null,
    waitingForCurrent: false,
    manual: false,
  })
  const [accountUsage, setAccountUsage] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [loading, setLoading] = useState(true)
  const [refreshingMap, setRefreshingMap] = useState(false)
  const [editingRoute, setEditingRoute] = useState(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState([])
  const [error, setError] = useState(null)
  const [connected, setConnected] = useState(false)
  const versionRef = useRef(0)
  const connectedRef = useRef(false)
  const hasToolResultRef = useRef(false)
  const selectionSeqRef = useRef(0)
  const hostConvRef = useRef(getHostConversationId())
  const sessionTargetRef = useRef(sessionTarget)
  sessionTargetRef.current = sessionTarget

  const callServer = useCallback(async (name, args = {}) => {
    if (sidecarMode) {
      switch (name) {
        case 'app_get_report':
          return sidecarRequest('/api/report', { query: args })
        case 'app_get_session':
          return sidecarRequest('/api/session', { query: args })
        case 'app_wait_update':
          return sidecarRequest('/api/wait-update', { query: args })
        case 'app_get_account_usage':
          return sidecarRequest('/api/account-usage')
        case 'app_search_cost_map':
          return sidecarRequest('/api/cost-map/search', { query: args })
        case 'app_refresh_cost_map':
          return sidecarRequest('/api/cost-map/refresh', { method: 'POST' })
        case 'app_set_mapping':
          return sidecarRequest('/api/mapping', { method: 'POST', body: args })
        default:
          throw new Error(`Unknown sidecar action: ${name}`)
      }
    }
    const res = await mcpApp.callServerTool({ name, arguments: args })
    return res?.structuredContent || {}
  }, [sidecarMode])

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

  const applyHostSession = useCallback((nextSession) => {
    if (!nextSession) return
    selectionSeqRef.current += 1
    setSession(nextSession)
    if (nextSession.found) {
      setSessionTarget({
        conversationId: nextSession.conversation?.id || null,
        waitingForCurrent: false,
        manual: false,
      })
    } else {
      setSessionTarget({
        conversationId: nextSession.requestedId || null,
        waitingForCurrent: Boolean(nextSession.waitingForCurrent ?? true),
        manual: false,
      })
    }
  }, [])

  const loadSession = useCallback(async (conversationId, { allowFallback = true, seq = selectionSeqRef.current } = {}) => {
    try {
      const args = { allowFallback }
      if (conversationId) args.conversationId = conversationId
      const data = await callServer('app_get_session', args)
      if (selectionSeqRef.current !== seq) return
      if (data.session) setSession(data.session)
    } catch (err) {
      setError(err?.message || 'Failed to load conversation')
    }
  }, [callServer])

  const reloadCurrentSession = useCallback(() => {
    const target = sessionTargetRef.current
    return loadSession(target.conversationId || undefined, {
      allowFallback: !target.conversationId && !target.waitingForCurrent && !target.manual,
      seq: selectionSeqRef.current,
    })
  }, [loadSession])

  const handleSelectSession = useCallback((conversationId) => {
    if (!conversationId) return
    selectionSeqRef.current += 1
    const seq = selectionSeqRef.current
    setSessionTarget({
      conversationId,
      waitingForCurrent: false,
      manual: true,
    })
    loadSession(conversationId, { allowFallback: false, seq })
  }, [loadSession])

  const loadAccountUsage = useCallback(async () => {
    try {
      const data = await callServer('app_get_account_usage', {})
      if (data.accountUsage) setAccountUsage(data.accountUsage)
    } catch {
      // optional
    }
  }, [callServer])

  useEffect(() => {
    if (sidecarMode) {
      let cancelled = false
      const initialConv = getHostConversationId()
      hostConvRef.current = initialConv
      sidecarRequest('/api/init', {
        query: {
          conversationId: initialConv || '',
          range: 'all',
          groupBy: 'model',
        },
      }).then((data) => {
        if (cancelled) return
        connectedRef.current = true
        setConnected(true)
        if (typeof data.version === 'number') versionRef.current = data.version
        if (data.report) setReport(data.report)
        if (data.session) applyHostSession(data.session)
        if (data.accountUsage) setAccountUsage(data.accountUsage)
        setLoading(false)
      }).catch((err) => {
        if (cancelled) return
        setError(err?.message || 'Failed to connect to sidecar')
        setLoading(false)
      })

      const syncHostConversation = () => {
        const nextConv = getHostConversationId()
        if (nextConv === hostConvRef.current) return
        hostConvRef.current = nextConv
        selectionSeqRef.current += 1
        const seq = selectionSeqRef.current
        setSessionTarget({
          conversationId: nextConv,
          waitingForCurrent: true,
          manual: false,
        })
        loadSession(nextConv || undefined, { allowFallback: false, seq })
      }
      const timer = setInterval(syncHostConversation, 1000)
      window.addEventListener('focus', syncHostConversation)
      document.addEventListener('visibilitychange', syncHostConversation)
      return () => {
        cancelled = true
        clearInterval(timer)
        window.removeEventListener('focus', syncHostConversation)
        document.removeEventListener('visibilitychange', syncHostConversation)
      }
    }

    mcpApp.ontoolinput = () => {
      setLoading(true)
    }
    mcpApp.ontoolresult = (result) => {
      const sc = result?.structuredContent
      hasToolResultRef.current = true
      if (sc?.view === 'session') setTab('session')
      else if (sc?.view === 'global') setTab('global')
      if (sc?.report) setReport(sc.report)
      if (sc?.session) applyHostSession(sc.session)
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
      setConnected(true)
      const ctx = mcpApp.getHostContext()
      if (ctx?.theme) applyDocumentTheme(ctx.theme)
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
      if (hasToolResultRef.current) {
        setLoading(false)
        return
      }
      // Load report & session immediately without blocking on fetchAccountUsage()
      loadAccountUsage()
      const [reportRes, sessionRes] = await Promise.all([
        callServer('app_get_report', { range: 'all', groupBy: 'model', excludedProviders: [] }).catch(() => ({})),
        callServer('app_get_session', {}).catch(() => ({})),
      ])
      if (reportRes.report) setReport(reportRes.report)
      if (sessionRes.session && !hasToolResultRef.current) applyHostSession(sessionRes.session)
      setLoading(false)
    }).catch((err) => {
      setError(err?.message || 'Failed to connect to host')
      setLoading(false)
    })
  }, [sidecarMode, callServer, loadAccountUsage, applyHostSession, loadSession])

  useEffect(() => {
    if (!autoRefresh || !connected) return
    let cancelled = false
    let waiting = false

    const waitLoop = async () => {
      if (cancelled || waiting) return
      waiting = true
      try {
        while (!cancelled && connectedRef.current && document.visibilityState === 'visible') {
          const seq = selectionSeqRef.current
          const target = sessionTargetRef.current
          const data = await callServer('app_wait_update', {
            sinceVersion: versionRef.current,
            conversationId: target.conversationId || undefined,
            waitingForCurrent: target.waitingForCurrent && !target.manual,
            range,
            groupBy,
            excludedProviders,
          })
          if (cancelled) break
          if (typeof data.version === 'number') versionRef.current = data.version
          if (data.changed) {
            if (data.report) setReport(data.report)
            if (data.accountUsage) setAccountUsage(data.accountUsage)
            if (data.session && selectionSeqRef.current === seq) {
              if (target.manual) {
                if (data.session.found && data.session.conversation?.id === target.conversationId) {
                  setSession(data.session)
                }
              } else {
                setSession(data.session)
                if (data.session.found && data.session.conversation?.id) {
                  setSessionTarget({
                    conversationId: data.session.conversation.id,
                    waitingForCurrent: false,
                    manual: false,
                  })
                }
              }
            }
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
  }, [
    autoRefresh,
    connected,
    callServer,
    sessionTarget.conversationId,
    sessionTarget.waitingForCurrent,
    sessionTarget.manual,
    range,
    groupBy,
    excludedProviders,
  ])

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
      await Promise.all([loadReport(), reloadCurrentSession()])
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
    await Promise.all([loadReport(), reloadCurrentSession()])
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
      selfCost: session.self.totals.cost,
      tokens: session.totals.input + session.totals.cacheRead + session.totals.cacheWrite + session.totals.output,
      input: session.totals.input,
      cacheRead: session.totals.cacheRead,
      output: session.totals.output,
      calls: session.totals.calls,
      turns: session.totals.turns || 0,
      context: session.context?.currentTokens || 0,
      contextPct: session.context?.pct ?? null,
    }
  }, [session])

  const { deltas: globalDeltas, display: globalDisplay } = useMetricDeltas(`global:${range}:${excludedProviders.join(',')}`, globalMetrics)
  const { deltas: sessionDeltas, display: sessionDisplay } = useMetricDeltas(`session:${session?.conversation?.id || ''}`, sessionMetrics)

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
          <button
            className="btn btn-primary"
            onClick={() => {
              if (loading) return
              Promise.all([loadReport(), reloadCurrentSession(), loadAccountUsage()])
            }}
            aria-busy={loading}
          >
            Refresh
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
            <span className="subtitle">
              {accountUsage.groups?.length > 0 ? '5h & Weekly quota' : 'Active quota window'}
            </span>
          </div>
          {accountUsage.groups?.length > 0 ? (
            <div className="account-pools-grid">
              {accountUsage.groups.map((group) => (
                <div key={group.name} className="pool-card">
                  <div className="pool-top">
                    <span className="pool-name">{group.name}</span>
                  </div>
                  <div className="bucket-list">
                    {group.buckets.map((bucket) => {
                      const barColor = bucket.remainingPct <= 20 ? '#dc2626' : bucket.remainingPct <= 50 ? '#eab308' : '#22c55e'
                      const fc = fmtForecast(bucket.forecast)
                      return (
                        <div key={bucket.bucketId} className="bucket-row">
                          <div className="bucket-head">
                            <span className="bucket-label">{bucket.label}</span>
                            <span className="pool-pct" style={{ color: barColor }}>
                              {bucket.remainingPct}% left
                            </span>
                          </div>
                          <div className="pool-track">
                            <div
                              className="pool-fill"
                              style={{
                                width: `${Math.max(2, Math.min(100, bucket.remainingPct))}%`,
                                background: barColor,
                              }}
                            />
                          </div>
                          <div className="bucket-meta">
                            <span className="subtitle">
                              {bucket.resetTime ? fmtResetIn(bucket.resetTime) : 'Not started'}
                            </span>
                            {fc && <span className={`forecast-pill ${fc.cls}`}>{fc.text}</span>}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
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
          )}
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
              <CustomSelect
                value={groupBy}
                onChange={handleGroupChange}
                options={[
                  { value: 'model', label: 'Model' },
                  { value: 'conversation', label: 'Conversation' },
                  { value: 'provider', label: 'Provider' },
                  { value: 'day', label: 'Day' },
                  { value: 'phase', label: 'Peak / Off-Peak' },
                ]}
              />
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
                <div className="kpi-value">{fmtUsd(globalDisplay?.cost ?? report.totals.cost)}</div>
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
                <div className="kpi-value">{fmtTok(globalDisplay?.tokens ?? totalTokens)}</div>
                {globalDeltas.tokens && (
                  <span key={`gt-${globalDeltas.tokens.seq}`} className="delta-pop">+{fmtTok(globalDeltas.tokens.value)}</span>
                )}
              </div>
              <div className="kpi-sub">Cache hit {cacheHitPct}%</div>
            </div>
            <div className="card">
              <div className="kpi-label">Calls / Turns</div>
              <div className="kpi-value-row">
                <div className="kpi-value">{Math.round(globalDisplay?.calls ?? report.totals.calls)} / {Math.round(globalDisplay?.turns ?? report.totals.turns ?? 0)}</div>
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
            {(session?.conversations?.length > 0 || !session?.found) && (
              <CustomSelect
                value={session?.found ? session.conversation.id : ''}
                align="right"
                searchable
                searchPlaceholder="Filter conversations…"
                maxWidth={280}
                options={[
                  ...(!session?.found
                    ? [{ value: '', label: 'New conversation (waiting…)' }]
                    : []),
                  ...(session?.conversations || []).map((c) => ({
                    value: c.id,
                    label: c.title,
                  })),
                ]}
                onChange={(val) => {
                  if (val) handleSelectSession(val)
                }}
              />
            )}
          </div>

          {!session?.found ? (
            <div className="empty">
              {loading && !session
                ? 'Loading conversation...'
                : session?.waitingForCurrent || session?.requestedId
                  ? 'Waiting for the current conversation to start. Usage will appear here automatically once a turn runs.'
                  : 'No conversation logs found.'}
            </div>
          ) : (
            <>
              <div className="kpi-grid" style={{ marginBottom: 14 }}>
                <div className="card">
                  <div className="kpi-label">Total (with Subagents)</div>
                  <div className="kpi-value-row">
                    <div className="kpi-value">{fmtUsd(sessionDisplay?.cost ?? session.totals.cost)}</div>
                    {sessionDeltas.cost && (
                      <span key={`sc-${sessionDeltas.cost.seq}`} className="delta-pop">+{fmtUsd(sessionDeltas.cost.value)}</span>
                    )}
                  </div>
                  <div className="kpi-sub">
                    Self {fmtUsd(sessionDisplay?.selfCost ?? session.self.totals.cost)} · {session.subagents.length} subagents
                  </div>
                </div>
                <div className="card">
                  <div className="kpi-label">Total Tokens</div>
                  <div className="kpi-value-row">
                    <div className="kpi-value">
                      {fmtTok(sessionDisplay?.tokens ?? (session.totals.input + session.totals.cacheRead + session.totals.cacheWrite + session.totals.output))}
                    </div>
                    {sessionDeltas.tokens && (
                      <span key={`st-${sessionDeltas.tokens.seq}`} className="delta-pop">+{fmtTok(sessionDeltas.tokens.value)}</span>
                    )}
                  </div>
                  <div className="kpi-sub">
                    Cache hit {calcCacheHit({
                      input: sessionDisplay?.input ?? session.totals.input,
                      cacheRead: sessionDisplay?.cacheRead ?? session.totals.cacheRead,
                    })}% · {fmtTok(sessionDisplay?.input ?? session.totals.input)} / {fmtTok(sessionDisplay?.cacheRead ?? session.totals.cacheRead)} / {fmtTok(sessionDisplay?.output ?? session.totals.output)}
                  </div>
                </div>
                <div className="card">
                  <div className="kpi-label">Calls / Turns</div>
                  <div className="kpi-value-row">
                    <div className="kpi-value">{Math.round(sessionDisplay?.calls ?? session.totals.calls)} / {Math.round(sessionDisplay?.turns ?? session.totals.turns ?? 0)}</div>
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
                            ? `${(sessionDisplay?.contextPct ?? session.context.pct).toFixed(1)}%`
                            : fmtTok(sessionDisplay?.context ?? session.context.currentTokens))
                        : '-'}
                    </div>
                    {sessionDeltas.context && (
                      <span key={`sx-${sessionDeltas.context.seq}`} className="delta-pop">+{fmtTok(sessionDeltas.context.value)}</span>
                    )}
                  </div>
                  <div className="kpi-sub">
                    {session.context
                      ? (session.context.maxTokens
                          ? `${fmtTok(sessionDisplay?.context ?? session.context.currentTokens)} / ${fmtTok(session.context.maxTokens)}`
                          : `${fmtTok(sessionDisplay?.context ?? session.context.currentTokens)} (max unknown)`)
                      : 'No turns yet'}
                  </div>
                  {session.context?.pct !== null && session.context?.pct !== undefined && (
                    <div className="ctx-track">
                      <div
                        className="ctx-fill"
                        style={{
                          width: `${Math.min(100, sessionDisplay?.contextPct ?? session.context.pct)}%`,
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
