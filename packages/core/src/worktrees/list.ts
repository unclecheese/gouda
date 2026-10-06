// Ported from agent-thing's worktree-service: `git worktree list --porcelain` parsing and path convention.
export type DiscoveredWorktree = { path: string; branch: string | null; bare: boolean; prunable: boolean }

export function parseWorktreeList(stdout: string): DiscoveredWorktree[] {
  const out: DiscoveredWorktree[] = []
  for (const block of stdout.split(/\n\s*\n/)) {
    const trimmed = block.trim()
    if (!trimmed) continue
    let path = ''
    let branch: string | null = null
    let bare = false
    let prunable = false
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
      else if (line.trim() === 'bare') bare = true
      else if (line.startsWith('prunable')) prunable = true
    }
    if (path) out.push({ path, branch, bare, prunable })
  }
  return out
}

/** Sibling folder convention: `<parent>/<repo>.worktrees/<branch>`, with the branch flattened to one segment. */
export function worktreePath(repoPath: string, branch: string): string {
  const trimmed = repoPath.replace(/\/+$/, '')
  const parent = trimmed.slice(0, trimmed.lastIndexOf('/')) || '/'
  const repo = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return `${parent === '/' ? '' : parent}/${repo}.worktrees/${branch.replace(/[^a-zA-Z0-9._-]/g, '-')}`
}
