import { createMemo, createResource, createSignal, For, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import type { EditorFiles } from '../contract/editor.ts'
import type { EditorApi } from './api.ts'
import { rankFiles } from './go-to-file.ts'
import './go-to-file.css'

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** ⌘P: fuzzy-find a file in the worktree. The listing is read once per opening. */
export function GoToFile(props: { api: Pick<EditorApi, 'get'>; worktreeId: string; onOpen(path: string): void; onClose(): void }) {
  const [files] = createResource(() => props.api.get<EditorFiles>(`/v1/worktrees/${props.worktreeId}/editor/files`).then((r) => r.files))
  const [query, setQuery] = createSignal('')
  const [cursor, setCursor] = createSignal(0)
  const rows = createMemo(() => (files.state === 'ready' ? rankFiles(files(), query()) : []))
  let list!: HTMLDivElement

  const move = (by: number) => {
    const count = rows().length
    if (!count) return
    const next = (cursor() + by + count) % count
    setCursor(next)
    list.children[next]?.scrollIntoView?.({ block: 'nearest' })
  }
  const pick = (path: string | undefined) => {
    if (!path) return
    props.onClose()
    props.onOpen(path)
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') props.onClose()
    else if (event.key === 'ArrowDown') move(1)
    else if (event.key === 'ArrowUp') move(-1)
    else if (event.key === 'Enter') pick(rows()[cursor()])
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <Portal>
      <div class="g-overlay goto-overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
        <div class="goto" role="dialog" aria-label="Go to file" onKeyDown={onKey}>
          <input
            ref={(el) => requestAnimationFrame(() => el.focus())}
            class="g-input goto-input"
            placeholder="Go to file…"
            aria-label="Go to file"
            role="combobox"
            aria-expanded="true"
            aria-controls="goto-list"
            spellcheck={false}
            autocomplete="off"
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value)
              setCursor(0)
              list.scrollTop = 0
            }}
          />
          <div class="goto-list" id="goto-list" role="listbox" aria-label="Files" ref={list}>
            <For each={rows()}>
              {(path, index) => {
                const slash = path.lastIndexOf('/')
                return (
                  <div
                    class="goto-row"
                    role="option"
                    aria-selected={index() === cursor()}
                    title={path}
                    onMouseMove={() => setCursor(index())}
                    onClick={() => pick(path)}
                  >
                    <span class="goto-name">{path.slice(slash + 1)}</span>
                    <Show when={slash >= 0}><span class="goto-dir">{path.slice(0, slash)}</span></Show>
                  </div>
                )
              }}
            </For>
          </div>
          <Show when={files.error}>
            {(error) => <div class="goto-note" role="alert">Couldn't list the files: {message(error())}</div>}
          </Show>
          <Show when={files.loading}><div class="goto-note">Listing files…</div></Show>
          <Show when={files.state === 'ready' && !rows().length}>
            <div class="goto-note">{query().trim() ? 'No matching files.' : 'This worktree has no files.'}</div>
          </Show>
        </div>
      </div>
    </Portal>
  )
}
