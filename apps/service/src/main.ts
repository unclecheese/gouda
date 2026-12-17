import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Agent, setGlobalDispatcher } from 'undici'
import { HANDSHAKE_PREFIX, REFUSED_PREFIX, type Handshake } from '@gouda/protocol/health.ts'
import { DataDirLockedError, retryWhileLocked } from '@gouda/server/data-lock.ts'
import { caffeinate } from '@gouda/server/keep-awake.ts'
import { createService } from '@gouda/server/service.ts'
import { shutdown } from '@gouda/server/shutdown.ts'
import { loginEnv } from '@gouda/server/login-env.ts'
import { plugins } from './plugins.ts'

// Node 26's fetch negotiates HTTP/2, and a server-closed h2 session can spin
// in native code growing its outbound buffer without bound (seen against api.github.com).
setGlobalDispatcher(new Agent({ allowH2: false }))

const dataDir = process.env.GOUDA_DATA_DIR ?? join(homedir(), 'Library', 'Application Support', 'Gouda')
const dataKey = process.env.GOUDA_DATA_KEY ?? (() => {
  console.error('GOUDA_DATA_KEY is not set; secrets will not survive a restart.')
  return randomBytes(32).toString('hex')
})()

const env = await loginEnv({ ...process.env })
delete env.GOUDA_DATA_KEY

const servicePlugins = plugins()
const service = await retryWhileLocked(
  () => createService({ dataDir, dataKey, env, plugins: servicePlugins, keepAwake: process.platform === 'darwin' ? caffeinate : undefined }),
  { waitMs: 5_000 },
).catch((error: unknown) => {
  if (!(error instanceof DataDirLockedError)) throw error
  process.stdout.write(`${REFUSED_PREFIX}${error.message}\n`)
  process.exit(1)
})
const handshake: Handshake = await service.listen(Number(process.env.GOUDA_PORT ?? 0))
process.stdout.write(`${HANDSHAKE_PREFIX}${JSON.stringify(handshake)}\n`)

let closing = false
const stop = () => {
  if (closing) return
  closing = true
  void shutdown(service, Number(process.env.GOUDA_SHUTDOWN_DEADLINE_MS) || undefined)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
// The shell owns our stdin; when it goes away, so do we.
process.stdin.on('end', stop)
process.stdin.resume()
