import type { PatchAction } from '@gouda/core/diff-lines.ts'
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
  action: PatchAction
  digest: string
  lines: number[]
  /** Discards even while something's working in the worktree. */
  force?: boolean
}

/** A commit message Claude wrote, for the box to show and the user to edit, and what writing it spent. */
export type CommitMessage = { message: string; usage: Usage }

/** A commit in the branch's history. */
export type LogCommit = {
  sha: string
  /** Empty for a root commit, two or more for a merge. */
  parents: string[]
  subject: string
  author: string
  /** When it was authored, in milliseconds. */
  at: number
  /** Full names of the local branches, origin branches and tags pointing at it. */
  refs: string[]
  /** One of origin's branches has it, or null when there's no origin to push to. */
  pushed: boolean | null
  /** The default branch has it: origin's copy, or the local one without an origin. */
  onBase: boolean
}

/** A page of the branch's history, newest first, counted from `head` so later pages stay put while HEAD moves. */
export type CommitLog = {
  /** The commit the pages count from, or null before the first commit. */
  head: string | null
  /** The default branch `onBase` is measured against. */
  base: string
  commits: LogCommit[]
  /** There are older commits past this page. */
  more: boolean
}

/** A file a commit changed, against its first parent. */
export type CommitFileChange = {
  path: string
  /** For a rename, where it came from. */
  from?: string
  status: Exclude<FileStatus, 'untracked' | 'conflicted'>
  additions: number
  deletions: number
  /** The worktree has the file now, so Open in editor can reach it. */
  onDisk: boolean
}

/** A commit's message, author and the files it changed, a merge's against its first parent. */
export type CommitDetail = {
  sha: string
  parents: string[]
  author: string
  email: string
  /** When it was authored, in milliseconds. */
  at: number
  message: string
  files: CommitFileChange[]
}
