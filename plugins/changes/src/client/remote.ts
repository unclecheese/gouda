import { needsPush, operationInProgress, type GitStatus } from '@gouda/protocol/domain.ts'
import type { IconName } from '@gouda/ui/kit.tsx'

export type RemoteActionId = 'publish' | 'fetch' | 'fetch-all' | 'pull' | 'pull-rebase' | 'rebase' | 'merge' | 'push' | 'push-to' | 'force-push'

export type RemoteAction = {
  id: RemoteActionId
  label: string
  /** What its button reads while it runs. */
  running: string
  icon: IconName
  /** The Changes route it posts to. */
  route: 'fetch' | 'pull' | 'rebase' | 'merge' | 'push'
  /** What it posts, beside the `force` of a busy prompt's confirmation. */
  body?: { rebase?: true; force?: true; all?: true; remote?: string }
  /** What it reads once armed, for an action that asks twice. */
  confirm?: string
  /** The git it runs, for its tooltip. */
  command: string
  /** Why it can't run now, or null when it can. */
  blocked: string | null
}

const PUSHES: RemoteActionId[] = ['publish', 'push', 'push-to', 'force-push']

/** The chevron menu's actions, in order. Push to… opens a menu of the remotes. */
export const REMOTE_MENU: Array<RemoteActionId | 'separator'> = ['fetch', 'fetch-all', 'pull', 'pull-rebase', 'rebase', 'merge', 'push', 'push-to', 'separator', 'force-push']

/**
 * Each action against the branch's push remote. `baseRemote` is the remote whose copy of the default branch Rebase on
 * <default> and Merge <default> fetch and take in, which Fetch fetches too. `readOnly`, why nothing can push, blocks the pushes.
 */
export function remoteActions(git: GitStatus, defaultBranch: string, baseRemote = 'origin', readOnly: string | null = null): Record<RemoteActionId, RemoteAction> {
  const branch = git.branch ?? 'HEAD'
  const remote = git.remote ?? 'origin'
  const push = `git push --set-upstream ${remote} HEAD:${branch}`
  const unpushed = git.upstream ? null : `${remote} has no copy of this branch yet.`
  const dirty = git.modified > 0 ? 'Commit or discard your changes first.' : null
  const fetch = remote === baseRemote ? `git fetch ${remote}` : `git fetch --multiple ${remote} ${baseRemote}`
  const actions: Record<RemoteActionId, RemoteAction> = {
    publish: { id: 'publish', label: 'Publish', running: 'Publishing…', icon: 'arrow-up', route: 'push', command: push, blocked: null },
    fetch: { id: 'fetch', label: 'Fetch', running: 'Fetching…', icon: 'refresh', route: 'fetch', command: fetch, blocked: null },
    'fetch-all': {
      id: 'fetch-all',
      label: 'Fetch all remotes',
      running: 'Fetching…',
      icon: 'refresh',
      route: 'fetch',
      body: { all: true },
      command: 'git fetch --all --prune',
      blocked: null,
    },
    pull: {
      id: 'pull',
      label: 'Pull',
      running: 'Pulling…',
      icon: 'arrow-down',
      route: 'pull',
      command: `git fetch ${remote} && git merge --ff-only ${remote}/${branch}`,
      blocked: unpushed,
    },
    'pull-rebase': {
      id: 'pull-rebase',
      label: 'Pull with rebase',
      running: 'Pulling…',
      icon: 'arrow-down',
      route: 'pull',
      body: { rebase: true },
      command: `git fetch ${remote} && git rebase ${remote}/${branch}`,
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
      blocked: needsPush(git) ? null : `${remote} has every commit on this branch.`,
    },
    'push-to': {
      id: 'push-to',
      label: 'Push to…',
      running: 'Pushing…',
      icon: 'arrow-up',
      route: 'push',
      command: `git push --set-upstream <remote> HEAD:${branch} && git config branch.${branch}.pushRemote <remote>`,
      blocked: git.branch ? null : 'HEAD is detached, so there is no branch to push.',
    },
    'force-push': {
      id: 'force-push',
      label: 'Force push',
      running: 'Pushing…',
      icon: 'arrow-up',
      route: 'push',
      body: { force: true },
      confirm: 'Force push?',
      command: `git push --force-with-lease --set-upstream ${remote} HEAD:${branch}`,
      blocked: unpushed ?? (git.ahead || git.behind ? null : `${remote}'s copy already matches this branch.`),
    },
  }
  if (git.operation) {
    const reason = operationInProgress(git.operation)
    for (const action of Object.values(actions)) action.blocked = reason
  } else if (readOnly) {
    for (const id of PUSHES) actions[id].blocked = readOnly
  }
  return actions
}

/** Push to…'s choices: one push per remote, which then stays the branch's push remote. */
export function pushToActions(git: GitStatus, remotes: string[]): RemoteAction[] {
  const branch = git.branch ?? 'HEAD'
  const blocked = git.operation ? operationInProgress(git.operation) : null
  return remotes.map((remote) => ({
    id: 'push-to',
    label: remote,
    running: 'Pushing…',
    icon: 'arrow-up',
    route: 'push',
    body: { remote },
    command: `git push --set-upstream ${remote} HEAD:${branch} && git config branch.${branch}.pushRemote ${remote}`,
    blocked,
  }))
}

/**
 * The branch bar's main action: Publish an unpushed branch, else Pull when behind (a push would be refused), else Push when ahead, else Fetch.
 * While an operation is in progress it's Fetch, and blocked like every other. A read-only branch never pushes, so it's Fetch.
 */
export function primaryRemote(git: GitStatus, readOnly = false): RemoteActionId {
  if (git.operation || readOnly) return 'fetch'
  if (!git.upstream) return 'publish'
  if (git.behind > 0) return 'pull'
  if (git.ahead > 0) return 'push'
  return 'fetch'
}
