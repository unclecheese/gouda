import type { Usage } from '@gouda/protocol/domain.ts'

export type FileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'

export type ChangedFile = {
  path: string
  /** For a rename, where it came from. */
  from?: string
  /** What the index holds against HEAD, if anything. */
  staged: FileStatus | null
  /** What the working tree holds against the index, if anything. */
  unstaged: FileStatus | null
  additions: number
  deletions: number
}

export type Changes = { files: ChangedFile[] }

/**
 * A file's diff, read with fixed flags so it's the same text the server patches from. `digest` is its SHA-256, which
 * a lines request sends back. `lineControls` is false when only the whole file can be staged: a deleted, binary,
 * conflicted, staged-rename or non-UTF-8 diff.
 */
export type FileDiff = { diff: string; digest: string; lineControls: boolean }

/** Stages, unstages or discards rows of the diff whose digest is `digest`, indexed as `diffLines` numbers them. */
export type LinesRequest = {
  path: string
  /** A staged rename's old path. */
  from?: string
  side: 'staged' | 'unstaged'
  action: 'stage' | 'unstage' | 'discard'
  digest: string
  lines: number[]
  /** Discards even while something's working in the worktree. */
  force?: boolean
}

/** A commit message Claude wrote, for the box to show and the user to edit, and what writing it spent. */
export type CommitMessage = { message: string; usage: Usage }
