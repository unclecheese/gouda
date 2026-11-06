import { createMemo, For, Show } from 'solid-js'
import type { DiffLine } from '@gouda/core/diff-lines.ts'
import { guidePath, TONE_LABELS, type NoteTone, type PathNote } from '../../../guide/model.ts'
import type { PullFile } from '../../../contract.ts'
import type { LineExtras } from '../PrDiff.tsx'
import { NoteCard, type NoteControls } from './GuidePath.tsx'
import { guidePlace, type GuideState } from './state.ts'

type PlacedNote = { note: PathNote; step: number }

const SEVERITY: NoteTone[] = ['risk', 'attention', 'explain']

/** The side and line a diff row is, as a note names them. A deleted row is on the old side and every other row on the new. */
const noteKey = (line: DiffLine): string | null =>
  line.kind === 'del' ? `old:${line.old}` : line.kind === 'add' || line.kind === 'context' ? `new:${line.new}` : null

/**
 * The guide's notes on the pull request's diff, each under its line with a dot in the gutter. Only a guide written for
 * the commit the diff shows has any, since another commit's line numbers would put them on the wrong lines.
 */
export function createGuideNoteExtras(guide: () => GuideState | null, onOpenInGuide: (note: PathNote, step: number) => void): (file: PullFile) => LineExtras {
  // Progress changes leave the notes where they are, so marking one doesn't draw them again.
  const shown = createMemo(
    () => {
      const state = guide()
      const view = state?.view()
      return state && view?.matchesPull && view.guide?.guide ? { place: guidePlace(state), guide: view.guide.guide } : null
    },
    null,
    { equals: (a, b) => a?.place === b?.place },
  )
  const byFile = createMemo(() => {
    const map = new Map<string, Map<string, PlacedNote[]>>()
    const source = shown()
    if (!source) return map
    for (const step of guidePath(source.guide)) {
      for (const note of step.notes) {
        const lines = map.get(note.path) ?? new Map<string, PlacedNote[]>()
        const key = `${note.side}:${note.line}`
        lines.set(key, [...(lines.get(key) ?? []), { note, step: step.number }])
        map.set(note.path, lines)
      }
    }
    return map
  })
  const controls = (state: GuideState, step: number): NoteControls => ({
    checked: (key) => state.view()?.guide?.progress.notes.includes(key) ?? false,
    folded: state.folded,
    onCheck: (key, done) => state.mark({ note: key, done }),
    onFold: state.fold,
    onOpenInGuide: (note) => onOpenInGuide(note, step),
  })
  return (file) => {
    const notesOn = (line: DiffLine) => {
      const key = noteKey(line)
      return (key && byFile().get(file.path)?.get(key)) || []
    }
    return {
      gutter: (line) => (
        <Show when={SEVERITY.find((tone) => notesOn(line).some(({ note }) => note.tone === tone))}>
          {(tone) => <span class="guide-gutter-dot" data-tone={tone()} title={`Guide note: ${TONE_LABELS[tone()]}`} />}
        </Show>
      ),
      below: (line) => (
        <Show when={guide()}>
          {(state) => <For each={notesOn(line)}>{({ note, step }) => <NoteCard note={note} controls={controls(state(), step)} />}</For>}
        </Show>
      ),
    }
  }
}
