import type { Text } from '@codemirror/state'
import { EditorView as CodeMirrorView } from '@codemirror/view'
import { batch, createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from 'solid-js'
import { conflictResolver, conflictsOf, type ConflictBlock } from '@gouda/ui/code-editor/conflicts.ts'
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Alert, Button, Dialog, EmptyState, IconButton, PanelResize, Tabs } from '@gouda/ui/kit.tsx'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import type { EditorCreated, EditorEntryKind, EditorFile, EditorListing, EditorRename, EditorSaved } from '../contract/editor.ts'
import { imageType } from '../contract/image.ts'
import type { LineMarkers } from '../contract/markers.ts'
import type { EditorApi, EditorConflicts, EditorRequest } from './api.ts'
import { ConflictBar } from './ConflictBar.tsx'
import { DocumentPane } from './DocumentPane.tsx'
import { EditorActions } from './EditorActions.tsx'
import { EditorTabs } from './EditorTabs.tsx'
import { EditorTerminal } from './EditorTerminal.tsx'
import { FileTree, type FileTreeHandle, type RevealRequest, type Row } from './FileTree.tsx'
import { ImagePreview } from './ImagePreview.tsx'
import { lineMarkersEffect, lineMarkersExtension } from './line-markers.ts'
import { readEditorMode, writeEditorMode } from './mode.ts'
import { dropRecovery, dropRecoveryUnder, flushRecovery, keepRecovery, moveRecovery, recoveredText } from './recovery.ts'
import { documentsUnder, movedPath, parentOf, under } from './paths.ts'
import { onStale, reloadClean } from './reload.ts'
import { SearchPanel, type SearchPanelHandle } from './SearchPanel.tsx'
import { editorSession, onCloseTab } from './session.ts'
import { readStored, writeStored } from './storage.ts'
import { closeTab, closeTabsUnder, openTab, pinTab, readTabs, renameExpanded, renameTabs, writeTabs, type OpenTabs } from './tabs.ts'
import './editor.css'


const sha256 = async (text: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

type SidebarTab = 'files' | 'search'

const COLLAPSED_KEY = 'gouda.editor.sidebarCollapsed'

export function EditorView(props: {
  api: EditorApi
  worktreeId: string
  worktreePath: string
  onAddToMessage(reference: string): void
  onNotify(message: string): void
  /** A request from elsewhere in the app, handled once; `onRequestTaken` lets the caller drop it. */
  request?: EditorRequest | null
  onRequestTaken?(): void
  /** The worktree's conflicted files and what each side is called, while any are conflicted. */
  conflicts?: EditorConflicts | null
  /** Marks a conflicted file resolved, refusing with `conflict_markers` while it has some left unless `force`. */
  onMarkResolved?(path: string, force: boolean): Promise<void>
}) {
  const base = `/v1/worktrees/${props.worktreeId}/editor`
  const query = (path: string) => `?path=${encodeURIComponent(path)}`
  const { pool, viewStates, expanded } = editorSession(props.api, props.worktreeId)
  const [openFolders, setOpenFolders] = expanded
  const [missing, setMissing] = createSignal(false)
  const [tabs, setTabs] = createSignal<OpenTabs>(readTabs(props.worktreeId))
  const [documents, setDocuments] = createSignal<Record<string, CodeDocument>>(
    Object.fromEntries(tabs().files.flatMap((tab) => {
      const pooled = pool.get(tab.path)
      return pooled ? [[tab.path, pooled]] : []
    })),
  )
  const [failure, setFailure] = createSignal<{ path: string; reason: string } | null>(null)
  const [reveal, setReveal] = createSignal<RevealRequest | null>(null)
  // Why each open file couldn't be read from disk last time. It shows read-only until a read succeeds.
  const [unreadable, setUnreadable] = createSignal<Record<string, string>>({})
  // Files read from disk since this mount opened their tab. Any other file is read before it shows.
  const loaded = new Set<string>()
  const [sidebar, setSidebar] = createSignal<SidebarTab>('files')
  // Whether the sidebar is narrowed to a rail. A device preference, like the editor mode.
  const [collapsed, setCollapsed] = createSignal(readStored(COLLAPSED_KEY) === true)
  const collapse = (next: boolean) => {
    writeStored(COLLAPSED_KEY, next)
    setCollapsed(next)
  }
  const showSidebar = (tab: SidebarTab) => batch(() => {
    setSidebar(tab)
    collapse(false)
  })
  const [lineToReveal, setLineToReveal] = createSignal<{ path: string; line: number } | null>(null)
  let root!: HTMLDivElement
  let tree: FileTreeHandle | undefined
  let search: SearchPanelHandle | undefined

  const active = () => tabs().active
  const image = () => {
    const path = active()
    return path && imageType(path) ? path : null
  }
  const shownDocument = () => {
    const path = active()
    return path ? documents()[path] : undefined
  }

  const list = (dir: string) =>
    props.api.get<EditorListing>(`${base}/list${query(dir)}`).catch((error: unknown) => {
      if (error instanceof ApiError && error.code === 'worktree_missing') setMissing(true)
      throw error
    })
  const save = (path: string) => (text: string) => props.api.put<EditorSaved>(`${base}/file`, { path, content: text })
  const read = async (path: string) => (await props.api.get<EditorFile>(`${base}/read${query(path)}`)).text
  const readable = (path: string, reason: string | null) =>
    setUnreadable(({ [path]: _, ...rest }) => (reason === null ? rest : { ...rest, [path]: reason }))

  let markersAsked = 0
  const showMarkers = async (doc: CodeDocument, saved: Text) => {
    const ask = ++markersAsked
    const revision = await sha256(saved.sliceString(0, saved.length, doc.state.lineBreak))
    const answer = await props.api.get<LineMarkers>(`${base}/line-markers${query(doc.key)}&revision=${revision}`).catch(() => null)
    if (!answer || ask !== markersAsked || shownDocument() !== doc || doc.dirty() || !doc.state.doc.eq(saved)) return
    doc.dispatch({ effects: lineMarkersEffect(answer.revision === revision ? answer.markers : []) })
  }

  // A commit moves the uncommitted and pull request lines without touching the file.
  const [gitMoved, setGitMoved] = createSignal(0)

  // Markers belong to the text on disk, so they're asked for whenever the document is clean against a new saved text.
  createEffect(() => {
    const doc = shownDocument()
    if (!doc) return
    gitMoved()
    const saved = doc.saved()
    if (!doc.dirty() && !doc.saving()) void showMarkers(doc, saved)
  })

  const update = (next: OpenTabs) => {
    const open = new Set(next.files.map((tab) => tab.path))
    for (const path of loaded) if (!open.has(path)) loaded.delete(path)
    batch(() => {
      setDocuments((current) => Object.fromEntries(Object.entries(current).filter(([path]) => open.has(path))))
      setTabs(next)
    })
  }

  const load = async (path: string) => {
    if (loaded.has(path)) return
    try {
      const text = await read(path)
      if (!tabs().files.some((tab) => tab.path === path)) return
      let doc = pool.get(path)
      if (doc && !doc.dirty() && !doc.saving() && doc.text() !== text) doc.replace(text, { saved: true })
      if (!doc) {
        const recovered = recoveredText(props.worktreeId, path)
        doc = recovered === null || recovered === text
          ? pool.open(path, { text, path, save: save(path) })
          : pool.open(path, { text: recovered, saved: text, path, save: save(path) })
      }
      loaded.add(path)
      readable(path, null)
      setDocuments((current) => ({ ...current, [path]: doc }))
    } catch (error) {
      const doc = pool.get(path)
      if (!doc) return setFailure({ path, reason: messageOf(error) })
      readable(path, messageOf(error))
      setDocuments((current) => ({ ...current, [path]: doc }))
    }
  }

  // Clean files take what's on disk and a file that couldn't be read is tried again.
  const reload = () => {
    for (const doc of Object.values(documents())) {
      reloadClean(doc, () => read(doc.key)).then(
        () => readable(doc.key, null),
        (error: unknown) => readable(doc.key, messageOf(error)),
      )
    }
    const path = active()
    if (path && !image() && !documents()[path]) void load(path)
  }

  // Saves before closing, again for any edit made while it saved. A failed save keeps the tab, in front, saying why.
  const close = async (path: string) => {
    const doc = pool.get(path)
    try {
      do await doc?.flush()
      while (doc?.dirty() && !doc.held())
    } catch {
      return setTabs((current) => ({ ...current, active: path }))
    }
    update(closeTab(tabs(), path))
  }

  // A new file opens pinned with the cursor in it; the tree shows where it went.
  const create = async (kind: EditorEntryKind, path: string) => {
    await props.api.post<EditorCreated>(`${base}/${kind}`, { path })
    if (kind !== 'file') return
    setLineToReveal({ path, line: 1 })
    update(openTab(tabs(), path, false))
  }
  /** Holds off saving `docs` while `request` runs, so no save lands on a path it moves or deletes, and hands its answer to `done` before they save again. */
  const holding = async <T,>(docs: CodeDocument[], request: () => Promise<T>, done: (answer: T) => void) => {
    const resumes = docs.map((doc) => doc.pause())
    try {
      const answer = await request()
      done(answer)
      return answer
    } finally {
      for (const resume of resumes) resume()
    }
  }

  /** Saves what's unsaved under `path` and renames it, holding saves until it's done. Recovered text that's still held refuses it. */
  const rename = async (path: string, name: string) => {
    const docs = documentsUnder(pool, path)
    if (docs.some((doc) => doc.held())) throw new Error('Save or discard the recovered text first.')
    for (const doc of docs) {
      do await doc.flush()
      while (doc.dirty() && !doc.held())
    }
    const request = () => props.api.post<EditorCreated>(`${base}/rename`, { path, name } satisfies EditorRename)
    return (await holding(docs, request, ({ path: to }) => follow(docs, path, to))).path
  }
  /** Moves the tabs, documents, where the reader was, kept text and open folders under `path` to `to`. */
  const follow = (docs: CodeDocument[], path: string, to: string) => {
    const move = (from: string) => movedPath(from, path, to)
    const rekey = <T,>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).map(([key, value]) => [move(key), value]))
    for (const doc of docs) {
      const key = move(doc.key)
      pool.rename(doc.key, key, { path: key, save: save(key) })
    }
    for (const [key, state] of [...viewStates]) {
      if (!under(key, path)) continue
      viewStates.delete(key)
      viewStates.set(move(key), state)
    }
    moveRecovery(props.worktreeId, path, to)
    for (const key of [...loaded]) {
      loaded.delete(key)
      loaded.add(move(key))
    }
    batch(() => {
      setDocuments(rekey)
      setUnreadable(rekey)
      update(renameTabs(tabs(), path, to))
      setOpenFolders(renameExpanded(openFolders(), path, to))
    })
  }

  const askName = (kind: EditorEntryKind, dir: string) => {
    showSidebar('files')
    tree?.create(kind, dir)
  }

  // The row waiting for a yes before it goes to the Trash, with how many open files under it are unsaved.
  const [deleting, setDeleting] = createSignal<{ row: Row; unsaved: number } | null>(null)
  const [trashing, setTrashing] = createSignal(false)
  const [trashError, setTrashError] = createSignal<string | null>(null)
  const askDelete = (row: Row) => {
    const unsaved = documentsUnder(pool, row.path).filter((doc) => doc.dirty()).length
    batch(() => {
      setTrashError(null)
      setDeleting({ row, unsaved })
    })
  }
  // Nothing under the path saves while the Trash answers. A failure leaves its tabs and text as they were; after a success nothing under it saves again.
  const remove = (path: string) => holding(documentsUnder(pool, path), () => props.api.del(`${base}/entry${query(path)}`), () => {
    for (const doc of documentsUnder(pool, path)) pool.forget(doc.key)
    for (const key of viewStates.keys()) if (under(key, path)) viewStates.delete(key)
    for (const key of Object.keys(unreadable())) if (under(key, path)) readable(key, null)
    dropRecoveryUnder(props.worktreeId, path)
    setOpenFolders((open) => new Set([...open].filter((dir) => !under(dir, path))))
    update(closeTabsUnder(tabs(), path))
    void tree?.refresh()
  })
  const confirmDelete = async (path: string) => {
    setTrashing(true)
    try {
      await remove(path)
      setDeleting(null)
    } catch (error) {
      setTrashError(messageOf(error))
    } finally {
      setTrashing(false)
    }
  }
  const askRename = () => {
    const path = active()
    if (!path) return props.onNotify('Open a file to rename it.')
    showSidebar('files')
    tree?.rename(path)
  }

  const openAt = (path: string, line?: number) => {
    setLineToReveal(line === undefined ? null : { path, line })
    update(openTab(tabs(), path, true))
  }

  createEffect(on(active, (path) => path && !image() && void load(path)))

  const [mode, setMode] = createSignal(readEditorMode())
  // The file whose `$EDITOR` last exited, and its status, negative when a signal stopped it. It stays in the code editor until the reader asks again.
  const [quit, setQuit] = createSignal<{ path: string; code: number } | null>(null)
  const [editing, setEditing] = createSignal<string | null>(null)
  const wantsTerminal = createMemo(() => (mode() === 'terminal' && !image() && active() !== quit()?.path ? active() : null))
  const toggleMode = () => {
    const next = mode() === 'terminal' ? 'graphical' : 'terminal'
    writeEditorMode(next)
    batch(() => {
      setQuit(null)
      setMode(next)
    })
  }
  createEffect(on(active, () => setQuit(null), { defer: true }))
  // `$EDITOR` works on the file on disk, so unsaved text is saved before it starts, and the file is read again once it stops.
  createEffect(on(wantsTerminal, async (path) => {
    setEditing(null)
    const pending = path ? pool.get(path) : undefined
    await pending?.flush().catch(() => {})
    if (path && wantsTerminal() === path && !pending?.dirty()) setEditing(path)
  }))
  createEffect(on(editing, (_, previous) => {
    if (!previous) return
    loaded.delete(previous)
    void load(previous)
  }))
  createEffect(() => {
    const doc = shownDocument()
    const target = lineToReveal()
    if (!doc || doc.key !== target?.path) return
    setLineToReveal(null)
    doc.revealLine(target.line)
  })
  createEffect(on(() => props.request, (request) => {
    if (!request) return
    props.onRequestTaken?.()
    if ('open' in request) return openAt(request.open.path, request.open.line)
    if ('create' in request) return askName(request.create, parentOf(active() ?? ''))
    if ('delete' in request) {
      const path = active()
      return path ? askDelete({ path, dir: false }) : props.onNotify('Open a file to delete it.')
    }
    if ('rename' in request) return askRename()
    showSidebar('search')
    queueMicrotask(() => search?.show(request.find.query))
  }))
  createEffect(() => {
    const edited = shownDocument()
    if (edited?.dirty()) setTabs((current) => pinTab(current, edited.key))
  })
  createEffect(() => writeTabs(props.worktreeId, tabs()))
  createEffect(() => {
    for (const doc of Object.values(documents())) if (!doc.dirty()) dropRecovery(props.worktreeId, doc.key)
  })
  const conflicted = () => {
    const path = active()
    return path && props.conflicts?.paths.includes(path) ? props.conflicts : null
  }
  // The conflict blocks in the file on screen, as it's edited.
  const [blocks, setBlocks] = createSignal<readonly ConflictBlock[]>([])
  const watchBlocks = CodeMirrorView.updateListener.of((update) => setBlocks(conflictsOf(update.state)))
  const askClaude = (path: string, sides: EditorConflicts['sides']) =>
    props.onAddToMessage(`Resolve the merge conflicts in ${path} (ours: ${sides.ours}, theirs: ${sides.theirs})`)
  const recovery = CodeMirrorView.updateListener.of((update) => {
    const shown = shownDocument()
    if (update.docChanged && shown) keepRecovery(props.worktreeId, shown)
  })
  onMount(() => {
    onCleanup(onCloseTab(root, () => {
      const path = active()
      if (path) void close(path)
    }))
    onCleanup(onStale(props.api, props.worktreeId, () => batch(() => {
      void tree?.refresh()
      setGitMoved((n) => n + 1)
      reload()
    })))
    window.addEventListener('beforeunload', flushRecovery)
    onCleanup(() => {
      window.removeEventListener('beforeunload', flushRecovery)
      flushRecovery()
    })
  })

  return (
    <Show when={!missing()} fallback={<EmptyState icon="folder" title="Can't find this worktree's files" body="Its folder isn't where Gouda expects it." />}>
      <div class="editor" ref={root}>
        <div class="editor-sidebar" data-collapsed={collapsed() ? '' : undefined}>
          <Show
            when={!collapsed()}
            fallback={
              <div class="editor-rail">
                <IconButton icon="panel-left" size={14} title="Show sidebar" onClick={() => collapse(false)} />
                <IconButton icon="folder" size={14} title="Files" onClick={() => showSidebar('files')} />
                <IconButton icon="search" size={14} title="Search" onClick={() => showSidebar('search')} />
              </div>
            }
          >
            <div class="editor-sidebar-head">
              <Tabs label="Sidebar" tabs={[{ id: 'files', label: 'Files' }, { id: 'search', label: 'Search' }]} active={sidebar()} onChange={setSidebar} />
              <Show when={sidebar() === 'files'}>
                <IconButton icon="file-plus" size={14} title="New file" onClick={() => askName('file', '')} />
                <IconButton icon="folder-plus" size={14} title="New folder" onClick={() => askName('folder', '')} />
              </Show>
              <IconButton icon="panel-left" size={14} title="Hide sidebar" onClick={() => collapse(true)} />
            </div>
          </Show>
          <div class="editor-sidebar-panel" hidden={collapsed() || sidebar() !== 'files'}>
            <FileTree
              ref={(handle) => (tree = handle)}
              list={list}
              expanded={expanded}
              selected={active()}
              reveal={reveal()}
              onOpen={(path) => update(openTab(tabs(), path, true))}
              onPin={(path) => update(openTab(tabs(), path, false))}
              onCreate={create}
              onDelete={askDelete}
              onRename={rename}
            />
          </div>
          <div class="editor-sidebar-panel" hidden={collapsed() || sidebar() !== 'search'}>
            <SearchPanel ref={(handle) => (search = handle)} api={props.api} worktreeId={props.worktreeId} active={!collapsed() && sidebar() === 'search'} onOpen={openAt} />
          </div>
        </div>
        <Show when={!collapsed()}>
          <PanelResize id="editor-sidebar" label="Resize the sidebar" min={180} />
        </Show>
        <div class="editor-main">
          <Show when={tabs().files.length}>
            <EditorTabs
              tabs={tabs()}
              documents={documents()}
              onShow={(path) => update(openTab(tabs(), path, true))}
              onPin={(path) => update(pinTab(tabs(), path))}
              onClose={(path) => void close(path)}
            >
              <Show when={active()}>
                {(path) => (
                  <EditorActions
                    path={path()}
                    document={shownDocument()}
                    worktreePath={props.worktreePath}
                    onReveal={(path) => {
                      showSidebar('files')
                      setReveal({ path })
                    }}
                    onAddToMessage={props.onAddToMessage}
                    onNotify={props.onNotify}
                  >
                    <IconButton
                      icon="terminal"
                      title={'Edit in your terminal editor\nUses $EDITOR'}
                      aria-label="Edit in your terminal editor"
                      aria-pressed={mode() === 'terminal'}
                      active={mode() === 'terminal'}
                      size={13}
                      onClick={toggleMode}
                    />
                  </EditorActions>
                )}
              </Show>
            </EditorTabs>
          </Show>
          <Show when={quit()?.code}>
            {(code) => <div class="editor-alert"><Alert>{code() < 0 ? 'Your editor was stopped.' : `Your editor exited with status ${code()}.`}</Alert></div>}
          </Show>
          <Show when={image()} keyed>
            {(path) => <ImagePreview api={props.api} worktreeId={props.worktreeId} path={path} />}
          </Show>
          <Show
            when={editing()}
            keyed
            fallback={
              <Show
                when={shownDocument()}
                fallback={
                  <Show
                    when={failure()?.path === active() && failure()}
                    fallback={!image() && <EmptyState icon="editor" title="No file open" body="Pick a file from the tree to edit it." />}
                  >
                    {(failed) => <EmptyState icon="alert" title={`Can't open ${failed().path}`} body={failed().reason} />}
                  </Show>
                }
              >
                {(doc) => (
                  <DocumentPane
                    document={doc()}
                    unreadable={unreadable()[doc().key]}
                    extensions={[lineMarkersExtension, recovery, watchBlocks, conflicted() ? conflictResolver(conflicted()?.sides) : []]}
                    viewState={viewStates}
                  >
                    <Show when={conflicted()}>
                      {(conflict) => (
                        <ConflictBar
                          document={doc()}
                          blocks={blocks()}
                          sides={conflict().sides}
                          onAskClaude={() => askClaude(doc().key, conflict().sides)}
                          onMarkResolved={async (force) => props.onMarkResolved?.(doc().key, force)}
                        />
                      )}
                    </Show>
                  </DocumentPane>
                )}
              </Show>
            }
          >
            {(path) => <EditorTerminal api={props.api} worktreeId={props.worktreeId} path={path} onExit={(code) => setQuit({ path, code })} />}
          </Show>
        </div>
        <Show when={deleting()} keyed>
          {(asking) => (
            <Dialog
              title={`Move ${asking.row.path.slice(asking.row.path.lastIndexOf('/') + 1)} to the Trash?`}
              onClose={() => !trashing() && setDeleting(null)}
              footer={
                <>
                  <Button disabled={trashing()} onClick={() => setDeleting(null)}>Cancel</Button>
                  <Button variant="danger" icon="trash" disabled={trashing()} onClick={() => void confirmDelete(asking.row.path)}>Move to Trash</Button>
                </>
              }
            >
              <span class="editor-delete-path">{asking.row.path}</span>
              <Show when={asking.unsaved}>
                {(count) => <Alert tone="warn">{count() === 1 ? '1 open file has unsaved changes.' : `${count()} open files have unsaved changes.`}</Alert>}
              </Show>
              <Show when={trashError()}>{(error) => <Alert>{error()}</Alert>}</Show>
            </Dialog>
          )}
        </Show>
      </div>
    </Show>
  )
}
