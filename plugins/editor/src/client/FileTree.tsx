import { createEffect, For, on, Show, type Signal } from 'solid-js'
import { createStore } from 'solid-js/store'
import { Alert, Button, Icon, Spinner } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { EditorEntry, EditorListing } from '../contract/editor.ts'

type Listing = { entries: EditorEntry[] | null; error: string | null }

/** Lets the Editor ask the tree to read its folders again. */
export type FileTreeHandle = { refresh(): Promise<void> }

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)
const parentOf = (dir: string) => dir.slice(0, Math.max(0, dir.lastIndexOf('/')))
const depth = (dir: string) => (dir ? dir.split('/').length : 0)
const indent = (depth: number) => ({ 'padding-left': `${10 + depth * 14}px` })

/** Asks the tree to open the folders down to `path` and bring it into view. A new request object reveals again. */
export type RevealRequest = { path: string }

/**
 * A worktree's files, each folder listed the first time it's opened. A click previews a file and a
 * double click pins it. A folder that fails to list keeps its last good listing and offers Retry.
 * `expanded` holds the open folders, so they outlive the tree.
 */
export function FileTree(props: {
  list(dir: string): Promise<EditorListing>
  expanded: Signal<ReadonlySet<string>>
  selected: string | null
  reveal?: RevealRequest | null
  onOpen(path: string): void
  onPin(path: string): void
  ref?(tree: FileTreeHandle): void
}) {
  const [listings, setListings] = createStore<Record<string, Listing | undefined>>({})
  const [expanded, setExpanded] = props.expanded
  const asked = new Map<string, number>()
  let refreshes = 0

  const load = async (dir: string) => {
    const ask = (asked.get(dir) ?? 0) + 1
    asked.set(dir, ask)
    if (!listings[dir]) setListings(dir, { entries: null, error: null })
    try {
      const { entries } = await props.list(dir)
      if (asked.get(dir) === ask) setListings(dir, { entries, error: null })
    } catch (error) {
      if (asked.get(dir) === ask) setListings(dir, 'error', messageOf(error))
    }
  }
  const toggle = (dir: string) => {
    const next = new Set(expanded())
    if (next.delete(dir)) return setExpanded(next)
    setExpanded(next.add(dir))
    if (!listings[dir]?.entries) void load(dir)
  }

  /** Lists every loaded folder again, parents first, forgetting folders that have gone. */
  const refresh = async () => {
    const run = ++refreshes
    const dirs = Object.keys(listings).sort((a, b) => depth(a) - depth(b))
    for (const dir of dirs) {
      if (run !== refreshes) return
      const parent = parentOf(dir)
      if (dir && !listings[parent]?.entries?.some((entry) => entry.dir && join(parent, entry.name) === dir)) {
        asked.delete(dir)
        setListings(dir, undefined)
        continue
      }
      await load(dir)
    }
  }
  props.ref?.({ refresh })

  /** Lists the root, then each folder left open whose parent still has it, parents first. */
  const restore = async () => {
    await load('')
    for (const dir of [...expanded()].sort((a, b) => depth(a) - depth(b))) {
      const parent = parentOf(dir)
      if (listings[parent]?.entries?.some((entry) => entry.dir && join(parent, entry.name) === dir)) await load(dir)
    }
  }
  void restore()

  let section!: HTMLElement
  const reveal = async (path: string) => {
    const parts = path.split('/').slice(0, -1)
    const dirs = parts.map((_, index) => parts.slice(0, index + 1).join('/'))
    setExpanded(new Set([...expanded(), ...dirs]))
    await Promise.all(dirs.filter((dir) => !listings[dir]?.entries).map(load))
    requestAnimationFrame(() => section.querySelector('.editor-tree-row[data-selected]')?.scrollIntoView?.({ block: 'nearest' }))
  }
  createEffect(on(() => props.reveal, (request) => request && void reveal(request.path)))

  const errors = () =>
    Object.entries(listings)
      .flatMap(([dir, listing]) => (listing?.error ? [{ dir, error: listing.error }] : []))
      .sort((a, b) => depth(a.dir) - depth(b.dir) || a.dir.localeCompare(b.dir))

  const Folder = (folder: { dir: string; depth: number }) => (
    <Show
      when={listings[folder.dir]?.entries}
      fallback={
        <Show when={!listings[folder.dir]?.error}>
          <div class="editor-tree-note" style={indent(folder.depth + 1)}><Spinner size={11} /></div>
        </Show>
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
      <For each={errors()}>
        {(failed) => (
          <div class="editor-tree-error">
            <Alert actions={<Button variant="quiet" onClick={() => void load(failed.dir)}>Retry</Button>}>
              {failed.dir || 'Worktree'}: {failed.error}
            </Alert>
          </div>
        )}
      </For>
      <Folder dir="" depth={0} />
    </section>
  )
}
