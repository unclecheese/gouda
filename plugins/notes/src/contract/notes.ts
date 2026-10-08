export const SCRATCHPAD_SLUG = 'scratchpad'

export type NoteAuthor = 'user' | 'agent' | 'claude' | 'workflow'
export type NoteKind = 'scratch' | 'plan' | 'finding' | 'handoff'
export type NoteScope = 'worktree' | 'project' | 'global'

export const NOTE_SCOPE_LABEL: Record<NoteScope, string> = { worktree: 'Worktree', project: 'Project', global: 'Everywhere' }

export type NoteLocation = { scope: 'worktree'; worktreeId: string } | { scope: 'project'; projectId: string } | { scope: 'global' }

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

/** The payload of `notes:changed`: which list to fetch again. */
export type NotesChanged = NoteLocation
