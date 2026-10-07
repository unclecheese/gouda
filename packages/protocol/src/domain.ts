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
  githubRepo: string | null
  defaultBranch: string
  postCreateCommand: string | null
  order: number
  createdAt: number
}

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
  order: number
  createdAt: number
}

export type SessionState = 'running' | 'needs_input' | 'idle' | 'error'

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
}

export type GitStatus = {
  branch: string | null
  dirty: boolean
  modified: number
  untracked: number
  ahead: number
  behind: number
  upstream: string | null
}

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'

export type PullRequest = {
  number: number
  title: string
  url: string
  state: PullRequestState
  headBranch: string
  updatedAt: number
}

export type SidebarGroup = 'in_progress' | 'awaiting_feedback' | 'merged' | 'archived'

export type Settings = {
  claudePath: string | null
  createWorktreeCommand: string | null
  removeWorktreeCommand: string | null
  /** Chime when a session starts waiting on you. Null means the default, on. */
  needsInputSound: boolean | null
  /** Destructive Docker actions arm before they act. Null means the default, on. */
  dockerConfirmDestructive: boolean | null
  /** The Docker section lists stopped containers. Null means the default, on. */
  dockerShowStopped: boolean | null
}
