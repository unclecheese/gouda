import { For, Show, type JSX } from 'solid-js'
import { isChange, type DiffLine } from '@gouda/core/diff-lines.ts'
import type { CodeToken } from '@gouda/ui/code-editor/highlight.ts'
import { createDiffSyntax } from './diff-syntax.ts'
import type { DiffGap, DiffRow } from './model.ts'
import './changes.css'

const SIGN: Record<DiffLine['kind'], string> = { add: '+', del: '-', context: ' ', hunk: '', note: '' }

type Piece = { text: string; className?: string }

/** `text` from `from` to `to`, cut where its coloured stretches start and end. */
function pieces(text: string, tokens: readonly CodeToken[] | undefined, from: number, to: number): Piece[] {
  if (!tokens?.length) return [{ text: text.slice(from, to) }]
  const out: Piece[] = []
  let at = from
  for (const token of tokens) {
    if (token.from >= to) break
    const start = Math.max(token.from, at)
    const end = Math.min(token.to, to)
    if (end <= start) continue
    if (start > at) out.push({ text: text.slice(at, start) })
    out.push({ text: text.slice(start, end), className: token.className })
    at = end
  }
  if (at < to) out.push({ text: text.slice(at, to) })
  return out
}

function Coloured(props: { text: string; tokens?: readonly CodeToken[]; from: number; to: number }) {
  return (
    <For each={pieces(props.text, props.tokens, props.from, props.to)}>
      {(piece) => (piece.className ? <span class={piece.className}>{piece.text}</span> : piece.text)}
    </For>
  )
}

/** Text with every case-insensitive occurrence of `query` marked, and coloured by `tokens` when it has them. */
export function Highlighted(props: { text: string; query?: string; tokens?: readonly CodeToken[] }) {
  const parts = () => {
    const query = props.query?.toLowerCase()
    if (!query) return [{ from: 0, to: props.text.length, match: false }]
    const out: Array<{ from: number; to: number; match: boolean }> = []
    const lower = props.text.toLowerCase()
    let at = 0
    for (let i = lower.indexOf(query); i >= 0; i = lower.indexOf(query, at)) {
      if (i > at) out.push({ from: at, to: i, match: false })
      out.push({ from: i, to: i + query.length, match: true })
      at = i + query.length
    }
    if (at < props.text.length) out.push({ from: at, to: props.text.length, match: false })
    return out
  }
  return (
    <For each={parts()}>
      {(part) => {
        const text = <Coloured text={props.text} tokens={props.tokens} from={part.from} to={part.to} />
        return part.match ? <mark class="diff-match">{text}</mark> : text
      }}
    </For>
  )
}

const gapLabel = (gap: DiffGap) =>
  gap.to == null ? 'Show the rest of the file' : `Show ${gap.to - gap.from + 1} hidden line${gap.to === gap.from ? '' : 's'}`

/** The rows ticked in a diff's selectable gutter, and what a tick does: `range` when shift-clicked. */
export type LineSelection = { picked: ReadonlySet<number>; onPick(index: number, on: boolean, range: boolean): void }

/**
 * Numbered diff lines. Gap rows appear only with `onExpand`. `gutter` adds a control beside a line,
 * `below` draws under it, `hunkAction` adds controls to the end of each hunk row, and `find` marks
 * matching text; `current` is the row index to mark as the find's current match. With `onOpen`, each
 * new-side line number is a button that opens that line. With `selection`, each added or removed line
 * gets a checkbox. With `path`, the code is coloured by the grammar the file's name picks.
 */
export function DiffLines(props: {
  rows: DiffRow[]
  path?: string
  find?: string
  current?: number | null
  onExpand?(gap: DiffGap): void
  onOpen?(line: number): void
  gutter?(line: DiffLine): JSX.Element
  below?(line: DiffLine): JSX.Element
  hunkAction?(line: DiffLine, index: number): JSX.Element
  selection?: LineSelection
}) {
  const syntax = createDiffSyntax(() => props.path, () => props.rows)
  return (
    <For each={props.rows}>
      {(row, index) => {
        if (row.kind === 'gap') {
          return (
            <Show when={props.onExpand}>
              <button type="button" class="diff-gap" onClick={() => props.onExpand?.(row)}>{gapLabel(row)}</button>
            </Show>
          )
        }
        return (
          <>
            <div
              class="diff-line"
              data-kind={row.kind}
              data-row={index()}
              data-current={props.current === index() ? '' : undefined}
              data-picked={props.selection?.picked.has(index()) ? '' : undefined}
            >
              <span class="diff-no">{'old' in row ? row.old : ''}</span>
              {'new' in row && props.onOpen
                ? (
                  <button type="button" class="diff-no diff-open" title={`Open line ${row.new} in editor`} aria-label={`Open line ${row.new} in editor`} onClick={() => props.onOpen?.(row.new)}>
                    {row.new}
                  </button>
                )
                : <span class="diff-no">{'new' in row ? row.new : ''}</span>}
              <Show when={props.selection}>
                {(selection) => (
                  <span class="diff-select">
                    <Show when={isChange(row)}>
                      <input
                        type="checkbox"
                        aria-label={row.kind === 'add' ? `Select added line ${row.new}` : row.kind === 'del' ? `Select removed line ${row.old}` : undefined}
                        checked={selection().picked.has(index())}
                        onMouseDown={(e) => e.shiftKey && e.preventDefault()}
                        onClick={(e) => selection().onPick(index(), e.currentTarget.checked, e.shiftKey)}
                      />
                    </Show>
                  </span>
                )}
              </Show>
              <Show when={props.gutter}><span class="diff-gutter">{props.gutter?.(row)}</span></Show>
              <span class="diff-text">{SIGN[row.kind]}<Highlighted text={row.text} query={props.find} tokens={syntax()?.[index()]} /></span>
              <Show when={row.kind === 'hunk' && props.hunkAction}><span class="diff-hunk-action">{props.hunkAction?.(row, index())}</span></Show>
            </div>
            {props.below?.(row)}
          </>
        )
      }}
    </For>
  )
}
