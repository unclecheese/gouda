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
  /** origin's copy of the branch has it. Without one, the commits origin's default branch has count as pushed. */
  pushed: boolean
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
