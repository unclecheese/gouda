import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'

const within = (path: string, root: string) => path === root || path.startsWith(root + sep)

/**
 * Resolves a relative path inside `root`, or returns null when it would leave it. The path must stay
 * inside lexically, and the real path of its nearest existing ancestor must stay inside the real root,
 * so a symlink can't lead out. A dangling symlink counts as existing and fails to resolve, so a write
 * can't follow it to create a file somewhere else.
 */
export function resolveInRoot(root: string, relPath: string): string | null {
  if (isAbsolute(relPath)) return null
  const base = resolve(root)
  const abs = resolve(base, relPath)
  if (!within(abs, base)) return null
  try {
    let probe = abs
    while (probe !== base) {
      try {
        lstatSync(probe)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return null
        probe = dirname(probe)
      }
    }
    return within(realpathSync(probe), realpathSync(base)) ? abs : null
  } catch {
    return null
  }
}
