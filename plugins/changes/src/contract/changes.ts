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

/** A commit message Claude wrote, for the box to show and the user to edit. */
export type CommitMessage = { message: string }
