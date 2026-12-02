/**
 * Antigravity local transcript scanner and conversation metadata reader.
 *
 * Reads `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`
 * and enriches conversations from `conversation_summaries.db` (read-only).
 */
import { createRequire } from 'node:module'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { count } from './pricing.mjs'

const require = createRequire(import.meta.url)

/**
 * Resolve the Antigravity app data root directory.
 * @returns {string}
 */
export function getAntigravityHome() {
  if (process.env.ANTIGRAVITY_HOME) return process.env.ANTIGRAVITY_HOME
  return join(homedir(), '.gemini', 'antigravity')
}

/**
 * Infer a provider label from an Antigravity model identifier.
 * @param {string} model
 * @returns {string}
 */
export function inferProvider(model) {
  const m = String(model || '').toLowerCase()
  if (m.includes('/')) return m.split('/')[0]
  if (m.startsWith('gemini')) return 'gemini'
  if (m.startsWith('claude')) return 'anthropic'
  if (m.startsWith('gpt-') || /^o[134](-|$)/.test(m)) return 'openai'
  if (m.startsWith('deepseek')) return 'deepseek'
  if (m.startsWith('qwen')) return 'dashscope'
  return 'antigravity'
}

/**
 * Parse one `transcript.jsonl` file into normalized model-call rows and user turn count.
 * @param {string} filePath
 * @returns {Promise<{rows:{provider:string,model:string,timeMs:number,usage:{input:number,cacheRead:number,cacheWrite:number,output:number}}[],turns:number}>}
 */
export async function scanTranscriptDetails(filePath) {
  const raw = await readFile(filePath, 'utf8')
  const rows = []
  let turns = 0
  let compacted = false
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object') continue
    if (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') {
      turns += 1
    }
    if (obj.type === 'CHECKPOINT') {
      compacted = true
    }
    if (typeof obj.model !== 'string' || !obj.model) continue
    const input = count(obj.input_tokens)
    const cacheRead = count(obj.cache_read_tokens)
    const cacheWrite = count(obj.cache_creation_tokens)
    const output = count(obj.output_tokens)
    if (input + cacheRead + cacheWrite + output === 0) continue
    const parsedTime = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN
    const timeMs = Number.isFinite(parsedTime) ? parsedTime : 0
    rows.push({
      provider: inferProvider(obj.model),
      model: obj.model,
      timeMs,
      usage: { input, cacheRead, cacheWrite, output },
    })
    compacted = false
  }
  if (turns === 0 && rows.length > 0) turns = 1
  return { rows, turns, compacted }
}

/**
 * Parse one `transcript.jsonl` file into normalized model-call rows.
 * @param {string} filePath
 */
export async function scanTranscriptFile(filePath) {
  const { rows } = await scanTranscriptDetails(filePath)
  return rows
}

/**
 * Load conversation titles, workspace URIs, and parent/child relationships
 * from `conversation_summaries.db` if available.
 * @param {string} antigravityHome
 * @returns {Map<string, {title:string,workspaceUris:string[],parentId:string,nestingDepth:number,lastModifiedMs:number}>}
 */
export function loadConversationMetadata(antigravityHome = getAntigravityHome()) {
  const map = new Map()
  try {
    const dbPath = join(antigravityHome || getAntigravityHome(), 'conversation_summaries.db')
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = db.prepare(
        'SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth, last_modified_time FROM conversation_summaries'
      ).all()
      for (const row of rows) {
        let workspaceUris = []
        try {
          const parsed = JSON.parse(row.workspace_uris || '[]')
          if (Array.isArray(parsed)) workspaceUris = parsed
        } catch {
          // ignore malformed json
        }
        const modMs = row.last_modified_time ? Date.parse(row.last_modified_time) : 0
        map.set(row.conversation_id, {
          title: row.title || row.conversation_id.slice(0, 8),
          workspaceUris,
          parentId: row.parent_conversation_id || '',
          nestingDepth: Number(row.nesting_depth) || 0,
          lastModifiedMs: Number.isFinite(modMs) ? modMs : 0,
        })
      }
    } finally {
      db.close()
    }
  } catch {
    // Graceful fallback if DB is missing or locked
  }
  return map
}

/**
 * Compute a lightweight revision string from `mtimeMs` + `size` of all `transcript.jsonl` files.
 * Avoids reading/parsing any logs when nothing changed.
 * @param {string} [antigravityHome]
 * @returns {Promise<string>}
 */
export async function getLogsRevision(antigravityHome = getAntigravityHome()) {
  const brainDir = join(antigravityHome, 'brain')
  let entries = []
  try {
    entries = await readdir(brainDir, { withFileTypes: true })
  } catch {
    return ''
  }
  const parts = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'tempmediaStorage') continue
    const p = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      const s = await stat(p)
      parts.push(`${entry.name}:${s.mtimeMs}:${s.size}`)
    } catch {
      // ignore missing
    }
  }
  parts.sort()
  return parts.join('|')
}

/**
 * Scan all Antigravity conversations under `<antigravityHome>/brain/` using
 * a per-conversation mtime/size cache under `<dataDir>/cache/`.
 * @param {{antigravityHome?:string,dataDir?:string}} options
 */
export async function scanAllConversations(options = {}) {
  const antigravityHome = options.antigravityHome || getAntigravityHome()
  const brainDir = join(antigravityHome, 'brain')
  const cacheDir = options.dataDir ? join(options.dataDir, 'cache') : null
  if (cacheDir) await mkdir(cacheDir, { recursive: true })

  const metadata = loadConversationMetadata(antigravityHome)
  let entries = []
  try {
    entries = await readdir(brainDir, { withFileTypes: true })
  } catch {
    return []
  }

  const conversations = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const id = entry.name
    if (id === 'tempmediaStorage') continue
    const transcriptPath = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
    let fileStat
    try {
      fileStat = await stat(transcriptPath)
    } catch {
      continue
    }

    let rows = null
    let turns = 0
    let compacted = false
    let fromCache = false
    const cacheFile = cacheDir ? join(cacheDir, `${id}.json`) : null
    if (cacheFile) {
      try {
        const cached = JSON.parse(await readFile(cacheFile, 'utf8'))
        if (
          cached &&
          cached.mtimeMs === fileStat.mtimeMs &&
          cached.size === fileStat.size &&
          Array.isArray(cached.rows) &&
          typeof cached.turns === 'number' &&
          typeof cached.compacted === 'boolean'
        ) {
          rows = cached.rows
          turns = cached.turns
          compacted = cached.compacted
          fromCache = true
        }
      } catch {
        // cache miss
      }
    }

    if (!rows) {
      try {
        const scanned = await scanTranscriptDetails(transcriptPath)
        rows = scanned.rows
        turns = scanned.turns
        compacted = scanned.compacted
        if (cacheFile) {
          await writeFile(cacheFile, JSON.stringify({
            mtimeMs: fileStat.mtimeMs,
            size: fileStat.size,
            turns,
            compacted,
            rows,
          })).catch(() => {})
        }
      } catch {
        continue
      }
    }

    const meta = metadata.get(id)
    const lastRowTime = rows.length > 0 ? rows[rows.length - 1].timeMs : 0
    conversations.push({
      id,
      title: meta?.title || id.slice(0, 8),
      workspaceUris: meta?.workspaceUris || [],
      parentId: meta?.parentId || '',
      nestingDepth: meta?.nestingDepth || 0,
      lastModifiedMs: meta?.lastModifiedMs || lastRowTime || fileStat.mtimeMs,
      fromCache,
      turns,
      compacted,
      rows,
    })
  }

  conversations.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs)
  return conversations
}
