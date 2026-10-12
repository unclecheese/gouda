import { isolateHistory } from '@codemirror/commands'
import { Facet, StateField, type ChangeSpec, type EditorState, type Extension, type Text, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, keymap, WidgetType, type Command, type DecorationSet } from '@codemirror/view'
import { conflictBlocks, type ConflictBlock } from '@gouda/core/conflicts.ts'

export type { ConflictBlock } from '@gouda/core/conflicts.ts'

export type ConflictSide = 'ours' | 'theirs'

/** What git's two sides of a conflict are called, e.g. "origin/main" and "Your commit 9bf09c2 feat". */
export type ConflictLabels = Record<ConflictSide, string>

const NONE: readonly ConflictBlock[] = []

const labels = Facet.define<ConflictLabels | null, ConflictLabels | null>({
  combine: (values) => values[0] ?? null,
  compare: (a, b) => a?.ours === b?.ours && a?.theirs === b?.theirs,
})

const parse = (doc: Text): readonly ConflictBlock[] => {
  const blocks = conflictBlocks(doc.toJSON())
  return blocks.length ? blocks : NONE
}

const blocks = StateField.define<readonly ConflictBlock[]>({
  create: (state) => parse(state.doc),
  update: (value, transaction) => (transaction.docChanged ? parse(transaction.state.doc) : value),
})

/** The document's conflict blocks, in order; none when the resolver isn't on. */
export const conflictsOf = (state: EditorState): readonly ConflictBlock[] => state.field(blocks, false) ?? NONE

/** What `side` is called: by the resolver's labels when it has them, else by `block`'s marker text, else "ours" or "theirs". */
export const conflictLabel = (state: EditorState, side: ConflictSide, block?: ConflictBlock): string => state.facet(labels)?.[side] || block?.[side] || side

/** The change that swaps `block` for one side's lines or both, dropping the markers and the base. */
function resolution(state: EditorState, block: ConflictBlock, keep: ConflictSide | 'both'): { from: number; to: number; insert?: string } {
  const { doc, lineBreak } = state
  const lines = (from: number, to: number) => (from > to ? [] : [doc.sliceString(doc.line(from).from, doc.line(to).to, lineBreak)])
  const ours = lines(block.open + 1, (block.base ?? block.separator) - 1)
  const theirs = lines(block.separator + 1, block.close - 1)
  const kept = keep === 'ours' ? ours : keep === 'theirs' ? theirs : [...ours, ...theirs]
  const open = doc.line(block.open)
  const close = doc.line(block.close)
  if (kept.length) return { from: open.from, to: close.to, insert: kept.join(lineBreak) }
  // Keeping nothing takes the block's line break with it: the one after, or the one before at the end of the text.
  if (close.number < doc.lines) return { from: open.from, to: doc.line(close.number + 1).from }
  return { from: open.number > 1 ? doc.line(open.number - 1).to : open.from, to: close.to }
}

const edit = (changes: ChangeSpec): TransactionSpec => ({ changes, annotations: isolateHistory.of('full'), userEvent: 'input' })

/** Resolves `block` with one side or both, as one undoable edit, with the cursor where it was. */
export function keepConflict(state: EditorState, block: ConflictBlock, keep: ConflictSide | 'both'): TransactionSpec {
  const change = resolution(state, block, keep)
  return { ...edit(change), selection: { anchor: change.from } }
}

/** Resolves every block with one side, as one undoable edit. */
export function keepAllConflicts(state: EditorState, side: ConflictSide): TransactionSpec {
  return edit(conflictsOf(state).map((block) => resolution(state, block, side)))
}

/** The block that opens after the line at `pos`, or before it, wrapping around; null when there are none. */
export function adjacentConflict(state: EditorState, pos: number, direction: 1 | -1): ConflictBlock | null {
  const all = conflictsOf(state)
  const line = state.doc.lineAt(pos).number
  const found = direction > 0 ? all.find((block) => block.open > line) ?? all[0] : all.findLast((block) => block.open < line) ?? all.at(-1)
  return found ?? null
}

const go = (direction: 1 | -1): Command => (view) => {
  const block = adjacentConflict(view.state, view.state.selection.main.head, direction)
  if (!block) return false
  const at = view.state.doc.line(block.open).from
  view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) })
  return true
}

export const nextConflict = go(1)
export const previousConflict = go(-1)

class ConflictActions extends WidgetType {
  readonly index: number
  readonly ours: string
  readonly theirs: string

  constructor(index: number, ours: string, theirs: string) {
    super()
    this.index = index
    this.ours = ours
    this.theirs = theirs
  }

  override eq(other: WidgetType): boolean {
    return other instanceof ConflictActions && other.index === this.index && other.ours === this.ours && other.theirs === this.theirs
  }

  override toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement('div')
    bar.className = 'cm-conflict-actions'
    bar.setAttribute('role', 'group')
    bar.setAttribute('aria-label', `Conflict ${this.index + 1}`)
    const choices: Array<[string, ConflictSide | 'both']> = [[`Keep ${this.ours}`, 'ours'], [`Keep ${this.theirs}`, 'theirs'], ['Keep both', 'both']]
    choices.forEach(([text, keep], at) => {
      if (at) bar.appendChild(document.createElement('span')).textContent = '·'
      const button = bar.appendChild(document.createElement('button'))
      button.type = 'button'
      button.textContent = text
      button.addEventListener('mousedown', (event) => event.preventDefault())
      button.addEventListener('click', () => {
        const block = conflictsOf(view.state)[this.index]
        if (block && !view.state.readOnly) view.dispatch(keepConflict(view.state, block, keep))
      })
    })
    return bar
  }
}

function lineClass(block: ConflictBlock, line: number): string {
  if (line === block.open) return 'cm-conflict-ours cm-conflict-marker'
  if (line === block.separator) return 'cm-conflict-marker'
  if (line === block.close) return 'cm-conflict-theirs cm-conflict-marker'
  if (block.base != null && line === block.base) return 'cm-conflict-base cm-conflict-marker'
  if (line > block.separator) return 'cm-conflict-theirs'
  return block.base != null && line > block.base ? 'cm-conflict-base' : 'cm-conflict-ours'
}

function decorate(state: EditorState): DecorationSet {
  const { doc } = state
  return Decoration.set(
    conflictsOf(state).flatMap((block, index) => {
      const at = doc.line(block.open).from
      const actions = new ConflictActions(index, conflictLabel(state, 'ours', block), conflictLabel(state, 'theirs', block))
      const lines = Array.from({ length: block.close - block.open + 1 }, (_, i) => {
        const line = doc.line(block.open + i)
        return Decoration.line({ class: lineClass(block, line.number) }).range(line.from)
      })
      return [Decoration.widget({ widget: actions, block: true, side: -1 }).range(at), ...lines]
    }),
    true,
  )
}

const decorations = StateField.define<DecorationSet>({
  create: decorate,
  update(value, transaction) {
    const same = conflictsOf(transaction.startState) === conflictsOf(transaction.state) && transaction.startState.facet(labels) === transaction.state.facet(labels)
    return same ? value : decorate(transaction.state)
  },
  provide: (field) => EditorView.decorations.from(field),
})

const theme = EditorView.baseTheme({
  '.cm-conflict-ours': { backgroundColor: 'rgba(46, 160, 67, 0.12)' },
  '.cm-conflict-base': { backgroundColor: 'var(--surface-container)' },
  '.cm-conflict-theirs': { backgroundColor: 'var(--accent-soft)' },
  '.cm-conflict-marker': { color: 'var(--muted)' },
  '.cm-conflict-actions': { display: 'flex', alignItems: 'center', gap: '6px', padding: '2px 6px', fontSize: '11px', color: 'var(--faint)' },
  '.cm-conflict-actions button': { padding: '0', border: 'none', background: 'none', font: 'inherit', color: 'var(--muted)', cursor: 'pointer' },
  '.cm-conflict-actions button:hover': { color: 'var(--accent)' },
})

/**
 * Resolves merge conflicts in place: tints ours, the base and theirs, puts "Keep <ours> · Keep <theirs> · Keep both"
 * above each block, and F7 and Shift-F7 move to the next and previous block. `sides` names the sides when they're
 * known; otherwise each block's marker text does.
 */
export function conflictResolver(sides?: ConflictLabels | null): Extension {
  return [
    blocks,
    decorations,
    labels.of(sides ?? null),
    keymap.of([{ key: 'F7', run: nextConflict }, { key: 'Shift-F7', run: previousConflict }]),
    theme,
  ]
}
