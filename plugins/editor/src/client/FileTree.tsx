import { createEffect, createSignal, For, on, Show } from 'solid-js'
import { createStore } from 'solid-js/store'
import { Icon, Spinner } from '@gouda/ui/kit.tsx'
import type { EditorEntry, EditorListing } from '../contract/editor.ts'

type Listing = { entries: EditorEntry[] | null; error: string | null }

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)
const indent = (depth: number) => ({ 'padding-left': `${10 + depth * 14}px` })

/** Asks the tree to open the folders down to `path` and bring it into view. A new request object reveals again. */
export type RevealRequest = { path: string }

/** A worktree's files, each folder listed the first time it's opened. A click previews a file and a double click pins it. */
export function FileTree(props: {
  list(dir: string): Promise<EditorListing>
  selected: string | null
  reveal?: RevealRequest | null
  onOpen(path: string): void
  onPin(path: string): void
}) {
  const [listings, setListings] = createStore<Record<string, Listing>>({})
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())

  const load = async (dir: string) => {
    setListings(dir, { entries: null, error: null })
    try {
      setListings(dir, { entries: (await props.list(dir)).entries })
    } catch (error) {
      setListings(dir, { error: error instanceof Error ? error.message : String(error) })
    }
  }
  const toggle = (dir: string) => {
    const next = new Set(expanded())
    if (next.delete(dir)) return setExpanded(next)
    setExpanded(next.add(dir))
    if (!listings[dir]?.entries) void load(dir)
  }
  void load('')

  let section!: HTMLElement
  const reveal = async (path: string) => {
    const parts = path.split('/').slice(0, -1)
    const dirs = parts.map((_, index) => parts.slice(0, index + 1).join('/'))
    setExpanded(new Set([...expanded(), ...dirs]))
    await Promise.all(dirs.filter((dir) => !listings[dir]?.entries).map(load))
    requestAnimationFrame(() => section.querySelector('.editor-tree-row[data-selected]')?.scrollIntoView?.({ block: 'nearest' }))
  }
  createEffect(on(() => props.reveal, (request) => request && void reveal(request.path)))

  const Folder = (folder: { dir: string; depth: number }) => (
    <Show
      when={listings[folder.dir]?.entries}
      fallback={
        <div class="editor-tree-note" style={indent(folder.depth + 1)} role={listings[folder.dir]?.error ? 'alert' : undefined}>
          {listings[folder.dir]?.error ?? <Spinner size={11} />}
        </div>
      }
    >
      {(entries) => (
        <For each={entries()}>
          {(entry) => {
            const path = join(folder.dir, entry.name)
            const open = () => expanded().has(path)
            return (
              <>
                <button
                  type="button"
                  class="editor-tree-row"
                  style={indent(folder.depth)}
                  data-selected={props.selected === path ? '' : undefined}
                  aria-expanded={entry.dir ? open() : undefined}
                  title={path}
                  onClick={() => (entry.dir ? toggle(path) : props.onOpen(path))}
                  onDblClick={() => !entry.dir && props.onPin(path)}
                >
                  <span class="editor-tree-chevron">
                    <Show when={entry.dir}><Icon name={open() ? 'chevron-down' : 'chevron-right'} size={11} stroke={2.5} /></Show>
                  </span>
                  <Show when={entry.dir}><Icon name="folder" size={12} class="editor-tree-folder" /></Show>
                  <span class="editor-tree-name">{entry.name}</span>
                </button>
                <Show when={entry.dir && open()}><Folder dir={path} depth={folder.depth + 1} /></Show>
              </>
            )
          }}
        </For>
      )}
    </Show>
  )

  return (
    <section class="editor-tree" aria-label="Files" ref={section}>
      <Folder dir="" depth={0} />
    </section>
  )
}
