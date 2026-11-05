import { hunkRows, type DiffItem, type Guide, type GuideNote } from '../../guide/model.ts'
import type { GuideAnswer } from './prompt.ts'

// A diff covered in notes is a diff nobody reads.
const NOTES_PER_HUNK = 3
const NOTES_PER_GUIDE = 40
const TITLE_CHARS = 120
const BODY_CHARS = 600

/**
 * Holds Claude's answer to the diff, so the guide shows every item exactly once: a reviewer who trusts a guide doesn't
 * look for what it left out. An item in two steps stays in the first, an unknown ID is dropped, and an item in no step
 * goes to `uncovered` in file order. A step left with no items is dropped with its notes.
 */
export function checkCoverage(answer: GuideAnswer, items: DiffItem[]): Guide {
  const byId = new Map(items.map((item) => [item.id, item]))
  const placed = new Set<string>()
  let repeated = 0
  let unknown = 0
  let misplacedNotes = 0
  const steps = answer.steps.flatMap(({ hunks, ...step }) => {
    const stepItems = hunks.flatMap((id) => {
      const item = byId.get(id)
      if (!item) unknown++
      else if (placed.has(id)) repeated++
      else {
        placed.add(id)
        return [item]
      }
      return []
    })
    if (stepItems.length) return [{ ...step, items: stepItems }]
    misplacedNotes += step.notes.length
    return []
  })
  return { summary: answer.summary, steps, uncovered: items.filter((item) => !placed.has(item.id)), repeated, unknown, misplacedNotes }
}

/**
 * Holds each note to the line it quotes, because Claude can misnumber lines and a note on the wrong line is worse than
 * none. The quoted text is the anchor and the number a hint: a note whose number misses moves to the one row on its side
 * with its text, and is otherwise dropped. So is a note on a hunk outside its step, or past the caps, in reading order.
 */
export function checkNotes(guide: Guide): Guide {
  let dropped = 0
  let kept = 0
  const steps = guide.steps.map((step) => {
    const perHunk = new Map<string, number>()
    const notes = step.notes.flatMap((note) => {
      const item = step.items.find((candidate) => candidate.id === note.hunk)
      const line = item ? placedLine(note, item.patch) : null
      const onHunk = perHunk.get(note.hunk) ?? 0
      if (line === null || onHunk >= NOTES_PER_HUNK || kept >= NOTES_PER_GUIDE) {
        dropped++
        return []
      }
      perHunk.set(note.hunk, onHunk + 1)
      kept++
      return [{ ...note, line, title: clip(note.title, TITLE_CHARS), body: clip(note.body, BODY_CHARS) }]
    })
    return { ...step, notes }
  })
  return { ...guide, steps, misplacedNotes: guide.misplacedNotes + dropped }
}

/** The line on the note's side whose text it quotes: its own number when that matches, else the only row that does. */
function placedLine(note: GuideNote, patch: string): number | null {
  const quoted = note.text.trimEnd()
  const lines = hunkRows(patch).flatMap((row) => {
    // The old side is the deleted rows. An unchanged row is on the new side.
    const line = note.side === 'new' ? row.newLine : row.newLine === null ? row.oldLine : null
    return line !== null && row.text.trimEnd() === quoted ? [line] : []
  })
  if (lines.includes(note.line)) return note.line
  return lines.length === 1 ? lines[0]! : null
}

/** `text` cut at the last word that fits in `max` characters, or at `max` when one word is longer. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max + 1).replace(/\s+\S*$/, '')
  return cut && cut.length <= max ? cut : text.slice(0, max)
}
