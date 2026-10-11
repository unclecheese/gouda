import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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

/** Where `abs` really is: its nearest existing ancestor with symlinks resolved, then the rest of the path. */
export const realLocation = (abs: string): string => {
  const rest: string[] = []
  for (let probe = abs; ; probe = dirname(probe)) {
    try {
      return join(realpathSync(probe), ...rest.reverse())
    } catch {
      if (dirname(probe) === probe) return abs
      rest.push(basename(probe))
    }
  }
}

/** Whether `abs`, once symlinks are resolved, is `root`'s `.git` or inside it, in any case. */
export function insideGit(root: string, abs: string): boolean {
  const [first] = relative(realpathSync(root), realLocation(abs)).split(sep)
  return first?.toLowerCase() === '.git'
}
