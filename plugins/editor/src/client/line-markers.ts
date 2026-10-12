import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Text } from '@codemirror/state'
import { EditorView, gutter, GutterMarker } from '@codemirror/view'
import { conflictsOf, type ConflictBlock } from '@gouda/ui/code-editor/conflicts.ts'
import type { LineMarkerKind, LineMarkerSet } from '../contract/markers.ts'

const KIND_ORDER: readonly LineMarkerKind[] = ['conflict', 'pull-request', 'uncommitted']

const LABELS: Record<LineMarkerKind, string> = { conflict: 'Merge conflict', 'pull-request': 'Pull request', uncommitted: 'Uncommitted' }

class LineMarker extends GutterMarker {
  readonly kinds: readonly LineMarkerKind[]

  constructor(kinds: readonly LineMarkerKind[]) {
    super()
    this.kinds = kinds
  }

  override eq(other: GutterMarker): boolean {
    return other instanceof LineMarker && other.kinds.join() === this.kinds.join()
  }

  override toDOM(): Node {
    const element = document.createElement('span')
    element.className = 'cm-line-marker'
    element.title = this.kinds.map((kind) => LABELS[kind]).join(', ')
    for (const kind of this.kinds) {
      const bar = element.appendChild(document.createElement('span'))
      bar.className = 'cm-line-marker-bar'
      bar.dataset.kind = kind
    }
    return element
  }
}

function build(doc: Text, sets: readonly LineMarkerSet[]): RangeSet<LineMarker> {
  const kinds = new Map<number, Set<LineMarkerKind>>()
  for (const set of sets) {
    for (const range of set.ranges) {
      for (let line = Math.max(1, range.from); line <= Math.min(doc.lines, range.to); line++) {
        kinds.set(line, (kinds.get(line) ?? new Set()).add(set.kind))
      }
    }
  }
  return RangeSet.of(
    [...kinds]
      .sort(([a], [b]) => a - b)
      .map(([line, on]) => new LineMarker(KIND_ORDER.filter((kind) => on.has(kind))).range(doc.line(line).from)),
  )
}

const setMarkers = StateEffect.define<readonly LineMarkerSet[]>()

const NO_SETS: readonly LineMarkerSet[] = []

const conflictSet = (blocks: readonly ConflictBlock[]): LineMarkerSet => ({ kind: 'conflict', ranges: blocks.map((block) => ({ from: block.open, to: block.close })) })

/** The server's sets for the text on disk, the conflict blocks in the text, and the markers drawn from both. */
type Markers = { sets: readonly LineMarkerSet[]; blocks: readonly ConflictBlock[]; ranges: RangeSet<LineMarker> }

const markers = StateField.define<Markers>({
  create: (state) => {
    const blocks = conflictsOf(state)
    return { sets: NO_SETS, blocks, ranges: build(state.doc, [conflictSet(blocks)]) }
  },
  update(value, transaction) {
    // The server's markers describe one exact text on disk, so any edit retires them until they're asked for again.
    let sets = transaction.docChanged ? NO_SETS : value.sets
    for (const effect of transaction.effects) {
      if (effect.is(setMarkers)) sets = effect.value
    }
    const blocks = conflictsOf(transaction.state)
    if (sets === value.sets && blocks === value.blocks) return value
    return { sets, blocks, ranges: build(transaction.state.doc, [...sets, conflictSet(blocks)]) }
  },
})

const theme = EditorView.baseTheme({
  '.cm-line-markers .cm-gutterElement': { display: 'flex', padding: '0 2px' },
  '.cm-line-marker': { display: 'flex', flex: '1', gap: '1px', height: '100%' },
  '.cm-line-marker-bar': { width: '2px', height: '100%' },
  '.cm-line-marker-bar[data-kind="conflict"]': { backgroundColor: 'var(--bad)' },
  '.cm-line-marker-bar[data-kind="pull-request"]': { backgroundColor: 'var(--accent)' },
  '.cm-line-marker-bar[data-kind="uncommitted"]': { backgroundColor: 'var(--good)', marginLeft: 'auto' },
})

/** A gutter of bars beside lines, one lane per marker kind. Fill it with `lineMarkersEffect`; conflict blocks mark themselves. */
export const lineMarkersExtension: Extension = [
  markers,
  gutter({
    class: 'cm-line-markers',
    markers: (view) => view.state.field(markers, false)?.ranges ?? RangeSet.empty,
    initialSpacer: () => new LineMarker(KIND_ORDER),
  }),
  theme,
]

export const lineMarkersEffect = (sets: readonly LineMarkerSet[]) => setMarkers.of(sets)

/** The lines that carry markers in `state`, with their kinds, in document order. */
export function markedLines(state: EditorState): Array<{ line: number; kinds: readonly LineMarkerKind[] }> {
  const out: Array<{ line: number; kinds: readonly LineMarkerKind[] }> = []
  const field = state.field(markers, false)?.ranges
  for (let cursor = field?.iter(); cursor?.value; cursor.next()) {
    out.push({ line: state.doc.lineAt(cursor.from).number, kinds: cursor.value.kinds })
  }
  return out
}
