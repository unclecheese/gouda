import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Text } from '@codemirror/state'
import { EditorView, gutter, GutterMarker } from '@codemirror/view'
import type { LineMarkerKind, LineMarkerSet } from '../contract/markers.ts'

const KIND_ORDER: readonly LineMarkerKind[] = ['pull-request', 'uncommitted']

const LABELS: Record<LineMarkerKind, string> = { 'pull-request': 'Pull request', uncommitted: 'Uncommitted' }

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

const markers = StateField.define<RangeSet<LineMarker>>({
  create: () => RangeSet.empty,
  update(value, transaction) {
    // Markers describe one exact text on disk, so any edit retires them until they're asked for again.
    let next = transaction.docChanged ? RangeSet.empty : value
    for (const effect of transaction.effects) {
      if (effect.is(setMarkers)) next = build(transaction.state.doc, effect.value)
    }
    return next
  },
})

const theme = EditorView.baseTheme({
  '.cm-line-markers .cm-gutterElement': { display: 'flex', padding: '0 2px' },
  '.cm-line-marker': { display: 'flex', flex: '1', gap: '1px', height: '100%' },
  '.cm-line-marker-bar': { width: '2px', height: '100%' },
  '.cm-line-marker-bar[data-kind="pull-request"]': { backgroundColor: 'var(--accent)' },
  '.cm-line-marker-bar[data-kind="uncommitted"]': { backgroundColor: 'var(--good)', marginLeft: 'auto' },
})

/** A gutter of bars beside lines, one lane per marker kind. Fill it with `lineMarkersEffect`. */
export const lineMarkersExtension: Extension = [
  markers,
  gutter({
    class: 'cm-line-markers',
    markers: (view) => view.state.field(markers, false) ?? RangeSet.empty,
    initialSpacer: () => new LineMarker(KIND_ORDER),
  }),
  theme,
]

export const lineMarkersEffect = (sets: readonly LineMarkerSet[]) => setMarkers.of(sets)

/** The lines that carry markers in `state`, with their kinds, in document order. */
export function markedLines(state: EditorState): Array<{ line: number; kinds: readonly LineMarkerKind[] }> {
  const out: Array<{ line: number; kinds: readonly LineMarkerKind[] }> = []
  const field = state.field(markers, false)
  for (let cursor = field?.iter(); cursor?.value; cursor.next()) {
    out.push({ line: state.doc.lineAt(cursor.from).number, kinds: cursor.value.kinds })
  }
  return out
}
