export type Project = {
  id: string
  name: string
  slug: string
  repoPath: string
  colour: string
  /** Up to three characters shown on a colour tile. Null means initials from the name. */
  label: string | null
  /** Repo-relative path of the tile's icon. Null means a colour tile. */
  iconPath: string | null
  /** Whether the icon sits on the project colour, for transparent icons that disappear on the dark rail. */
  iconBackground: boolean
  /** The GitHub repo of the base remote, re-read whenever the base remote or the remotes change. */
  githubRepo: string | null
  /** The remote pull requests are opened and listed on, and the default branch comes from. */
  baseRemote: string
  defaultBranch: string
  postCreateCommand: string | null
  /** The globs, or `/regular expressions/`, that pick out the project's test files. Null means the defaults. */
  testPatterns: string[] | null
  order: number
  createdAt: number
}

/** A remote of a project's repo, read live from git config, its URL's credentials masked. */
export type ProjectRemote = { name: string; url: string; githubRepo: string | null }

/** `GET /v1/projects/:id/remotes`: the project's remotes, and which is its base remote. */
export type ProjectRemotes = { base: string; remotes: ProjectRemote[] }

/** `git:remotes`, when a project's remotes change. Every worktree in it shares them. */
export type RemotesChanged = { projectId: string }

export type ProvisioningState = { status: 'running' | 'failed'; log: string; error?: string }

export type Worktree = {
  id: string
  projectId: string
  name: string
  branch: string
  path: string
  isPrimary: boolean
  archivedAt: number | null
  prNumber: number | null
  provisioning: ProvisioningState | null
  /** Absent for a worktree a person made from nothing in particular. */
  origin?: WorktreeOrigin
  order: number
  createdAt: number
}

/**
 * What made a worktree, or what it was made for: a workflow step that runs in a worktree of its own, `key`
 * naming the For-each item, a workflow's schedule, for the slot it ran, on the `branch` it cut from `base`,
 * checking out pull request `number`, read-only onto `pr/<number>` when it comes from a `fork`, or starting on a
 * source's issue or error `identifier`.
 */
export type WorktreeOrigin =
  | { kind: 'workflow'; runId: string; stepId: string; key?: string }
  | { kind: 'schedule'; workflowId: string; triggerId: string; slot: string; base: string; branch: string }
  | { kind: 'pull'; number: number; fork?: true }
  | { kind: 'issue'; provider: string; identifier: string }

/**
 * A new project's folder's name. The project folder is always there, first in My Work, and isn't one of the project's
 * worktrees as such.
 */
export const MAIN = 'Main'

/** Whether a worktree's branch follows what is checked out in it. One a workflow or a schedule made keeps the branch it was made on. */
export const followsCheckout = (worktree: Pick<Worktree, 'origin'>): boolean => worktree.origin?.kind !== 'workflow' && worktree.origin?.kind !== 'schedule'

/** The fork's pull request a worktree checked out, while it's still on that pull request's read-only branch, or null. */
export function forkPullOn(worktree: Pick<Worktree, 'origin' | 'branch'>): number | null {
  const origin = worktree.origin
  return origin?.kind === 'pull' && origin.fork && worktree.branch === `pr/${origin.number}` ? origin.number : null
}

/** Why nothing can push from a worktree, which is a fork's pull request checked out read-only, or null when it can. */
export function readOnlyReason(worktree: Pick<Worktree, 'origin' | 'branch'>): string | null {
  const fork = forkPullOn(worktree)
  return fork == null ? null : `#${fork} comes from a fork, so this worktree is read-only: Gouda can’t push to the fork’s branch.`
}

/** Whether the worktree is its project's folder now. A project folder archived before Gouda kept one per project is still listed. */
export const isProjectFolder = (worktree: Pick<Worktree, 'isPrimary' | 'archivedAt'>): boolean => worktree.isPrimary && worktree.archivedAt == null

/** Whether a worktree can be worked in: neither archived nor still being created. */
export const isLive = (worktree: Pick<Worktree, 'archivedAt' | 'provisioning'>): boolean => worktree.archivedAt == null && !worktree.provisioning

export const WORKTREE_OWNED = 'A workflow or a schedule made this worktree, so it stays on its branch.'

/** `POST /v1/worktrees/:id/archive`: the archived worktree, and why its folder is still on disk when git couldn't remove it. */
export type ArchivedWorktree = Worktree & { folderKept?: string }

/** `POST /v1/worktrees/sweep`: a merged worktree Gouda didn't hold, whose folder the sweep removed. */
export type SweptWorktree = { projectId: string; path: string; branch: string }

/** `worktrees:followed`, when a worktree's branch follows a checkout from the branch it was on. */
export type WorktreeFollowed = { projectId: string; worktreeId: string; branch: string; from: string }

/** `worktrees:created`, once a new worktree is ready to work in. `base` is the branch its new branch was cut from. */
export type WorktreeCreated = { projectId: string; worktreeId: string; origin: WorktreeOrigin | null; base: string | null }

export type SessionState = 'running' | 'needs_input' | 'idle' | 'error'

/** What started a session other than a person: a workflow step's turns run in a session of their own. */
/** What started a session other than a person: a workflow step, or a pull request's review guide. */
export type SessionOrigin = { kind: 'workflow'; runId: string; stepId: string } | { kind: 'guide' }

/** What Claude turns spent. Input counts tokens Claude read afresh or wrote to its cache; cache reads, re-sent each turn and cheap, count apart. */
export type Usage = { inputTokens: number; cacheReadTokens: number; outputTokens: number; costUsd: number; turns: number }

/** A cost to the millionth of a dollar, so that adding up what turns spent doesn't drift into float noise. */
export const roundCost = (usd: number): number => Math.round(usd * 1e6) / 1e6

/** A Claude subscription usage window, such as five_hour or seven_day: the percent of it used, 0–100, and when it resets. */
export type PlanWindow = { window: string; utilization: number | null; resetsAt: number | null }

/** One of the values Claude offers for a session setting, such as a permission mode, a model or an effort level. */
export type SessionChoice = { id: string; name: string; description?: string }

/** A permission mode Claude offers a session, such as Default or Plan. */
export type PermissionMode = SessionChoice

/** The permission modes Claude's adapter knows, as Gouda names them. A session offers the ones its model allows. */
export const PERMISSION_MODES: PermissionMode[] = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept edits' },
  { id: 'plan', name: 'Plan' },
  { id: 'dontAsk', name: 'Don’t ask' },
  { id: 'bypassPermissions', name: 'Bypass permissions' },
  { id: 'auto', name: 'Auto' },
]

/** The mode in which Claude runs every tool without asking. */
export const BYPASS_PERMISSIONS = 'bypassPermissions'

/** What bypassing permissions lets Claude do, wherever it can be picked. */
export const BYPASS_WARNING = 'Claude runs commands and edits files without asking'

/** Why a workflow step's session can't change its permission mode, model or effort. */
export const STEP_SETTINGS_FIXED = 'A workflow step’s session keeps the model, effort and permission mode its step runs in.'

/** What Gouda calls a mode, or what Claude does for one Gouda doesn't know. */
export const permissionModeName = (mode: PermissionMode): string => PERMISSION_MODES.find((m) => m.id === mode.id)?.name ?? mode.name

/** A mode as a picker lists it, with Bypass marked dangerous. */
export const permissionModeLabel = (mode: PermissionMode): string => `${permissionModeName(mode)}${mode.id === BYPASS_PERMISSIONS ? ' (dangerous)' : ''}`

export type Session = {
  id: string
  worktreeId: string
  title: string
  harness: 'claude'
  acpSessionId: string | null
  state: SessionState
  order: number
  createdAt: number
  closedAt: number | null
  /** Absent for a session a person started. */
  origin?: SessionOrigin
  /** Absent until a turn has run. */
  usage?: Usage
  /** A turn of a session a person started has ended since they last looked at it. */
  unread?: boolean
  /** How many tokens Claude's context holds, of how many it can, as Claude last reported. */
  contextWindow?: { used: number; size: number }
  /** The permission mode Claude runs the session in, as last chosen or reported. */
  mode?: string
  /** The permission modes Claude offers the session, once it has reported them. */
  modes?: PermissionMode[]
  /** The model Claude runs the session on, as last chosen or reported. */
  model?: string
  /** The models Claude offers the session, once it has reported them. */
  models?: SessionChoice[]
  /** How much effort Claude puts into a turn, as last chosen or reported. Absent while the model has no effort levels. */
  effort?: string
  /** The effort levels the session's model offers. Absent while it has none. */
  efforts?: SessionChoice[]
  /** Where claude.ai has the session while Remote Control shares it. Absent while it isn't shared. */
  remote?: RemoteControl
}

/**
 * A session Remote Control shares to claude.ai and the Claude app: its address there, and the state Claude last
 * reported its connection in, such as `ready` while it waits for claude.ai and `connected` once it's there.
 */
export type RemoteControl = { url: string; state: string }

/** A session a person started, rather than one a workflow step did. */
export const startedByPerson = (session: Session): boolean => !session.origin

/** A git operation that stopped partway and waits to be continued or aborted. */
export type GitOperation = 'rebase' | 'merge' | 'cherry-pick' | 'revert'

/** How each operation reads: as a title, "Rebase in progress", and as a tag, "rebasing". */
export const GIT_OPERATION_LABELS: Record<GitOperation, { title: string; tag: string }> = {
  rebase: { title: 'Rebase in progress', tag: 'rebasing' },
  merge: { title: 'Merge in progress', tag: 'merging' },
  'cherry-pick': { title: 'Cherry-pick in progress', tag: 'cherry-picking' },
  revert: { title: 'Revert in progress', tag: 'reverting' },
}

/** Why nothing else can change the branch while `operation` is stopped partway. */
export const operationInProgress = (operation: GitOperation): string => `A ${operation} is in progress. Continue or abort it first.`

/** Why a worktree can't switch branches, or null when it can. `operation` is the operation in progress there. */
export function switchBlocked(worktree: Pick<Worktree, 'origin'>, operation: GitOperation | null | undefined): string | null {
  if (!followsCheckout(worktree)) return WORKTREE_OWNED
  return operation ? operationInProgress(operation) : null
}

export type GitStatus = {
  /** The branch checked out, or the one being rebased while a rebase is in progress. */
  branch: string | null
  /** The commit HEAD points at, or null before the first commit. */
  head: string | null
  dirty: boolean
  modified: number
  untracked: number
  ahead: number
  behind: number
  /** The push remote's copy of the branch, which `ahead` and `behind` count against. Null until the branch is pushed. */
  upstream: string | null
  /** Where the branch pushes to: `branch.<b>.pushRemote`, then `remote.pushDefault`, then origin. Null when HEAD is detached. */
  remote: string | null
  operation: GitOperation | null
  /** Files with unresolved conflicts, counted in `modified` too. */
  conflicted: number
}

/** Whether the push remote is missing any of the branch: it was never pushed, or has commits since. */
export const needsPush = (status: GitStatus): boolean => status.upstream == null || status.ahead > 0

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'

/**
 * Where the user's review of someone else's pull request stands: waiting on them, back with its author after their
 * feedback, or approved. A request to review it again puts it back to waiting on them.
 */
export type ReviewStatus = 'reviewing' | 'in_revision' | 'approved'

export type PullRequest = {
  number: number
  title: string
  url: string
  state: PullRequestState
  headBranch: string
  updatedAt: number
  /** Its author's login, or null for a deleted account. */
  author: string | null
  /** Whether the connected GitHub account opened it. */
  mine: boolean
  /** Where the user's review of it stands, for someone else's. Null for one of theirs. */
  review: ReviewStatus | null
}

export type SidebarGroup = 'in_progress' | 'awaiting_feedback' | 'merged' | 'archived'

/** Reviews' groups: someone else's pull requests by where the user's review stands, then merged, then closed unmerged. */
export type ReviewGroup = ReviewStatus | 'merged' | 'closed'

export type Settings = {
  claudePath: string | null
  createWorktreeCommand: string | null
  removeWorktreeCommand: string | null
  /** Remove merged worktrees Gouda doesn't hold from each project's worktrees folder. Null means the default, on. */
  sweepMergedWorktrees: boolean | null
  /** Chime when a session starts waiting on you. Null means the default, on. */
  needsInputSound: boolean | null
  /** Destructive Docker actions arm before they act. Null means the default, on. */
  dockerConfirmDestructive: boolean | null
  /** The Docker section lists stopped containers. Null means the default, on. */
  dockerShowStopped: boolean | null
  /** Keep the Mac from idle-sleeping while a workflow run or Claude turn is working. Null means the default, on. */
  keepAwake: boolean | null
  /** A Chromium browser for Claude's browser, tried when neither Chrome nor Chromium is installed. */
  browserPath: string | null
  /** The permission mode a new session starts in. Null means the default, Default. */
  claudePermissionMode: string | null
  /** A macOS notification when a session you aren't looking at starts waiting on you. Null means the default, on. */
  notifyNeedsInput: boolean | null
  /** A macOS notification when a session you aren't looking at finishes a turn. Null means the default, on. */
  notifyFinished: boolean | null
  /** A macOS notification when a session you aren't looking at fails. Null means the default, on. */
  notifyError: boolean | null
  /** The number of worktrees waiting on you on Gouda's Dock icon. Null means the default, on. */
  dockBadge: boolean | null
  /** What Claude is told in every session of every project, after the worktree's and its project's notes. */
  globalContext: string | null
}
