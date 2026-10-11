export type GitHubAccount =
  | { connected: false }
  | { connected: true; login: string; avatarUrl: string | null; scopes: string[] }

export type DeviceStart = { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }

export type DevicePoll =
  | { status: 'pending'; slowDown: boolean }
  | { status: 'denied' | 'expired' }
  | { status: 'connected'; account: GitHubAccount }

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
export type ThreadComment = { id: string; databaseId: number | null; author: string | null; body: string | null; createdAt: number | null }
export type Thread = { threadId: string; path: string | null; line: number | null; side: string | null; resolved: boolean; comments: ThreadComment[] }

export type PullDetail = {
  pull: (Pull & { body: string | null; headSha: string | null }) | null
  labels: Label[]
  reviews: Review[]
  requestedReviewers: string[]
  comments: Comment[]
  commits: PullCommit[]
  checks: Check[]
  threads: Thread[]
}

export type PullFile = { path: string; status: string | null; additions: number | null; deletions: number | null; sha: string | null; viewed: boolean; patch: string | null }
export type FilesCompleteness = { kind: 'complete' } | { kind: 'incomplete'; received: number; reportedTotal: number | null; limit: number }
export type PullFiles = { files: PullFile[]; completeness: FilesCompleteness }
export type PullConflicts = { available: boolean; files: string[] }

export type JobStep = { number: number; name: string; status: string | null; conclusion: string | null }
export type RunJob = { id: number; name: string; status: string | null; conclusion: string | null; steps: JobStep[] }

export type PullListState = 'open' | 'closed' | 'merged'
/** Mine is authored by the connected account; review asks it, or one of its teams, to review; mentioned names it. */
export type PullListFilter = 'all' | 'mine' | 'review' | 'mentioned'
/** A pull request as the PR list shows it. */
export type ListedPull = {
  number: number
  title: string
  url: string
  state: PullListState
  draft: boolean
  author: string | null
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
/** One page of the PR list, and whether another follows. */
export type PullListPage = { pulls: ListedPull[]; more: boolean }
/** `github:pulls`, when a repo's mirrored open pull requests change. `repo` is `owner/name`, lower case. */
export type PullsChanged = { repo: string }

/** Published after a pull's mirror is refreshed or written. `repo` is `owner/name`, lower case. */
export type PrSynced = { repo: string; number: number; headSha: string | null }

/** A pull request as a trigger reads it: where it goes from and to, and the commit it is at. */
export type PullRequestRef = { number: number; title: string; url: string; base: string | null; head: string | null; headSha: string | null }
/** `github:pr-linked`, when a worktree that had no pull request gets an open one. */
export type PrLinked = { worktreeId: string; pr: PullRequestRef }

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
/** Watching a worktree's pull request checks, which publishes `github:checks-settled`, and hearing each poll of them. */
export type ChecksWatch = { watchChecks(worktreeId: string): () => void; onChecksPoll(listener: () => void): () => void }
/**
 * `github:checks-settled`, when every check on a watched worktree's pull request's head commit has
 * finished: red when any failed, with those that did.
 */
export type ChecksSettled = { worktreeId: string; pr: PullRequestRef; headSha: string; state: 'green' | 'red'; failing: FailedCheck[] }
