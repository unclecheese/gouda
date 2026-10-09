/** A Claude Code session started outside Gouda, which can be resumed into a worktree. */
export type ExternalSession = {
  id: string
  title: string
  updatedAt: number
  gitBranch?: string
  /** What the session cost while Gouda ran it, absent when Gouda never has. */
  costUsd?: number
}
