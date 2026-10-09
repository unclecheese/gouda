import { needsPush, type GitStatus } from '@gouda/protocol/domain.ts'
import type { IconName } from '@gouda/ui/kit.tsx'

export type RemoteActionId = 'publish' | 'fetch' | 'pull' | 'push'

export type RemoteAction = {
  id: RemoteActionId
  label: string
  /** What its button reads while it runs. */
  running: string
  icon: IconName
  /** The Changes route it posts to. */
  route: 'fetch' | 'pull' | 'push'
  /** The git it runs, for its tooltip. */
  command: string
  /** Why it can't run now, or null when it can. */
  blocked: string | null
}

/** The chevron menu's actions, in order. */
export const REMOTE_MENU: RemoteActionId[] = ['fetch', 'pull', 'push']

export function remoteActions(git: GitStatus): Record<RemoteActionId, RemoteAction> {
  const branch = git.branch ?? 'HEAD'
  const push = `git push --set-upstream origin HEAD:${branch}`
  return {
    publish: { id: 'publish', label: 'Publish', running: 'Publishing…', icon: 'arrow-up', route: 'push', command: push, blocked: null },
    fetch: { id: 'fetch', label: 'Fetch', running: 'Fetching…', icon: 'refresh', route: 'fetch', command: 'git fetch origin', blocked: null },
    pull: {
      id: 'pull',
      label: 'Pull',
      running: 'Pulling…',
      icon: 'arrow-down',
      route: 'pull',
      command: `git fetch origin && git merge --ff-only origin/${branch}`,
      blocked: git.upstream ? null : 'origin has no copy of this branch yet.',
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
  }
}

/** The branch bar's main action: Publish an unpushed branch, else Pull when behind (a push would be refused), else Push when ahead, else Fetch. */
export function primaryRemote(git: GitStatus): RemoteActionId {
  if (!git.upstream) return 'publish'
  if (git.behind > 0) return 'pull'
  if (git.ahead > 0) return 'push'
  return 'fetch'
}
