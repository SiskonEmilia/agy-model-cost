import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dataDir = process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-model-cost')
const notifyPath = join(dataDir, 'notify.json')

try {
  const info = JSON.parse(await readFile(notifyPath, 'utf8'))
  if (info?.port) {
    await fetch(`http://127.0.0.1:${info.port}/notify`, {
      method: 'POST',
      signal: AbortSignal.timeout(150),
    }).catch(() => {})
  }
} catch {
  // Server not running or no notify.json; ignore
}

process.stdout.write('{}\n')
