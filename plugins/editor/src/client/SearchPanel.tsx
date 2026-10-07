import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { Badge, IconButton, TextInput } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { SearchHit, SearchOptions, SearchResult } from '../contract/search.ts'
import type { EditorApi } from './api.ts'

export const SEARCH_DEBOUNCE_MS = 200

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Searches the worktree's files as you type. Clicking a hit opens its file at that line. */
export function SearchPanel(props: { api: EditorApi; worktreeId: string; active: boolean; onOpen(path: string, line: number): void }) {
  const [query, setQuery] = createSignal('')
  const [settled, setSettled] = createSignal('')
  const [caseSensitive, setCaseSensitive] = createSignal(false)
  const [wholeWord, setWholeWord] = createSignal(false)
  const [regex, setRegex] = createSignal(false)
  const [result, setResult] = createSignal<SearchResult | null>(null)
  const [searching, setSearching] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  let input: HTMLInputElement | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined

  const onInput = (value: string) => {
    setQuery(value)
    clearTimeout(timer)
    timer = setTimeout(() => setSettled(value.trim()), SEARCH_DEBOUNCE_MS)
  }

  createEffect(() => {
    const text = settled()
    const opts: SearchOptions = { caseSensitive: caseSensitive(), wholeWord: wholeWord(), regex: regex() }
    controller?.abort()
    setError(null)
    if (!text) {
      controller = undefined
      setSearching(false)
      return setResult(null)
    }
    const own = (controller = new AbortController())
    setSearching(true)
    props.api
      .post<SearchResult>(`/v1/worktrees/${props.worktreeId}/editor/search`, { query: text, opts }, { signal: own.signal })
      .then(
        (found) => !own.signal.aborted && setResult(found),
        (cause: unknown) => {
          if (own.signal.aborted) return
          setResult(null)
          setError(messageOf(cause))
        },
      )
      .finally(() => !own.signal.aborted && setSearching(false))
  })
  onCleanup(() => {
    clearTimeout(timer)
    controller?.abort()
  })

  createEffect(on(() => props.active, (active) => active && queueMicrotask(() => input?.focus())))

  const files = () => result()?.files ?? []
  const total = createMemo(() => files().reduce((n, file) => n + file.hits.length, 0))
  const status = () => {
    if (!settled()) return "Type to search this worktree's files."
    if (error()) return error()
    if (searching()) return 'Searching…'
    return `${plural(total(), 'result')} in ${plural(files().length, 'file')}`
  }

  const Toggle = (toggle: { label: string; title: string; on: boolean; set(on: boolean): void }) => (
    <button type="button" class="editor-search-toggle" title={toggle.title} aria-label={toggle.title} aria-pressed={toggle.on} onClick={() => toggle.set(!toggle.on)}>
      {toggle.label}
    </button>
  )

  return (
    <section class="editor-search" aria-label="Search">
      <div class="editor-search-bar">
        <TextInput ref={input} type="search" placeholder="Search in files…" aria-label="Search in files" value={query()} onInput={(e) => onInput(e.currentTarget.value)} />
        <div class="editor-search-toggles">
          <Toggle label="Aa" title="Match case" on={caseSensitive()} set={setCaseSensitive} />
          <Toggle label="\b" title="Whole word" on={wholeWord()} set={setWholeWord} />
          <Toggle label=".*" title="Use regular expression" on={regex()} set={setRegex} />
        </div>
      </div>
      <div class="editor-search-status" role={error() ? 'alert' : 'status'}>{status()}</div>
      <Show when={result()?.truncated}>
        <div class="editor-search-banner">Showing the first results. Narrow your search to see more.</div>
      </Show>
      <div class="editor-search-results">
        <For each={files()}>
          {(file) => (
            <div class="editor-search-file" role="group" aria-label={file.path}>
              <div class="editor-search-file-head">
                <span class="editor-search-path" title={file.path}>{file.path}</span>
                <Badge tone="muted">{file.hits.length}</Badge>
                <IconButton icon="copy" title="Copy file path" size={12} onClick={() => void navigator.clipboard?.writeText(file.path).catch(() => {})} />
              </div>
              <For each={file.hits}>
                {(hit) => (
                  <button type="button" class="editor-search-hit" title={`Open ${file.path} at line ${hit.line}`} onClick={() => props.onOpen(file.path, hit.line)}>
                    <span class="editor-search-line">{hit.line}</span>
                    <Preview hit={hit} />
                  </button>
                )}
              </For>
            </div>
          )}
        </For>
      </div>
    </section>
  )
}

function Preview(props: { hit: SearchHit }) {
  const parts = () => {
    const { preview, col, endCol } = props.hit
    const start = Math.max(0, col - 1)
    const end = Math.max(start, endCol - 1)
    const indent = Math.min(start, preview.length - preview.trimStart().length)
    return { before: preview.slice(indent, start), match: preview.slice(start, end), after: preview.slice(end) }
  }
  return (
    <span class="editor-search-preview">
      {parts().before}
      <mark class="editor-search-match">{parts().match}</mark>
      {parts().after}
    </span>
  )
}
