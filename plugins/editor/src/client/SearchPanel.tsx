import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { Badge, IconButton, TextInput } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { FileHits, SearchHit, SearchOptions, SearchResult } from '../contract/search.ts'
import type { EditorApi } from './api.ts'

export const SEARCH_DEBOUNCE_MS = 200

/** Focuses the search box, searching for `query` straight away when given. */
export type SearchPanelHandle = { show(query?: string): void }

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Searches the worktree's files as you type. Clicking a hit opens its file at that line. */
export function SearchPanel(props: { api: EditorApi; worktreeId: string; active: boolean; onOpen(path: string, line: number): void; ref?(panel: SearchPanelHandle): void }) {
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
  props.ref?.({
    show: (text) => {
      if (text !== undefined) {
        clearTimeout(timer)
        setQuery(text)
        setSettled(text.trim())
      }
      input?.focus()
    },
  })

  const files = () => result()?.files ?? []
  const matchesIn = (file: FileHits) => file.hits.reduce((n, hit) => n + hit.matches.length, 0)
  const total = createMemo(() => files().reduce((n, file) => n + matchesIn(file), 0))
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
                <Badge tone="muted">{matchesIn(file)}</Badge>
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

/** The line, its leading indent dropped up to the first match, with every match marked. */
function Preview(props: { hit: SearchHit }) {
  const parts = () => {
    const { preview, matches } = props.hit
    const first = Math.max(0, (matches[0]?.col ?? 1) - 1)
    let at = Math.min(first, preview.length - preview.trimStart().length)
    const out: Array<{ text: string; match: boolean }> = []
    for (const { col, endCol } of matches) {
      const start = Math.max(at, col - 1)
      const end = Math.max(start, endCol - 1)
      out.push({ text: preview.slice(at, start), match: false }, { text: preview.slice(start, end), match: true })
      at = end
    }
    out.push({ text: preview.slice(at), match: false })
    return out
  }
  return (
    <span class="editor-search-preview">
      <For each={parts()}>{(part) => (part.match ? <mark class="editor-search-match">{part.text}</mark> : part.text)}</For>
    </span>
  )
}
