import { For, Show, type JSX } from 'solid-js'
import type { DiffLine } from '@gouda/core/diff-lines.ts'
import type { DiffGap, DiffRow } from './model.ts'
import './changes.css'

const SIGN: Record<DiffLine['kind'], string> = { add: '+', del: '-', context: ' ', hunk: '', note: '' }

/** Text with every case-insensitive occurrence of `query` marked. */
export function Highlighted(props: { text: string; query?: string }) {
  const parts = () => {
    const query = props.query?.toLowerCase()
    if (!query) return [{ text: props.text, match: false }]
    const out: Array<{ text: string; match: boolean }> = []
    const lower = props.text.toLowerCase()
    let at = 0
    for (let i = lower.indexOf(query); i >= 0; i = lower.indexOf(query, at)) {
      if (i > at) out.push({ text: props.text.slice(at, i), match: false })
      out.push({ text: props.text.slice(i, i + query.length), match: true })
      at = i + query.length
    }
    if (at < props.text.length) out.push({ text: props.text.slice(at), match: false })
    return out
  }
  return <For each={parts()}>{(part) => (part.match ? <mark class="diff-match">{part.text}</mark> : part.text)}</For>
}

const gapLabel = (gap: DiffGap) =>
  gap.to == null ? 'Show the rest of the file' : `Show ${gap.to - gap.from + 1} hidden line${gap.to === gap.from ? '' : 's'}`

/**
 * Numbered diff lines. Gap rows appear only with `onExpand`. `gutter` adds a control beside a line,
 * `below` draws under it, `hunkAction` adds controls to the end of each hunk row, and `find` marks
 * matching text; `current` is the row index to mark as the find's current match. With `onOpen`, each
 * new-side line number is a button that opens that line.
 */
export function DiffLines(props: {
  rows: DiffRow[]
  find?: string
  current?: number | null
  onExpand?(gap: DiffGap): void
  onOpen?(line: number): void
  gutter?(line: DiffLine): JSX.Element
  below?(line: DiffLine): JSX.Element
  hunkAction?(line: DiffLine, index: number): JSX.Element
}) {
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
            <div class="diff-line" data-kind={row.kind} data-row={index()} data-current={props.current === index() ? '' : undefined}>
              <span class="diff-no">{'old' in row ? row.old : ''}</span>
              {'new' in row && props.onOpen
                ? (
                  <button type="button" class="diff-no diff-open" title={`Open line ${row.new} in editor`} aria-label={`Open line ${row.new} in editor`} onClick={() => props.onOpen?.(row.new)}>
                    {row.new}
                  </button>
                )
                : <span class="diff-no">{'new' in row ? row.new : ''}</span>}
              <Show when={props.gutter}><span class="diff-gutter">{props.gutter?.(row)}</span></Show>
              <span class="diff-text">{SIGN[row.kind]}<Highlighted text={row.text} query={props.find} /></span>
              <Show when={row.kind === 'hunk' && props.hunkAction}><span class="diff-hunk-action">{props.hunkAction?.(row, index())}</span></Show>
            </div>
            {props.below?.(row)}
          </>
        )
      }}
    </For>
  )
}
