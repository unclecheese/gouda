import { needsPush, operationInProgress, type GitStatus } from '@gouda/protocol/domain.ts'
import type { IconName } from '@gouda/ui/kit.tsx'

export type RemoteActionId = 'publish' | 'fetch' | 'pull' | 'pull-rebase' | 'rebase' | 'merge' | 'push' | 'force-push'

export type RemoteAction = {
  id: RemoteActionId
  label: string
  /** What its button reads while it runs. */
  running: string
  icon: IconName
  /** The Changes route it posts to. */
  route: 'fetch' | 'pull' | 'rebase' | 'merge' | 'push'
  /** What it posts, beside the `force` of a busy prompt's confirmation. */
  body?: { rebase?: true; force?: true }
  /** What it reads once armed, for an action that asks twice. */
  confirm?: string
  /** The git it runs, for its tooltip. */
  command: string
  /** Why it can't run now, or null when it can. */
  blocked: string | null
}

/** The chevron menu's actions, in order. */
export const REMOTE_MENU: Array<RemoteActionId | 'separator'> = ['fetch', 'pull', 'pull-rebase', 'rebase', 'merge', 'push', 'separator', 'force-push']

/** `baseRemote` is the remote whose copy of the default branch Rebase on <default> and Merge <default> fetch and take in. */
export function remoteActions(git: GitStatus, defaultBranch: string, baseRemote = 'origin'): Record<RemoteActionId, RemoteAction> {
  const branch = git.branch ?? 'HEAD'
  const push = `git push --set-upstream origin HEAD:${branch}`
  const unpushed = git.upstream ? null : 'origin has no copy of this branch yet.'
  const dirty = git.modified > 0 ? 'Commit or discard your changes first.' : null
  const actions: Record<RemoteActionId, RemoteAction> = {
    publish: { id: 'publish', label: 'Publish', running: 'Publishing…', icon: 'arrow-up', route: 'push', command: push, blocked: null },
    fetch: { id: 'fetch', label: 'Fetch', running: 'Fetching…', icon: 'refresh', route: 'fetch', command: 'git fetch origin', blocked: null },
    pull: {
      id: 'pull',
      label: 'Pull',
      running: 'Pulling…',
      icon: 'arrow-down',
      route: 'pull',
      command: `git fetch origin && git merge --ff-only origin/${branch}`,
      blocked: unpushed,
    },
    'pull-rebase': {
      id: 'pull-rebase',
      label: 'Pull with rebase',
      running: 'Pulling…',
      icon: 'arrow-down',
      route: 'pull',
      body: { rebase: true },
      command: `git fetch origin && git rebase origin/${branch}`,
      blocked: unpushed ?? dirty,
    },
    rebase: {
      id: 'rebase',
      label: `Rebase on ${defaultBranch}`,
      running: 'Rebasing…',
      icon: 'git-branch',
      route: 'rebase',
      command: `git fetch ${baseRemote} && git rebase ${baseRemote}/${defaultBranch}`,
      blocked: dirty,
    },
    merge: {
      id: 'merge',
      label: `Merge ${defaultBranch} into this branch`,
      running: 'Merging…',
      icon: 'git-merge',
      route: 'merge',
      command: `git fetch ${baseRemote} && git merge --no-edit ${baseRemote}/${defaultBranch}`,
      blocked: dirty,
    },
    push: {
      id: 'push',
      label: 'Push',
      running: 'Pushing…',
      icon: 'arrow-up',
      route: 'push',
      command: push,
      blocked: needsPush(git) ? null : 'origin has every commit on this branch.',
    },
    'force-push': {
      id: 'force-push',
      label: 'Force push',
      running: 'Pushing…',
      icon: 'arrow-up',
      route: 'push',
      body: { force: true },
      confirm: 'Force push?',
      command: `git push --force-with-lease --set-upstream origin HEAD:${branch}`,
      blocked: unpushed ?? (git.ahead || git.behind ? null : "origin's copy already matches this branch."),
    },
  }
  if (!git.operation) return actions
  const reason = operationInProgress(git.operation)
  for (const action of Object.values(actions)) action.blocked = reason
  return actions
}

/**
 * The branch bar's main action: Publish an unpushed branch, else Pull when behind (a push would be refused), else Push when ahead, else Fetch.
 * While an operation is in progress it's Fetch, and blocked like every other.
 */
export function primaryRemote(git: GitStatus): RemoteActionId {
  if (git.operation) return 'fetch'
  if (!git.upstream) return 'publish'
  if (git.behind > 0) return 'pull'
  if (git.ahead > 0) return 'push'
  return 'fetch'
}
