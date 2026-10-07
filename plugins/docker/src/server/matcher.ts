import type { DockerContainerSummary } from '../contract.ts'

/**
 * Daemon path strings, not paths on this machine: POSIX and Windows absolute paths are normalised,
 * and traversal is refused rather than folded into a match.
 */
function absolutePath(path: string): string | null {
  if (!path) return null
  for (const char of path) if (char.charCodeAt(0) < 32) return null
  const windows = /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]/.test(path) || /^\/\/[^/]/.test(path)
  const value = windows ? path.replace(/\\/g, '/').toLowerCase() : path
  if (!windows && !value.startsWith('/')) return null
  const parts = value.split('/').filter(Boolean)
  if (parts.includes('..')) return null
  if (windows && (parts[0] === '?' || parts[0] === '.' || parts.some((p) => p !== '.' && /[. ]$/.test(p)))) return null
  const meaningful = parts.filter((p) => p !== '.')
  if (windows && value.startsWith('//')) {
    if (meaningful.length < 3 || meaningful.some((p) => p.includes(':'))) return null
    return `//${meaningful.join('/')}`
  }
  if (windows) return meaningful.length > 1 && meaningful.slice(1).every((p) => !p.includes(':')) ? meaningful.join('/') : null
  return meaningful.length ? `/${meaningful.join('/')}` : null
}

const isInside = (child: string, parent: string): boolean => {
  const c = absolutePath(child)
  const p = absolutePath(parent)
  return c !== null && p !== null && (c === p || c.startsWith(`${p}/`))
}

/** A container belongs to a worktree when its compose working dir is the worktree's folder or inside it. */
export function containerBelongsToWorktree(container: Pick<DockerContainerSummary, 'composeWorkingDir'>, worktreePath: string | null): boolean {
  return !!worktreePath && !!container.composeWorkingDir && isInside(container.composeWorkingDir, worktreePath)
}
