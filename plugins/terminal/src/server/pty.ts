import { chmodSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type * as NodePty from 'node-pty'

const require = createRequire(import.meta.url)
let loaded: typeof NodePty | null = null

/**
 * node-pty, with its spawn helper made executable first: pnpm and some packagers
 * drop the exec bit, and spawning then fails with "posix_spawnp failed".
 */
export function pty(): typeof NodePty {
  if (loaded) return loaded
  const root = dirname(require.resolve('node-pty/package.json'))
  for (const dir of ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release']) {
    const helper = join(root, dir, 'spawn-helper')
    try {
      if ((statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755)
    } catch {}
  }
  loaded = require('node-pty') as typeof NodePty
  return loaded
}
