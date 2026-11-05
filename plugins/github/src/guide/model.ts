// A pull request's review guide: what the service stores and the Guide tab draws.

/** One reviewable piece of the change: a hunk, or a whole file change with no text to show. */
export type DiffItem = {
  /** The path and the item's 1-based position in that file, such as `README.md#2`. */
  id: string
  path: string
  /** The path before a rename or copy. */
  oldPath: string | null
  /** One `@@` hunk with its lines. Empty for a binary file, a pure rename, a mode change or an empty file. */
  patch: string
  /** What a change with no hunk text is, such as "Binary file added". Empty for a hunk. */
  note: string
}

export type NoteTone = 'explain' | 'attention' | 'risk'

/** A short note Claude pinned to one line of a hunk. */
export type GuideNote = {
  /** The ID of a hunk in the note's step. */
  hunk: string
  /** `new` for an added or unchanged line, `old` for a deleted one. */
  side: 'old' | 'new'
  /** The line's number on `side`. */
  line: number
  /** The line's text without its marker. The note check holds the note to it. */
  text: string
  tone: NoteTone
  title: string
  /** Markdown. */
  body: string
}

export const TONE_LABELS: Record<NoteTone, string> = { explain: 'Explains', attention: 'Look closely', risk: 'Risk' }

export type GuideStep = {
  title: string
  /** Markdown. */
  why: string
  kind: 'core' | 'supporting'
  items: DiffItem[]
  /** Notes on lines of `items`, in reading order. */
  notes: GuideNote[]
}

/** A guide after the coverage and note checks: every item of the diff appears once, and every note sits on the line it quotes. */
export type Guide = {
  summary: string
  steps: GuideStep[]
  /** Items Claude left out, in file order, drawn last as "Not covered by the guide". */
  uncovered: DiffItem[]
  /** Items Claude put in more than one step. Each stays in the first. */
  repeated: number
  /** IDs in the answer that name no item of the diff. */
  unknown: number
  /** Notes the checks dropped: off their step's hunks, quoting no line, or past a cap. */
  misplacedNotes: number
}

/** How far the reader got through a guide. A new guide starts with none. */
export type GuideProgress = {
  /** `overview` and `step-<n>` for each page marked reviewed. */
  pages: string[]
  /** The keys of the notes marked checked, as `guidePath` gives them. */
  notes: string[]
}

export const NO_PROGRESS: GuideProgress = { pages: [], notes: [] }

/** One page or one note marked done or not done. */
export type ProgressMark = ({ page: string } | { note: string }) & { done: boolean }

export type GuideStatus = 'generating' | 'ready' | 'failed'

export type StoredGuide = {
  status: GuideStatus
  pullNumber: number
  /** The pull request's base branch, such as `main`. */
  baseRef: string
  baseSha: string
  headSha: string
  /** The session Claude wrote the guide in. */
  sessionId: string | null
  error: string | null
  guide: Guide | null
  progress: GuideProgress
  /** What the turn cost, once it ended. */
  costUsd: number | null
  /** When generating started. A regenerated guide has a new one. */
  createdAt: number
  updatedAt: number
}

/** `GET /v1/worktrees/:id/guide`, and the answer to each change. */
export type GuideView = {
  /** The worktree's pull request, or null when it has none. */
  pull: { number: number; headSha: string | null } | null
  guide: StoredGuide | null
  /** A new commit has landed in the worktree since the guide was written. */
  stale: boolean
  /** The guide is ready and was written for the pull request's head commit, so its lines are the diff's. */
  matchesPull: boolean
}

export const GUIDE_CHANGED = 'github:guide-changed'
export type GuideChanged = { worktreeId: string }

/** The longest focus a person may give when they generate a guide. */
export const GUIDE_FOCUS_MAX_CHARS = 2_000

/** One line of a hunk with its numbers. A deleted row has no new number, an added row no old one. */
export type HunkRow = { oldLine: number | null; newLine: number | null; text: string }

const HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/

/** Where a hunk starts: its first new-side line, or its first old-side line when it has no new side. Null for an item with no hunk text. */
export function hunkStart(patch: string): { line: number; side: 'old' | 'new' } | null {
  const match = HEADER.exec(patch)
  if (!match) return null
  return match[3] === '0' || match[2] === '0' ? { line: Number(match[1]), side: 'old' } : { line: Number(match[2]), side: 'new' }
}

/** The hunk's lines without their markers. Empty for an item with no hunk text. */
export function hunkRows(patch: string): HunkRow[] {
  const match = HEADER.exec(patch)
  if (!match) return []
  let oldLine = Number(match[1])
  let newLine = Number(match[2])
  const rows: HunkRow[] = []
  for (const line of patch.split('\n').slice(1)) {
    const text = line.slice(1)
    if (line.startsWith('+')) rows.push({ oldLine: null, newLine: newLine++, text })
    else if (line.startsWith('-')) rows.push({ oldLine: oldLine++, newLine: null, text })
    else if (line.startsWith(' ')) rows.push({ oldLine: oldLine++, newLine: newLine++, text })
  }
  return rows
}

// A rough reading rate, so the guide says "~".
const LINES_PER_MINUTE = 40

/** A note with the key progress stores it under: its hunk, side and line. A second note on the same row gets `:2`. */
export type PathNote = GuideNote & { key: string; path: string }

export type PathStep = {
  /** 1-based, as the reader sees it. */
  number: number
  title: string
  why: string
  /** Null for the hunks the guide left out, which aren't a step Claude chose. */
  kind: 'core' | 'supporting' | null
  items: DiffItem[]
  notes: PathNote[]
  added: number
  removed: number
  minutes: number
}

export const OVERVIEW = 'overview'
export const stepPage = (number: number) => `step-${number}`

/** Every step in reading order, then the hunks the guide left out as a step of their own, so each hunk is on one page. */
export function guidePath(guide: Guide): PathStep[] {
  const steps = [
    ...guide.steps,
    ...(guide.uncovered.length ? [{ title: 'Not covered by the guide', why: '', kind: null, items: guide.uncovered, notes: [] }] : []),
  ]
  const seen = new Map<string, number>()
  return steps.map((step, index) => {
    const rows = step.items.flatMap((item) => hunkRows(item.patch))
    const added = rows.filter((row) => row.oldLine === null).length
    const removed = rows.filter((row) => row.newLine === null).length
    const notes = step.notes.map((note) => {
      const row = `${note.hunk}:${note.side}:${note.line}`
      const count = (seen.get(row) ?? 0) + 1
      seen.set(row, count)
      const path = step.items.find((item) => item.id === note.hunk)?.path ?? note.hunk.replace(/#\d+$/, '')
      return { ...note, key: count === 1 ? row : `${row}:${count}`, path }
    })
    return { number: index + 1, title: step.title, why: step.why, kind: step.kind, items: step.items, notes, added, removed, minutes: Math.max(1, Math.ceil((added + removed) / LINES_PER_MINUTE)) }
  })
}

/** The notes a reader decides on in the wrap-up. Explains notes are context, so they're left out. */
export const openQuestions = (path: PathStep[]) =>
  path.flatMap((step) => step.notes.filter((note) => note.tone !== 'explain').map((note) => ({ note, step })))

/** The wrap-up is done once every step is reviewed and every open question is checked. */
export const wrapUpDone = (path: PathStep[], progress: GuideProgress): boolean =>
  path.every((step) => progress.pages.includes(stepPage(step.number))) && openQuestions(path).every(({ note }) => progress.notes.includes(note.key))

/** Each page and note key progress may name. */
export function progressKeys(guide: Guide): { pages: Set<string>; notes: Set<string> } {
  const path = guidePath(guide)
  return { pages: new Set([OVERVIEW, ...path.map((step) => stepPage(step.number))]), notes: new Set(path.flatMap((step) => step.notes.map((note) => note.key))) }
}
