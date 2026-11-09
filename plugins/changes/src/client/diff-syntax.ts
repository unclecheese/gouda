import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from 'solid-js'
import { highlightLines, type CodeToken } from '@gouda/ui/code-editor/highlight.ts'
import { MAX_HIGHLIGHT_CHARACTERS, parserFor, type CodeParser } from '@gouda/ui/code-editor/language.ts'
import type { DiffRow } from './model.ts'

export type RowTokens = readonly (readonly CodeToken[] | undefined)[]

/**
 * Each row's coloured stretches, by row. A hunk's context and added lines are parsed together as the new file and its
 * context and removed lines as the old, each hunk apart from the others, so a stretch the parser misreads ends with it.
 */
export function diffTokens(rows: readonly DiffRow[], parser: CodeParser): RowTokens {
  const tokens: (readonly CodeToken[] | undefined)[] = []
  let characters = 0
  for (const row of rows) if (row.kind !== 'gap') characters += row.text.length + 1
  if (characters > MAX_HIGHLIGHT_CHARACTERS) return tokens

  const colour = (indexes: number[], keep: (row: DiffRow) => boolean) => {
    if (!indexes.some((index) => keep(rows[index]!))) return
    const lines = highlightLines(indexes.map((index) => (rows[index] as { text: string }).text).join('\n'), parser)
    indexes.forEach((index, n) => {
      if (keep(rows[index]!)) tokens[index] = lines?.[n]
    })
  }
  let older: number[] = []
  let newer: number[] = []
  const endHunk = () => {
    colour(newer, () => true)
    colour(older, (row) => row.kind === 'del')
    older = []
    newer = []
  }
  rows.forEach((row, index) => {
    if (row.kind === 'context') {
      older.push(index)
      newer.push(index)
    } else if (row.kind === 'del') older.push(index)
    else if (row.kind === 'add') newer.push(index)
    else endHunk()
  })
  endHunk()
  return tokens
}

/** `diffTokens` for a file's rows once the grammar its path picks has loaded; none before then, or without a grammar. */
export function createDiffSyntax(path: Accessor<string | undefined>, rows: Accessor<readonly DiffRow[]>): Accessor<RowTokens | undefined> {
  const [parser, setParser] = createSignal<CodeParser | null>(null)
  createEffect(on(path, (file) => {
    setParser(null)
    if (!file) return
    let live = true
    onCleanup(() => {
      live = false
    })
    void parserFor(file).then((found) => {
      if (live) setParser(found)
    })
  }))
  return createMemo(() => {
    const found = parser()
    return found ? diffTokens(rows(), found) : undefined
  })
}
