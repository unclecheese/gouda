import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show, type Signal } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import { Alert, Button, ContextMenu, Icon, InlineInput, Spinner, type ContextMenuItem } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { EditorEntry, EditorEntryKind, EditorListing } from '../contract/editor.ts'
import { movedPath, parentOf, under } from './paths.ts'

type Listing = { entries: EditorEntry[] | null; error: string | null }

/** Lets the Editor ask the tree to read its folders again, to ask for a new file or folder's name in `dir`, or to ask for a new name for `path`. */
export type FileTreeHandle = { refresh(): Promise<void>; create(kind: EditorEntryKind, dir: string): void; rename(path: string): void }

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)
const depth = (dir: string) => (dir ? dir.split('/').length : 0)
const indent = (depth: number) => ({ 'padding-left': `${10 + depth * 14}px` })
/** The folders above `path`, outermost first. */
const ancestors = (path: string) => {
  const parts = path.split('/').slice(0, -1)
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'))
}

/** Asks the tree to open the folders down to `path` and bring it into view. A new request object reveals again. */
export type RevealRequest = { path: string }

/** A row the tree shows: a file, or a folder when `dir`. */
export type Row = { path: string; dir: boolean }

/**
 * A worktree's files, each folder listed the first time it's opened. A click previews a file and a
 * double click pins it. A folder that fails to list keeps its last good listing and offers Retry.
 * `expanded` holds the open folders, so they outlive the tree.
 *
 * One row is selected: the file in front, or the row last clicked or moved to. It's the tree's one Tab
 * stop, the first row standing in while it isn't showing. The arrow keys move the selection and open
 * or close folders, Enter opens, F2 renames, and Delete or ⌘⌫ asks to delete.
 * Rows and the space under them have a menu, from a right click, the menu key or Shift+F10.
 */
export function FileTree(props: {
  list(dir: string): Promise<EditorListing>
  expanded: Signal<ReadonlySet<string>>
  selected: string | null
  reveal?: RevealRequest | null
  onOpen(path: string): void
  onPin(path: string): void
  /** Makes the file or folder. A rejection shows under the name being typed. */
  onCreate(kind: EditorEntryKind, path: string): Promise<void>
  /** Renames `path` to `name` in its folder, resolving to the new path. A rejection shows under the name being typed. */
  onRename(path: string, name: string): Promise<string>
  /** Asks to move the row to the Trash. */
  onDelete(row: Row): void
  ref?(tree: FileTreeHandle): void
}) {
  const [listings, setListings] = createStore<Record<string, Listing | undefined>>({})
  const [expanded, setExpanded] = props.expanded
  const [selection, setSelection] = createSignal<string | null>(null)
  const [menu, setMenu] = createSignal<{ x: number; y: number; items: ContextMenuItem[] } | null>(null)
  const [creating, setCreating] = createSignal<{ kind: EditorEntryKind; dir: string } | null>(null)
  const [renaming, setRenaming] = createSignal<string | null>(null)
  const rows = new Map<string, HTMLButtonElement>()
  const asked = new Map<string, number>()
  let refreshes = 0

  createEffect(on(() => props.selected, (path) => path && setSelection(path)))

  const load = async (dir: string) => {
    const ask = (asked.get(dir) ?? 0) + 1
    asked.set(dir, ask)
    if (!listings[dir]) setListings(dir, { entries: null, error: null })
    try {
      const { entries } = await props.list(dir)
      // Entries keep their rows by name, so a row with focus keeps it through a refresh.
      if (asked.get(dir) === ask) {
        batch(() => {
          setListings(dir, 'entries', reconcile(entries, { key: 'name' }))
          setListings(dir, 'error', null)
        })
      }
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
  /** Opens each of `dirs`, listing any not listed yet. */
  const open = async (dirs: string[]) => {
    setExpanded(new Set([...expanded(), ...dirs]))
    await Promise.all(dirs.filter((dir) => !listings[dir]?.entries).map(load))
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

  const create = (kind: EditorEntryKind, dir: string) => {
    setMenu(null)
    setCreating({ kind, dir })
    if (dir) void open([...ancestors(dir), dir])
  }
  const rename = (path: string) => {
    setMenu(null)
    setSelection(path)
    setRenaming(path)
    void open(ancestors(path))
  }
  props.ref?.({ refresh, create, rename })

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
    await open(ancestors(path))
    requestAnimationFrame(() => section.querySelector('.editor-tree-row[data-selected]')?.scrollIntoView?.({ block: 'nearest' }))
  }
  createEffect(on(() => props.reveal, (request) => request && void reveal(request.path)))

  const select = (path: string | undefined) => {
    if (!path) return
    setSelection(path)
    rows.get(path)?.focus()
  }
  const focusSelection = () => {
    const path = selection()
    const row = path ? rows.get(path) : undefined
    if (row) row.focus()
    else section.focus()
  }

  const commitNew = async (kind: EditorEntryKind, dir: string, name: string) => {
    const path = join(dir, name)
    await props.onCreate(kind, path)
    setCreating(null)
    await refresh()
    if (kind === 'file') return reveal(path)
    await open([...ancestors(path), path])
    select(path)
  }
  const cancelNew = (leaving: boolean) => {
    setCreating(null)
    if (!leaving) focusSelection()
  }

  /** Where the tree's open folders and listings were, they now are under the new name. */
  const commitRename = async (path: string, name: string) => {
    const inTree = section.contains(document.activeElement)
    if (name === path.slice(path.lastIndexOf('/') + 1)) {
      setRenaming(null)
      if (inTree) select(path)
      return
    }
    const to = await props.onRename(path, name)
    batch(() => {
      setRenaming(null)
      for (const dir of Object.keys(listings).filter((dir) => dir && under(dir, path))) {
        setListings(movedPath(dir, path, to), listings[dir])
        setListings(dir, undefined)
        asked.delete(dir)
      }
      setSelection(to)
    })
    await refresh()
    if (inTree) select(to)
  }
  const cancelRename = (leaving: boolean) => {
    setRenaming(null)
    if (!leaving) focusSelection()
  }

  /** The menu for a row, or for the root without one. */
  const menuItems = (row: Row | null): ContextMenuItem[] => {
    const dir = !row ? '' : row.dir ? row.path : parentOf(row.path)
    return [
      { label: 'New file…', onSelect: () => create('file', dir) },
      { label: 'New folder…', onSelect: () => create('folder', dir) },
      ...(row
        ? ['separator' as const, { label: 'Rename…', onSelect: () => rename(row.path) }, { label: 'Delete', danger: true, onSelect: () => props.onDelete(row) }]
        : []),
    ]
  }
  const showMenu = (row: Row | null, at: { x: number; y: number }) => setMenu({ ...at, items: menuItems(row) })
  /** Where a menu opened from the keyboard goes: under the row's name, or the tree's corner without a row. */
  const below = (path: string | null) => {
    const rect = (path ? rows.get(path) : section)?.getBoundingClientRect()
    return rect ? { x: rect.left + 24, y: path ? rect.bottom : rect.top + 8 } : { x: 0, y: 0 }
  }

  /** Every row showing, top to bottom. */
  const visible = (): Row[] => {
    const shown: Row[] = []
    const walk = (dir: string) => {
      for (const entry of listings[dir]?.entries ?? []) {
        const path = join(dir, entry.name)
        shown.push({ path, dir: entry.dir })
        if (entry.dir && expanded().has(path)) walk(path)
      }
    }
    walk('')
    return shown
  }

  const tabStop = createMemo(() => {
    const shown = visible()
    return shown.some((row) => row.path === selection()) ? selection() : (shown[0]?.path ?? null)
  })

  const onKeyDown = (event: KeyboardEvent) => {
    // The menu is portalled out of the tree, but its keys still bubble here.
    if (event.target instanceof HTMLInputElement || !section.contains(event.target as Node)) return
    const shown = visible()
    const at = shown.findIndex((row) => row.path === selection())
    const row = shown[at]
    const isOpen = !!row?.dir && expanded().has(row.path)
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) showMenu(row ?? null, below(row?.path ?? null))
    else if (event.key === 'ArrowDown') select(shown[at < 0 ? 0 : Math.min(at + 1, shown.length - 1)]?.path)
    else if (event.key === 'ArrowUp') select(shown[Math.max(at - 1, 0)]?.path)
    else if (event.key === 'Home') select(shown[0]?.path)
    else if (event.key === 'End') select(shown.at(-1)?.path)
    else if (event.key === 'ArrowRight' && row?.dir) {
      const child = shown[at + 1]?.path
      if (!isOpen) toggle(row.path)
      else if (child && parentOf(child) === row.path) select(child)
    } else if (event.key === 'ArrowLeft' && row) {
      if (isOpen) toggle(row.path)
      else select(parentOf(row.path))
    } else if (event.key === 'Enter' && row) {
      if (row.dir) toggle(row.path)
      else props.onOpen(row.path)
    } else if (event.key === 'F2' && row) rename(row.path)
    else if ((event.key === 'Delete' || (event.key === 'Backspace' && event.metaKey)) && row) props.onDelete(row)
    else return
    event.preventDefault()
  }

  const errors = () =>
    Object.entries(listings)
      .flatMap(([dir, listing]) => (listing?.error ? [{ dir, error: listing.error }] : []))
      .sort((a, b) => depth(a.dir) - depth(b.dir) || a.dir.localeCompare(b.dir))

  const NewEntry = (folder: { dir: string; depth: number }) => (
    <Show when={creating()?.dir === folder.dir && creating()} keyed>
      {(asking) => (
        <div class="editor-tree-row editor-tree-new" style={indent(folder.depth)}>
          <span class="editor-tree-chevron" />
          <Show when={asking.kind === 'folder'}><Icon name="folder" size={12} class="editor-tree-folder" /></Show>
          <InlineInput label={`New ${asking.kind} name`} onCommit={(name) => commitNew(asking.kind, asking.dir, name)} onCancel={cancelNew} />
        </div>
      )}
    </Show>
  )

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
        <>
          <NewEntry dir={folder.dir} depth={folder.depth} />
          <For each={entries()}>
            {(entry) => {
              const path = join(folder.dir, entry.name)
              const isOpen = () => expanded().has(path)
              let element!: HTMLButtonElement
              onCleanup(() => rows.get(path) === element && rows.delete(path))
              return (
                <>
                  <Show
                    when={renaming() !== path}
                    fallback={
                      <div class="editor-tree-row editor-tree-new" style={indent(folder.depth)}>
                        <span class="editor-tree-chevron" />
                        <Show when={entry.dir}><Icon name="folder" size={12} class="editor-tree-folder" /></Show>
                        <InlineInput label={`New name for ${entry.name}`} value={entry.name} onCommit={(name) => commitRename(path, name)} onCancel={cancelRename} />
                      </div>
                    }
                  >
                    <button
                      ref={(button) => rows.set(path, (element = button))}
                      type="button"
                      role="treeitem"
                      class="editor-tree-row"
                      style={indent(folder.depth)}
                      tabIndex={tabStop() === path ? 0 : -1}
                      data-selected={selection() === path ? '' : undefined}
                      aria-selected={selection() === path}
                      aria-level={folder.depth + 1}
                      aria-expanded={entry.dir ? isOpen() : undefined}
                      title={path}
                      onFocus={() => setSelection(path)}
                      onClick={() => {
                        setSelection(path)
                        if (entry.dir) toggle(path)
                        else props.onOpen(path)
                      }}
                      onDblClick={() => !entry.dir && props.onPin(path)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        setSelection(path)
                        // A menu key press reports no point, so the menu goes under the row.
                        showMenu({ path, dir: entry.dir }, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : below(path))
                      }}
                    >
                      <span class="editor-tree-chevron">
                        <Show when={entry.dir}><Icon name={isOpen() ? 'chevron-down' : 'chevron-right'} size={11} stroke={2.5} /></Show>
                      </span>
                      <Show when={entry.dir}><Icon name="folder" size={12} class="editor-tree-folder" /></Show>
                      <span class="editor-tree-name">{entry.name}</span>
                    </button>
                  </Show>
                  <Show when={entry.dir && isOpen()}><Folder dir={path} depth={folder.depth + 1} /></Show>
                </>
              )
            }}
          </For>
        </>
      )}
    </Show>
  )

  return (
    <section
      class="editor-tree"
      aria-label="Files"
      ref={section}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => {
        if (event.target instanceof HTMLInputElement || !section.contains(event.target as Node)) return
        event.preventDefault()
        showMenu(null, { x: event.clientX, y: event.clientY })
      }}
    >
      <For each={errors()}>
        {(failed) => (
          <div class="editor-tree-error">
            <Alert actions={<Button variant="quiet" onClick={() => void load(failed.dir)}>Retry</Button>}>
              {failed.dir || 'Worktree'}: {failed.error}
            </Alert>
          </div>
        )}
      </For>
      <div role="tree" aria-label="Files">
        <Folder dir="" depth={0} />
      </div>
      <Show when={menu()}>{(shown) => <ContextMenu x={shown().x} y={shown().y} items={shown().items} onClose={() => setMenu(null)} />}</Show>
    </section>
  )
}
