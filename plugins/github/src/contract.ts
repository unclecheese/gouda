import type { Worktree } from '@gouda/protocol/domain.ts'

export type GitHubAccount =
  /** `signedOutAt` is when GitHub turned down the token and Gouda signed out, as opposed to the user disconnecting. */
  | { connected: false; signedOutAt?: number }
  | { connected: true; login: string; avatarUrl: string | null; scopes: string[] }

export type DeviceStart = { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }

export type DevicePoll =
  | { status: 'pending'; slowDown: boolean }
  | { status: 'denied' | 'expired' }
  | { status: 'connected'; account: GitHubAccount }

/**
 * `GET /v1/projects/:id/parent-remote`: the remote holding the repo origin was forked from, while the project's pull
 * requests still go to origin, or null. It's the setup `gh repo fork` makes, which the client offers to switch to once.
 */
export type ParentRemote = { remote: string | null }

export type Pull = {
  number: number
  title: string
  state: string
  draft: boolean
  author: string | null
  headRef: string | null
  baseRef: string | null
  updatedAt: number | null
  mergeable: string | null
  mergeStateStatus: string | null
  /** GitHub's verdict from the reviews it requires, such as `APPROVED`, or null when none are required. */
  reviewDecision: string | null
  autoMergeEnabled: boolean
}
export type Review = { id: string; author: string | null; state: string | null; body: string | null; submittedAt: number | null }
export type Comment = { id: string; author: string | null; body: string | null; createdAt: number | null }
export type PullCommit = { sha: string; message: string; author: string | null; authorLogin: string | null; committedAt: number | null }
export type Check = { name: string; status: string | null; url: string | null; runId: number | null }
export type Label = { name: string; color: string | null }
/** An org team, as a reviewer request names it. */
export type Team = { slug: string; name: string }
/** `GET …/repos/:owner/:repo/mentions?q=`: someone GitHub says a comment in the repo can mention, found by login or name. */
export type Mentionable = { login: string; name: string | null }
/** The people and teams a pull request waits on for review. */
export type RequestedReviewers = { reviewers: string[]; teams: Team[] }
export type ThreadComment = { id: string; databaseId: number | null; author: string | null; body: string | null; createdAt: number | null }
export type Thread = { threadId: string; path: string | null; line: number | null; side: string | null; resolved: boolean; comments: ThreadComment[] }

export type PullDetail = {
  /** `body` is the description in Markdown, as written, and `bodyHtml` as GitHub renders it. */
  pull: (Pull & { body: string | null; bodyHtml: string | null; lastEditedAt: number | null; headSha: string | null }) | null
  labels: Label[]
  reviews: Review[]
  requestedReviewers: string[]
  requestedTeams: Team[]
  comments: Comment[]
  commits: PullCommit[]
  checks: Check[]
  threads: Thread[]
}

/** A pull request's title and description, the description in Markdown. */
export type PullText = { title: string; body: string | null }
/**
 * `PATCH …/pulls/:number`: the fields to write, and each one's value when the writer started. A field
 * GitHub has changed since comes back as 409 `pull_edited`, with `current` holding GitHub's value of each.
 */
export type PullEdit = { title?: string; body?: string; base: Partial<PullText> }

export type PullFile = { path: string; status: string | null; additions: number | null; deletions: number | null; sha: string | null; viewed: boolean; patch: string | null }
export type FilesCompleteness = { kind: 'complete' } | { kind: 'incomplete'; received: number; reportedTotal: number | null; limit: number }
export type PullFiles = { files: PullFile[]; completeness: FilesCompleteness }
export type PullConflicts = { available: boolean; files: string[] }

export const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const
export type MergeMethod = (typeof MERGE_METHODS)[number]

const MERGEABLE_STATES: ReadonlySet<string> = new Set(['CLEAN', 'UNSTABLE', 'HAS_HOOKS'])
/** Merge states GitHub will merge from. A pull read before GitHub reported one is let through, and GitHub decides. */
export const canMerge = (status: string | null): boolean => status == null || MERGEABLE_STATES.has(status)

export const REVIEW_EVENTS = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] as const
export type ReviewEvent = (typeof REVIEW_EVENTS)[number]

/** The side of a diff a line comment sits on: the old version's lines, or the new version's. */
export const SIDES = ['LEFT', 'RIGHT'] as const
export type Side = (typeof SIDES)[number]
/** What the repo lets a pull merge with, the method the viewer merges with by default, and what it does after. */
export type MergeSettings = { methods: MergeMethod[]; defaultMethod: MergeMethod; autoMergeAllowed: boolean; deleteBranchOnMerge: boolean; defaultBranch: string | null }
/** A pull's head branch, and whether Gouda offers to delete it: merged, from the repo itself, not its default branch, still there, and not deleted by GitHub on merge. */
export type PullBranch = { name: string; deletable: boolean }

/**
 * A line comment Gouda holds for the user's next review of a pull request, until it's submitted or
 * discarded. With `startLine` and `startSide` it spans the lines from there to `line`.
 */
export type PendingComment = {
  id: number
  path: string
  line: number
  side: Side
  startLine: number | null
  startSide: Side | null
  body: string
  createdAt: number
}

export type JobStep = { number: number; name: string; status: string | null; conclusion: string | null }
export type RunJob = { id: number; name: string; status: string | null; conclusion: string | null; steps: JobStep[] }

export type PullListState = 'open' | 'closed' | 'merged'
/** Mine is authored by the connected account; review asks it, or one of its teams, to review; mentioned names it. */
/** `others` is everyone's open pull requests but the user's, most recently updated first, from GitHub's search. */
export type PullListFilter = 'all' | 'mine' | 'others' | 'review' | 'mentioned'
/** A pull request as the PR list shows it. */
export type ListedPull = {
  number: number
  title: string
  url: string
  state: PullListState
  draft: boolean
  author: string | null
  /** Who it's assigned to, by login. */
  assignees: string[]
  headRef: string
  baseRef: string
  /** Whether its head branch lives in another repo. */
  fork: boolean
  updatedAt: number
  reviewDecision: string | null
  mergeStateStatus: string | null
  /** Its head commit's checks rollup, such as `SUCCESS`, `FAILURE` or `PENDING`, or null when it has none. */
  checks: string | null
  /** Users asked to review, by login. */
  reviewRequests: string[]
  /** Teams asked to review, by slug. */
  teamReviewRequests: string[]
  /** The open pull request whose head branch this one is based on. */
  stackedOn: number | null
  /** The project's worktree linked to it. */
  worktreeId: string | null
}
/**
 * A saved view of the PR list: its name, and the GitHub search terms that pick its pull requests out of the tab's, such
 * as `no:assignee draft:false review:none` or `label:"Product PR"`. Empty terms list them all.
 */
export type PullView = { id: string; name: string; query: string }
/** The longest search GitHub takes. */
export const VIEW_QUERY_MAX = 256
/** Views whose terms a filter answers, which reads them from Gouda's mirror where it can rather than GitHub's search. */
const VIEW_FILTERS: Record<string, Exclude<PullListFilter, 'all'>> = { 'author:@me': 'mine', 'review-requested:@me': 'review', 'mentions:@me': 'mentioned' }
/** The filter that answers a view's terms, or null when only GitHub's search does. */
export const viewFilter = (query: string): Exclude<PullListFilter, 'all'> | null => (Object.hasOwn(VIEW_FILTERS, query) ? VIEW_FILTERS[query]! : null)
/** One page of the PR list, and whether another follows. */
/** Set on an open list served from Gouda's copy while GitHub can't be asked for a fresh one: when the copy was read, and why it can't be now. */
export type PullListStale = { fetchedAt: number; error: string; code: string | null }
export type PullListPage = { pulls: ListedPull[]; more: boolean; stale: PullListStale | null }
/** `github:pulls`, when a repo's mirrored open pull requests change. `repo` is `owner/name`, lower case. */
export type PullsChanged = { repo: string }

/** Published after a pull's mirror is refreshed or written. `repo` is `owner/name`, lower case. */
export type PrSynced = { repo: string; number: number; headSha: string | null }

/** A pull request as a trigger reads it. `author` is null for a deleted account, and `labels` holds the labels' names. */
export type PullRequestRef = {
  number: number
  title: string
  url: string
  base: string | null
  head: string | null
  headSha: string | null
  author: string | null
  draft: boolean
  labels: string[]
}
/**
 * How a worktree came to have its pull request: `opened` from Gouda, `found` open on the worktree's branch,
 * `follow` already open on a branch the worktree switched to, or `checkout` of the pull request into a worktree.
 */
export type PrLinkVia = 'opened' | 'found' | 'follow' | 'checkout'
/** `github:pr-linked`, when a worktree that had no pull request gets an open one. */
export type PrLinked = { worktreeId: string; pr: PullRequestRef; via: PrLinkVia }
/** `github:pr-closed`, when a worktree's open pull request is seen merged, or closed without merging. */
export type PrClosed = { worktreeId: string; pr: PullRequestRef; merged: boolean }
/**
 * `github:review-requested`, when an open pull request in `repo`, `owner/name` in lower case, newly asks the signed-in
 * user's review. `fork` says its head is outside the repo.
 */
export type ReviewRequested = { repo: string; pr: PullRequestRef; fork: boolean }
/**
 * `github:review-opened`, when a person checks someone else's pull request out to review it, from its page on GitHub
 * or in Gouda, once its worktree is ready. A workflow's checkouts never announce it.
 */
export type ReviewOpened = { worktreeId: string; pr: PullRequestRef }
/** A pull request's worktree in a project: the live one that has it, or one checked out for it, and whether it's new. */
export type PullWorktrees = { pullWorktree(projectId: string, number: number): Promise<{ worktree: Worktree; created: boolean }> }
/**
 * `POST /v1/github/pulls/open`: the worktree with `repo`'s pull request `number`, in any project of the repo, or else
 * one checked out for it in the project `projectId` names when it's one of them, or the first. A pull request from a
 * fork is only checked out with `fork`, and is refused as 409 `pull_from_fork` without it.
 */
export type OpenPullInput = { repo: string; number: number; projectId?: string | null; fork?: boolean }
/** Whether the worktree is new, and whether it's a review, someone else's pull request, which Reviews lists. */
export type OpenedPull = { worktree: Worktree; created: boolean; review: boolean }

/** A branch in a stack, with its pull request's number once it has one, and whether that merged. */
export type StackMember = { branch: string; pr: number | null; merged: boolean }
/** A stack `gh stack` keeps: branches that each build on the one below, from its trunk up, bottom first. */
export type PrStack = { id: string; trunk: string; members: StackMember[] }
/** `GET /v1/github/stacks` and `github:stacks`: each project's stacks, by project id. A project without any is left out. */
export type ProjectStacks = Record<string, PrStack[]>
/** `POST /v1/worktrees/:id/stack/commit`: commits what's staged, or everything when `all`, to `member`, a branch lower on the worktree's stack. */
export type StackCommitRequest = { member: string; message: string; all: boolean }
/**
 * `GET /v1/worktrees/:id/stack/candidate`: the chain of open pull requests the worktree's builds on, each one's base the
 * branch of the one below, bottom first and ending with its own, for a worktree on no stack that's the top of one.
 * `trunk` is the branch the bottom one merges into. `POST /v1/worktrees/:id/stack/adopt` makes it a `gh stack` stack.
 */
export type StackCandidate = { trunk: string; members: Array<{ branch: string; pr: number; title: string }> }
/** What a stack action did, and what it couldn't put back as it found it, such as a stash that conflicted coming back. */
export type StackDone = { message: string; warning: string | null }
/** `github:stack-synced`: a stack member's pull request merged, so Gouda synced the stack from the worktree highest up it. */
export type StackSynced = { projectId: string; worktreeId: string; pr: number; ok: boolean; message: string }

/**
 * `GET` and `PUT /v1/projects/:id/stack-measure`: how Measure across the stack measures a project's stacks. `command`
 * runs once per sample in the stack's top worktree, with a branch's values as `{branch}`, `{pr_number}` and so on, and
 * with `badgeId`, that badge's link for the branch as `{url}`. The last number it prints is the sample, in `unit`.
 */
export type StackMeasureSettings = { command: string; unit: string; samples: number; badgeId: string | null }

/** A branch's part of a measure run: where it was measured, its samples in the order taken, and why it stopped, if it did. */
export type MeasuredBranch = { branch: string; pr: number | null; url: string | null; samples: number[]; median: number | null; error: string | null }

/**
 * A run of Measure across the stack, bottom branch first. Each branch is measured once to warm up, then `samples`
 * times, a sample of every branch in turn. `GET /v1/worktrees/:id/stack/measures` lists the stack's, newest first, and
 * `github:stack-measure` sends one as each sample comes in.
 */
export type StackMeasureRun = {
  id: string
  projectId: string
  stackId: string
  worktreeId: string
  startedAt: number
  finishedAt: number | null
  state: 'running' | 'done' | 'stopped'
  command: string
  unit: string
  samples: number
  /** The badge whose link was `{url}`, by its label. */
  against: string | null
  branches: MeasuredBranch[]
}

/** A commit on a worktree's branch that its pull request's base doesn't have. */
export type CandidateCommit = { sha: string; subject: string; body: string }
/** What a worktree's branch would open as a pull request into `base`: its commits not on the base, oldest first, and whether it needs pushing first. */
export type PullCandidate = { head: string | null; base: string; needsPush: boolean; commits: CandidateCommit[] }
/** A pull request to open from the worktree's branch. `base` defaults to the project's default branch. */
export type CreatePullInput = { title: string; body?: string; base?: string; draft?: boolean }

/** A check that finished without passing, as a trigger reads it. */
export type FailedCheck = { name: string; status: string | null; url: string | null }
/** Every check's name on a pull request's head commit, by how it stands. */
export type CheckNames = { passed: string[]; failed: string[]; pending: string[] }
/** Watching a worktree's pull request, which publishes `github:checks-settled` and `github:pr-conflicted`, and hearing each poll of it. */
export type PullWatch = { watchPull(worktreeId: string): () => void; onPullPoll(listener: () => void): () => void }
/**
 * `github:checks-settled`, when every check on a watched worktree's pull request's head commit has
 * finished: red when any failed, with those that did.
 */
export type ChecksSettled = { worktreeId: string; pr: PullRequestRef; headSha: string; state: 'green' | 'red'; failing: FailedCheck[] }
/** `github:pr-conflicted`, when GitHub says a watched worktree's pull request conflicts with its base: once for each head commit. */
export type PrConflicted = { worktreeId: string; pr: PullRequestRef; headSha: string }
