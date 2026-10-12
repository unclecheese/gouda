import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { badRequest, conflict, type HttpError } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { Branch, Branches, BranchWorktree, SwitchRequest } from '../contract/changes.ts'

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** The live Gouda worktree of the project at `path`, if any. */
function worktreeAt(ctx: ServiceContext, projectId: string, path: string): Worktree | undefined {
  const wanted = canonical(path)
  return ctx.worktrees.list(projectId).find((w) => w.archivedAt == null && canonical(w.path) === wanted)
}

/**
 * The worktree's branch and what it can switch to: local branches newest first, then each remote's that have no local
 * branch of the same name, the base remote's first and the rest in config order. A branch checked out in another
 * worktree names it.
 */
export async function branchesOf(ctx: ServiceContext, worktree: Worktree): Promise<Branches> {
  const [current, refs, checkedOut, configured] = await Promise.all([
    ctx.git.currentBranch(worktree.path),
    ctx.git.branchRefs(worktree.path),
    ctx.git.worktrees(worktree.path),
    ctx.git.remotes(worktree.path),
  ])
  const base = ctx.projects.get(worktree.projectId).baseRemote
  const remotes = configured.map((r) => r.name).sort((a, b) => Number(b === base) - Number(a === base))
  const here = canonical(worktree.path)
  const elsewhere = new Map(checkedOut.filter((w) => w.branch != null && !w.bare && canonical(w.path) !== here).map((w) => [w.branch!, w.path]))
  const local = new Set(refs.filter((ref) => ref.remote == null).map((ref) => ref.branch))
  const rank = (remote: string | null) => (remote == null ? -1 : remotes.indexOf(remote))
  const branches = refs
    .filter((ref) => ref.remote == null || (remotes.includes(ref.remote) && !local.has(ref.branch)))
    .sort((a, b) => rank(a.remote) - rank(b.remote))
    .map(({ branch, remote, updatedAt }): Branch => {
      const path = remote == null ? elsewhere.get(branch) : undefined
      if (!path) return { name: branch, remote, updatedAt }
      return { name: branch, remote, updatedAt, worktree: branchWorktree(ctx, worktree.projectId, path) }
    })
  return { current, remotes, branches }
}

/** The worktree at `path`, with Gouda's id and name for it when it's one of the project's. */
function branchWorktree(ctx: ServiceContext, projectId: string, path: string): BranchWorktree {
  const known = worktreeAt(ctx, projectId, path)
  return known ? { path, id: known.id, name: known.name } : { path }
}

/** `branch_in_use` for `branch`, checked out at `path`, naming the worktree Gouda knows there. */
export function branchInUse(ctx: ServiceContext, worktree: Worktree, branch: string, path: string): HttpError {
  const there = branchWorktree(ctx, worktree.projectId, path)
  const where = there.name ? `another worktree, “${there.name}”` : `another worktree, at ${path}`
  return conflict('branch_in_use', `${branch} is checked out in ${where}. Go there to work on it.`, { worktree: there })
}

/** The body of a switch request, refusing one that names no branch. */
export function switchRequest(body: unknown): SwitchRequest {
  const { branch, remote, create, stash, force } = (body ?? {}) as Record<string, unknown>
  if (typeof branch !== 'string' || !branch.trim()) throw badRequest('bad_branch', 'Name a branch to switch to.')
  const base = (create as { base?: unknown } | null | undefined)?.base
  return {
    branch: branch.trim(),
    ...(typeof remote === 'string' ? { remote } : {}),
    ...(create != null && typeof create === 'object' ? { create: typeof base === 'string' && base.trim() ? { base: base.trim() } : {} } : {}),
    stash: stash === true,
    force: force === true,
  }
}
