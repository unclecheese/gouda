import type { ConflictKind, ConflictSides } from '@gouda/core/conflicts.ts'
import type { PatchAction } from '@gouda/core/diff-lines.ts'
import type { GitOperation, GitStatus, Usage } from '@gouda/protocol/domain.ts'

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
  /** One of the push remote's branches has it, or null when there's no such remote to push to. */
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
  /** The remote the checked-out branch pushes to, which `pushed` is read against, or null when the repo has no such remote. */
  pushRemote: string | null
  commits: LogCommit[]
  /** There are older commits past this page. */
  more: boolean
}

/** A file a commit changed, against its first parent. Only a stash has `untracked` files: the ones it saved beside its changes. */
export type CommitFileChange = {
  path: string
  /** For a rename, where it came from. */
  from?: string
  status: Exclude<FileStatus, 'conflicted'>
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

/**
 * What the branch changes against the project's default branch, as its pull request would: the working tree, uncommitted
 * and untracked files included, against where the branch left the default branch. `base` is null when the repo has no
 * default branch to compare against.
 */
export type BranchChanges = { base: string | null; mergeBase: string | null; files: CommitFileChange[] }

/** A stash in the repo's one list, which every worktree of the repo shares. */
export type Stash = {
  sha: string
  /** Its place in the list, newest first, which moves whenever any worktree stashes or drops. */
  index: number
  /** The branch it was made on, or null when HEAD was detached. */
  branch: string | null
  message: string
  /** When it was made, in milliseconds. */
  at: number
}

/** What applying or popping a stash left: the worktree's status, and whether it conflicted, which keeps the stash. */
export type StashApplied = { status: GitStatus; conflicted: boolean }

/** The worktree a branch is checked out in: its path, and the id and name Gouda knows it by when it's one of Gouda's. */
export type BranchWorktree = { path: string; id?: string; name?: string }

/**
 * A branch the worktree can switch to: a local one, or a remote's that has no local branch of its name, such as
 * `remote: 'upstream'`. One checked out in another worktree names it.
 */
export type Branch = {
  name: string
  remote: string | null
  /** When its last commit was made, in milliseconds. */
  updatedAt: number
  worktree?: BranchWorktree
}

/**
 * The worktree's branch, or null when HEAD is detached, and the branches it can switch to: local ones newest first,
 * then each remote's in the order of `remotes`, which puts the base remote first.
 */
export type Branches = { current: string | null; remotes: string[]; branches: Branch[] }

/**
 * Switches the worktree to `branch`: a local one, a remote's when `remote` names it, or a new one from `create.base`
 * or from here. `stash` stashes the changes first, and `force` goes ahead while something works in the worktree.
 */
export type SwitchRequest = { branch: string; remote?: string; create?: { base?: string }; stash?: boolean; force?: boolean }

/** The worktree's status after a switch, and the stash made before it, if any. */
export type Switched = { status: GitStatus; stashed: string | null }

/** A conflicted file: what each side did to it, and how many marker blocks it has left, the first opening on `line`. */
export type ConflictFile = {
  path: string
  kind: ConflictKind
  binary: boolean
  /** A side of it is a symlink, which only resolves by keeping a side whole. */
  link?: true
  markers: number
  line: number | null
}

/**
 * The worktree's conflicted files and git's two sides, each named for what it is. A take of `ours` keeps git's
 * ours, which during a rebase is what's being rebased onto.
 */
export type Conflicts = {
  operation: GitOperation | null
  sides: ConflictSides
  files: ConflictFile[]
  /** With no operation, the stash still in the list whose changes conflicted, as applying or popping one leaves it, or null. */
  stash: string | null
}

/** Resolves a conflicted file whole with one side's copy, deleting it when that side has none. */
export type TakeRequest = { path: string; side: keyof ConflictSides; force?: boolean }

/** Writes a conflicted file back with its conflict markers, both sides as git first wrote them. */
export type RestartRequest = { path: string; force?: boolean }
