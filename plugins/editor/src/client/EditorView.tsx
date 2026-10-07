import { EditorState, type Text } from '@codemirror/state'
import { EditorView as CodeMirrorView } from '@codemirror/view'
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Alert, Button, EmptyState, Icon, IconButton, Tabs } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { EditorFile, EditorListing, EditorSaved } from '../contract/editor.ts'
import { imageType } from '../contract/image.ts'
import type { LineMarkers } from '../contract/markers.ts'
import type { EditorApi, EditorRequest } from './api.ts'
import { EditorActions } from './EditorActions.tsx'
import { EditorTerminal } from './EditorTerminal.tsx'
import { FileTree, type FileTreeHandle, type RevealRequest } from './FileTree.tsx'
import { ImagePreview } from './ImagePreview.tsx'
import { lineMarkersEffect, lineMarkersExtension } from './line-markers.ts'
import { readEditorMode, writeEditorMode } from './mode.ts'
import { dropRecovery, flushRecovery, keepRecovery, recoveredText } from './recovery.ts'
import { onTreeStale, reloadClean } from './reload.ts'
import { SearchPanel } from './SearchPanel.tsx'
import { editorSession, onCloseTab } from './session.ts'
import { readStored, writeStored } from './storage.ts'
import { closeTab, openTab, pinTab, readTabs, writeTabs, type OpenTabs } from './tabs.ts'
import './editor.css'

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const readOnly = [EditorState.readOnly.of(true), CodeMirrorView.editable.of(false)]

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
}) {
  const base = `/v1/worktrees/${props.worktreeId}/editor`
  const query = (path: string) => `?path=${encodeURIComponent(path)}`
  const { pool, viewStates, expanded } = editorSession(props.api, props.worktreeId)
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
  let searchPanel!: HTMLDivElement
  let tree: FileTreeHandle | undefined

  const active = () => tabs().active
  const image = () => {
    const path = active()
    return path && imageType(path) ? path : null
  }
  const document = () => {
    const path = active()
    return path ? documents()[path] : undefined
  }

  const list = (dir: string) =>
    props.api.get<EditorListing>(`${base}/list${query(dir)}`).catch((error: unknown) => {
      if ((error as { code?: string }).code === 'worktree_missing') setMissing(true)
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
    if (!answer || ask !== markersAsked || document() !== doc || doc.dirty() || !doc.state.doc.eq(saved)) return
    doc.dispatch({ effects: lineMarkersEffect(answer.revision === revision ? answer.markers : []) })
  }

  // A commit moves the uncommitted and pull request lines without touching the file.
  const [gitMoved, setGitMoved] = createSignal(0)
  onCleanup(props.api.on('git:status', (payload: { worktreeId: string }) => {
    if (payload.worktreeId === props.worktreeId) setGitMoved((n) => n + 1)
  }))

  // Markers belong to the text on disk, so they're asked for whenever the document is clean against a new saved text.
  createEffect(() => {
    const doc = document()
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
      let document = pool.get(path)
      if (document && !document.dirty() && !document.saving() && document.text() !== text) document.replace(text, { saved: true })
      if (!document) {
        const recovered = recoveredText(props.worktreeId, path)
        document = recovered === null || recovered === text
          ? pool.open(path, { text, path, save: save(path) })
          : pool.open(path, { text: recovered, saved: text, path, save: save(path) })
      }
      loaded.add(path)
      readable(path, null)
      setDocuments((current) => ({ ...current, [path]: document }))
    } catch (error) {
      const document = pool.get(path)
      if (!document) return setFailure({ path, reason: messageOf(error) })
      readable(path, messageOf(error))
      setDocuments((current) => ({ ...current, [path]: document }))
    }
  }

  // On focus, clean files take what's on disk and a file that couldn't be read is tried again.
  const reload = () => {
    for (const document of Object.values(documents())) {
      reloadClean(document, () => read(document.key)).then(
        () => readable(document.key, null),
        (error: unknown) => readable(document.key, messageOf(error)),
      )
    }
    const path = active()
    if (path && !image() && !documents()[path]) void load(path)
  }

  // Saves before closing, again for any edit made while it saved. A failed save keeps the tab, in front, saying why.
  const close = async (path: string) => {
    const document = pool.get(path)
    try {
      do await document?.flush()
      while (document?.dirty() && !document.held())
    } catch {
      return setTabs((current) => ({ ...current, active: path }))
    }
    update(closeTab(tabs(), path))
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
    const doc = document()
    const target = lineToReveal()
    if (!doc || doc.key !== target?.path) return
    setLineToReveal(null)
    doc.revealLine(target.line)
  })
  createEffect(on(() => props.request, (request) => {
    if (!request) return
    props.onRequestTaken?.()
    if ('open' in request) return openAt(request.open.path, request.open.line)
    showSidebar('search')
    queueMicrotask(() => searchPanel.querySelector('input')?.focus())
  }))
  createEffect(() => {
    const edited = document()
    if (edited?.dirty()) setTabs((current) => pinTab(current, edited.key))
  })
  createEffect(() => writeTabs(props.worktreeId, tabs()))
  createEffect(() => {
    for (const document of Object.values(documents())) if (!document.dirty()) dropRecovery(props.worktreeId, document.key)
  })
  const recovery = CodeMirrorView.updateListener.of((update) => {
    const shown = document()
    if (update.docChanged && shown) keepRecovery(props.worktreeId, shown)
  })
  onMount(() => {
    onCleanup(onCloseTab(root, () => {
      const path = active()
      if (path) void close(path)
    }))
    onCleanup(onTreeStale(props.api, props.worktreeId, () => void tree?.refresh()))
    window.addEventListener('focus', reload)
    window.addEventListener('beforeunload', flushRecovery)
    onCleanup(() => {
      window.removeEventListener('focus', reload)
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
            />
          </div>
          <div class="editor-sidebar-panel" hidden={collapsed() || sidebar() !== 'search'} ref={searchPanel}>
            <SearchPanel api={props.api} worktreeId={props.worktreeId} active={!collapsed() && sidebar() === 'search'} onOpen={openAt} />
          </div>
        </div>
        <div class="editor-main">
          <Show when={tabs().files.length}>
            <div class="tabstrip editor-tabs" role="tablist" aria-label="Open files">
              <For each={tabs().files}>
                {(tab) => (
                  <div
                    class="tab"
                    role="tab"
                    aria-label={basename(tab.path)}
                    aria-selected={active() === tab.path}
                    data-active={active() === tab.path ? '' : undefined}
                    data-preview={tab.ephemeral ? '' : undefined}
                    title={tab.path}
                    onClick={() => update(openTab(tabs(), tab.path, true))}
                    onDblClick={() => update(pinTab(tabs(), tab.path))}
                    onAuxClick={(e) => e.button === 1 && void close(tab.path)}
                  >
                    <span class="tab-name">{basename(tab.path)}</span>
                    <Show when={documents()[tab.path]?.dirty()}>
                      <span class="tab-dot" data-state="dirty" role="img" aria-label="Unsaved changes" />
                    </Show>
                    <button
                      type="button"
                      class="tab-close"
                      aria-label={`Close ${basename(tab.path)}`}
                      title="Close (⌘W)"
                      onClick={(e) => { e.stopPropagation(); void close(tab.path) }}
                    >
                      <Icon name="x" size={10} stroke={2.4} />
                    </button>
                  </div>
                )}
              </For>
              <Show when={active()}>
                {(path) => (
                  <EditorActions
                    path={path()}
                    document={document()}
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
            </div>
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
                when={document()}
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
                  <>
                    <div class="editor-head">
                      <span class="editor-path" title={doc().key}>{doc().key}</span>
                      <Show when={doc().error()} fallback={
                        <Show when={unreadable()[doc().key]} fallback={<span class="editor-state">{doc().saving() ? 'Saving…' : doc().dirty() ? 'Edited' : ''}</span>}>
                          {(reason) => <span class="editor-state" data-error="" role="status">Read-only: {reason()}</span>}
                        </Show>
                      }>
                        {(error) => <span class="editor-state" data-error="" role="alert">Couldn't save: {error()}</span>}
                      </Show>
                    </div>
                    <Show when={doc().held()}>
                      <div class="editor-recovered">
                        <Alert
                          tone="warn"
                          actions={<>
                            <Button onClick={() => void doc().save().catch(() => {})}>Save</Button>
                            <Button variant="quiet" onClick={() => doc().revert()}>Discard</Button>
                          </>}
                        >
                          Unsaved changes from before Gouda closed. They aren't on disk until you save them.
                        </Alert>
                      </div>
                    </Show>
                    <CodeEditor
                      document={doc()}
                      extensions={[lineMarkersExtension, recovery, unreadable()[doc().key] ? readOnly : []]}
                      label={`Contents of ${doc().key}`}
                      viewState={viewStates}
                    />
                  </>
                )}
              </Show>
            }
          >
            {(path) => <EditorTerminal api={props.api} worktreeId={props.worktreeId} path={path} onExit={(code) => setQuit({ path, code })} />}
          </Show>
        </div>
      </div>
    </Show>
  )
}
