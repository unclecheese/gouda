import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HANDSHAKE_PREFIX, type Handshake } from '@gouda/protocol/health.ts'
import { caffeinate } from '@gouda/server/keep-awake.ts'
import { createService } from '@gouda/server/service.ts'
import { loginEnv } from '@gouda/server/login-env.ts'
import { plugins } from './plugins.ts'

const dataDir = process.env.GOUDA_DATA_DIR ?? join(homedir(), 'Library', 'Application Support', 'Gouda')
const dataKey = process.env.GOUDA_DATA_KEY ?? (() => {
  console.error('GOUDA_DATA_KEY is not set; secrets will not survive a restart.')
  return randomBytes(32).toString('hex')
})()

const env = await loginEnv({ ...process.env })
delete env.GOUDA_DATA_KEY

const service = createService({ dataDir, dataKey, env, plugins: plugins(), keepAwake: process.platform === 'darwin' ? caffeinate : undefined })
const handshake: Handshake = await service.listen(Number(process.env.GOUDA_PORT ?? 0))
process.stdout.write(`${HANDSHAKE_PREFIX}${JSON.stringify(handshake)}\n`)

let closing = false
const shutdown = async () => {
  if (closing) return
  closing = true
  await service.close()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
// The shell owns our stdin; when it goes away, so do we.
process.stdin.on('end', shutdown)
process.stdin.resume()
