/**
 * Event-driven update coordinator for agy-model-cost.
 *
 * Accepts fire-and-forget HTTP POST `/notify` triggers (from `hooks.json`) and
 * `fs.watch` events on `transcript.jsonl`, debounces rapid bursts into a single
 * version bump, and wakes any long-polling `waitForUpdate` callers.
 */
import { watch } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { getAntigravityHome } from './scanner.mjs'

export class LiveCoordinator {
  /**
   * @param {{dataDir:string,antigravityHome?:string,debounceMs?:number}} options
   */
  constructor(options) {
    this.dataDir = options.dataDir
    this.antigravityHome = options.antigravityHome || getAntigravityHome()
    this.debounceMs = options.debounceMs ?? 250
    this.notifyPath = join(this.dataDir, 'notify.json')
    this.version = 1
    this.waiters = new Set()
    this.debounceTimer = null
    this.httpServer = null
    this.watcher = null
    this.port = null
  }

  async start() {
    await mkdir(this.dataDir, { recursive: true })
    this.httpServer = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/notify') {
        this.trigger()
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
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

    const brainDir = join(this.antigravityHome, 'brain')
    try {
      this.watcher = watch(brainDir, { recursive: true }, (_eventType, filename) => {
        if (!filename || String(filename).endsWith('transcript.jsonl')) {
          this.trigger()
        }
      })
      this.watcher.on('error', () => {})
    } catch {
      // brainDir might not exist yet; hooks will still trigger
    }
  }

  /**
   * Schedule a debounced version bump, aggregating rapid triggers.
   */
  trigger() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.version += 1
      for (const resolve of this.waiters) {
        resolve({ changed: true, version: this.version })
      }
      this.waiters.clear()
    }, this.debounceMs)
    if (typeof this.debounceTimer.unref === 'function') this.debounceTimer.unref()
  }

  /**
   * Wait until `version > sinceVersion` or `timeoutMs` elapses.
   * @param {number} sinceVersion
   * @param {number} [timeoutMs]
   * @returns {Promise<{changed:boolean,version:number}>}
   */
  waitForUpdate(sinceVersion, timeoutMs = 25_000) {
    if (typeof sinceVersion === 'number' && this.version > sinceVersion) {
      return Promise.resolve({ changed: true, version: this.version })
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
    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(resolve))
      this.httpServer = null
    }
    await unlink(this.notifyPath).catch(() => {})
  }
}
