import { createHash } from 'node:crypto'
import { createServer } from 'node:net'

export const PORT_BAND_START = 41000
export const PORT_BAND_SIZE = 1000

/** Where a worktree's search for a port starts, so the same worktree tends to land on the same port. */
export function seedPort(worktreeId: string): number {
  return PORT_BAND_START + (createHash('sha256').update(worktreeId).digest().readUInt32BE(0) % PORT_BAND_SIZE)
}

/**
 * The worktree's port: `current` while it's still free, otherwise the first free one in the band from its seed,
 * skipping the ports other worktrees hold. Null when the whole band is taken.
 */
export async function pickPort(worktreeId: string, current: number | null, held: ReadonlySet<number>, isFree: (port: number) => Promise<boolean>): Promise<number | null> {
  if (current != null && await isFree(current)) return current
  const seed = seedPort(worktreeId) - PORT_BAND_START
  for (let i = 0; i < PORT_BAND_SIZE; i++) {
    const port = PORT_BAND_START + ((seed + i) % PORT_BAND_SIZE)
    if (port !== current && !held.has(port) && await isFree(port)) return port
  }
  return null
}

const listens = (port: number, host: string): Promise<boolean | null> =>
  new Promise((resolve) => {
    const server = createServer()
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE' || error.code === 'EACCES' ? false : null))
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)))
  })

/** Whether nothing listens on `port` on either loopback address. A Mac without IPv6 loopback counts only IPv4. */
export async function portIsFree(port: number): Promise<boolean> {
  const [v4, v6] = await Promise.all([listens(port, '127.0.0.1'), listens(port, '::1')])
  return v4 !== false && v6 !== false
}
