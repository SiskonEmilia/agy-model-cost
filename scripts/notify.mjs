import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dataDir = process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-model-cost')
const notifyPath = join(dataDir, 'notify.json')
const activePath = join(dataDir, 'active-conversation.json')

async function readHookPayload() {
  if (process.stdin.isTTY) return null
  return new Promise((resolve) => {
    let raw = ''
    let settled = false
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin.removeAllListeners('data')
      process.stdin.removeAllListeners('end')
      process.stdin.removeAllListeners('error')
      resolve(val)
    }
    const timer = setTimeout(() => finish(null), 120)
    if (typeof timer.unref === 'function') timer.unref()
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => { raw += chunk })
    process.stdin.on('end', () => {
      try {
        const trimmed = raw.trim()
        finish(trimmed ? JSON.parse(trimmed) : null)
      } catch {
        finish(null)
      }
    })
    process.stdin.on('error', () => finish(null))
  })
}

const payload = await readHookPayload()
const conversationId = typeof payload?.conversationId === 'string' && payload.conversationId.trim()
  ? payload.conversationId.trim()
  : null
const hookEventName = typeof payload?.hookEventName === 'string' ? payload.hookEventName : null
const workspacePaths = Array.isArray(payload?.workspacePaths)
  ? payload.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
  : []

if (conversationId) {
  try {
    await mkdir(dataDir, { recursive: true })
    await writeFile(activePath, JSON.stringify({
      conversationId,
      hookEventName,
      workspacePaths,
      updatedAt: Date.now(),
    }))
  } catch {
    // ignore write failures
  }
}

try {
  const info = JSON.parse(await readFile(notifyPath, 'utf8'))
  if (info?.port) {
    await fetch(`http://127.0.0.1:${info.port}/notify`, {
      method: 'POST',
      headers: conversationId ? { 'Content-Type': 'application/json' } : undefined,
      body: conversationId ? JSON.stringify({ conversationId, hookEventName }) : undefined,
      signal: AbortSignal.timeout(150),
    }).catch(() => {})
  }
} catch {
  // Server not running or no notify.json; ignore
}

process.stdout.write('{}\n')
