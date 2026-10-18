export const SCRATCHPAD_SLUG = 'scratchpad'

export type NoteAuthor = 'user' | 'agent' | 'claude' | 'workflow'
export type NoteKind = 'scratch' | 'plan' | 'finding' | 'handoff'

export type NoteSummary = {
  slug: string
  title: string
  author: NoteAuthor
  kind: NoteKind
  included: boolean
  updatedAt: number
}

export type Note = {
  slug: string
  title: string
  author: NoteAuthor
  kind: NoteKind
  originSessionId: string | null
  originWorktreeId: string | null
  included: boolean
  createdAt: number
  body: string
}

/** The payload of `notes:changed`: the worktree whose notes to fetch again. */
export type NotesChanged = { worktreeId: string }
