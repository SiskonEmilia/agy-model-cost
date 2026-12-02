/**
 * Event-driven update coordinator for agy-model-cost.
 *
 * Accepts fire-and-forget HTTP POST `/notify` triggers (from `hooks.json`) and
 * `fs.watch` events on `transcript.jsonl`, debounces rapid bursts into a single
 * version bump, and wakes any long-polling `waitForUpdate` callers.
 */
import { watch } from 'node:fs'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { getAntigravityHome } from './scanner.mjs'

function extractConversationIdFromFilename(filename) {
  if (!filename) return null
  const normalized = String(filename).replace(/\\/g, '/')
  if (!normalized.endsWith('transcript.jsonl')) return null
  const slashIdx = normalized.indexOf('/')
  if (slashIdx <= 0) return null
  const id = normalized.slice(0, slashIdx)
  if (!id || id === 'tempmediaStorage') return null
  return id
}

export class LiveCoordinator {
  /**
   * @param {{dataDir:string,antigravityHome?:string,debounceMs?:number,enableHttpNotify?:boolean}} options
   */
  constructor(options) {
    this.dataDir = options.dataDir
    this.antigravityHome = options.antigravityHome || getAntigravityHome()
    this.debounceMs = options.debounceMs ?? 250
    this.enableHttpNotify = options.enableHttpNotify !== false
    this.notifyPath = join(this.dataDir, 'notify.json')
    this.activePath = join(this.dataDir, 'active-conversation.json')
    this.version = 1
    this.waiters = new Set()
    this.debounceTimer = null
    this.pendingConversationIds = new Set()
    this.versionEvents = []
    this.httpServer = null
    this.watcher = null
    this.dataWatcher = null
    this.port = null
  }

  async start() {
    await mkdir(this.dataDir, { recursive: true })
    if (this.enableHttpNotify) {
      this.httpServer = createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/notify') {
          let body = ''
          req.setEncoding('utf8')
          req.on('data', (chunk) => {
            if (body.length < 16_384) body += chunk
          })
          req.on('end', () => {
            let convId = null
            try {
              const parsed = body.trim() ? JSON.parse(body) : null
              if (typeof parsed?.conversationId === 'string' && parsed.conversationId.trim()) {
                convId = parsed.conversationId.trim()
              }
            } catch {
              // ignore malformed notify payload
            }
            this.trigger(convId)
            res.writeHead(202, { 'Content-Type': 'application/json' })
            res.end('{"ok":true}')
          })
          req.on('error', () => {
            this.trigger()
            res.writeHead(202, { 'Content-Type': 'application/json' })
            res.end('{"ok":true}')
          })
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((resolve, reject) => {
        this.httpServer.once('error', reject)
        this.httpServer.listen(0, '127.0.0.1', () => {
          this.httpServer.removeListener('error', reject)
          const addr = this.httpServer.address()
          this.port = typeof addr === 'object' && addr ? addr.port : null
          resolve()
        })
      })
      if (this.port) {
        await writeFile(this.notifyPath, JSON.stringify({
          port: this.port,
          pid: process.pid,
          startedAt: Date.now(),
        })).catch(() => {})
      }
    }

    const brainDir = join(this.antigravityHome, 'brain')
    try {
      this.watcher = watch(brainDir, { recursive: true }, (_eventType, filename) => {
        if (!filename || String(filename).endsWith('transcript.jsonl')) {
          this.trigger(extractConversationIdFromFilename(filename))
        }
      })
      this.watcher.on('error', () => {})
    } catch {
      // brainDir might not exist yet; hooks will still trigger
    }

    try {
      this.dataWatcher = watch(this.dataDir, (_eventType, filename) => {
        if (filename && String(filename) !== 'active-conversation.json') return
        readFile(this.activePath, 'utf8')
          .then((raw) => {
            const parsed = JSON.parse(raw)
            const convId = typeof parsed?.conversationId === 'string' && parsed.conversationId.trim()
              ? parsed.conversationId.trim()
              : null
            this.trigger(convId)
          })
          .catch(() => {
            this.trigger()
          })
      })
      this.dataWatcher.on('error', () => {})
    } catch {
      // ignore dataDir watch failures
    }
  }

  /**
   * Collect conversation IDs updated strictly after `sinceVersion`.
   * @param {number} sinceVersion
   * @returns {string[]}
   */
  getUpdatedConversationIds(sinceVersion) {
    const ids = new Set()
    for (const ev of this.versionEvents) {
      if (ev.version > sinceVersion) {
        for (const id of ev.conversationIds) ids.add(id)
      }
    }
    return [...ids]
  }

  /**
   * Schedule a debounced version bump, aggregating rapid triggers.
   * @param {string|null} [conversationId]
   */
  trigger(conversationId = null) {
    if (conversationId) this.pendingConversationIds.add(conversationId)
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.version += 1
      const conversationIds = [...this.pendingConversationIds]
      this.pendingConversationIds.clear()
      this.versionEvents.push({ version: this.version, conversationIds })
      if (this.versionEvents.length > 50) {
        this.versionEvents.splice(0, this.versionEvents.length - 50)
      }
      for (const resolve of this.waiters) {
        resolve({ changed: true, version: this.version, conversationIds })
      }
      this.waiters.clear()
    }, this.debounceMs)
    if (typeof this.debounceTimer.unref === 'function') this.debounceTimer.unref()
  }

  /**
   * Wait until `version > sinceVersion` or `timeoutMs` elapses.
   * @param {number} sinceVersion
   * @param {number} [timeoutMs]
   * @returns {Promise<{changed:boolean,version:number,conversationIds?:string[]}>}
   */
  waitForUpdate(sinceVersion, timeoutMs = 25_000) {
    if (typeof sinceVersion === 'number' && this.version > sinceVersion) {
      return Promise.resolve({
        changed: true,
        version: this.version,
        conversationIds: this.getUpdatedConversationIds(sinceVersion),
      })
    }
    return new Promise((resolve) => {
      let timer = null
      const done = (result) => {
        if (timer) clearTimeout(timer)
        this.waiters.delete(done)
        resolve(result)
      }
      this.waiters.add(done)
      timer = setTimeout(() => {
        done({ changed: false, version: this.version })
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
  }

  async close() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    for (const resolve of this.waiters) {
      resolve({ changed: false, version: this.version })
    }
    this.waiters.clear()
    if (this.watcher) {
      this.watcher.close()
      this.watcher = null
    }
    if (this.dataWatcher) {
      this.dataWatcher.close()
      this.dataWatcher = null
    }
    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(resolve))
      this.httpServer = null
    }
    if (this.enableHttpNotify) {
      await unlink(this.notifyPath).catch(() => {})
    }
  }
}
