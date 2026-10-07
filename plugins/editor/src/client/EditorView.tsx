import type { Text } from '@codemirror/state'
import { batch, createEffect, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { EmptyState, Icon, Tabs } from '@gouda/ui/kit.tsx'
import type { EditorFile, EditorListing, EditorSaved } from '../contract/editor.ts'
import { imageType } from '../contract/image.ts'
import type { LineMarkers } from '../contract/markers.ts'
import type { EditorApi, EditorRequest } from './api.ts'
import { EditorActions } from './EditorActions.tsx'
import { FileTree, type RevealRequest } from './FileTree.tsx'
import { ImagePreview } from './ImagePreview.tsx'
import { lineMarkersEffect, lineMarkersExtension } from './line-markers.ts'
import { SearchPanel } from './SearchPanel.tsx'
import { editorSession, onCloseTab } from './session.ts'
import { closeTab, openTab, pinTab, readTabs, writeTabs, type OpenTabs } from './tabs.ts'
import './editor.css'

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

const sha256 = async (text: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

type SidebarTab = 'files' | 'search'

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
  const { pool, viewStates } = editorSession(props.api, props.worktreeId)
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
  // Files read from disk since this mount opened their tab. Any other file is read before it shows.
  const loaded = new Set<string>()
  const [sidebar, setSidebar] = createSignal<SidebarTab>('files')
  const [lineToReveal, setLineToReveal] = createSignal<{ path: string; line: number } | null>(null)
  let root!: HTMLDivElement
  let searchPanel!: HTMLDivElement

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
      const { text } = await props.api.get<EditorFile>(`${base}/read${query(path)}`)
      if (!tabs().files.some((tab) => tab.path === path)) return
      let document = pool.get(path)
      if (document && !document.dirty() && !document.saving() && document.text() !== text) document.replace(text, { saved: true })
      document ??= pool.open(path, { text, path, save: save(path) })
      loaded.add(path)
      setDocuments((current) => ({ ...current, [path]: document }))
    } catch (error) {
      setFailure({ path, reason: message(error) })
    }
  }

  const close = async (path: string) => {
    const document = pool.get(path)
    try {
      await document?.flush()
    } catch {
      return setTabs((current) => ({ ...current, active: path }))
    }
    if (document?.dirty()) return
    update(closeTab(tabs(), path))
  }

  const openAt = (path: string, line?: number) => {
    setLineToReveal(line === undefined ? null : { path, line })
    update(openTab(tabs(), path, true))
  }

  createEffect(on(active, (path) => path && !image() && void load(path)))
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
    setSidebar('search')
    queueMicrotask(() => searchPanel.querySelector('input')?.focus())
  }))
  createEffect(() => {
    const edited = document()
    if (edited?.dirty()) setTabs((current) => pinTab(current, edited.key))
  })
  createEffect(() => writeTabs(props.worktreeId, tabs()))
  onMount(() => onCleanup(onCloseTab(root, () => {
    const path = active()
    if (path) void close(path)
  })))

  return (
    <Show when={!missing()} fallback={<EmptyState icon="folder" title="Can't find this worktree's files" body="Its folder isn't where Gouda expects it." />}>
      <div class="editor" ref={root}>
        <div class="editor-sidebar">
          <Tabs label="Sidebar" tabs={[{ id: 'files', label: 'Files' }, { id: 'search', label: 'Search' }]} active={sidebar()} onChange={setSidebar} />
          <div class="editor-sidebar-panel" hidden={sidebar() !== 'files'}>
            <FileTree
              list={list}
              selected={active()}
              reveal={reveal()}
              onOpen={(path) => update(openTab(tabs(), path, true))}
              onPin={(path) => update(openTab(tabs(), path, false))}
            />
          </div>
          <div class="editor-sidebar-panel" hidden={sidebar() !== 'search'} ref={searchPanel}>
            <SearchPanel api={props.api} worktreeId={props.worktreeId} active={sidebar() === 'search'} onOpen={openAt} />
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
                      setSidebar('files')
                      setReveal({ path })
                    }}
                    onAddToMessage={props.onAddToMessage}
                    onNotify={props.onNotify}
                  />
                )}
              </Show>
            </div>
          </Show>
          <Show when={image()} keyed>
            {(path) => <ImagePreview api={props.api} worktreeId={props.worktreeId} path={path} />}
          </Show>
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
                  <Show when={doc().error()} fallback={<span class="editor-state">{doc().saving() ? 'Saving…' : doc().dirty() ? 'Edited' : ''}</span>}>
                    {(error) => <span class="editor-state" data-error="" role="alert">Couldn't save: {error()}</span>}
                  </Show>
                </div>
                <CodeEditor document={doc()} extensions={lineMarkersExtension} label={`Contents of ${doc().key}`} viewState={viewStates} />
              </>
            )}
          </Show>
        </div>
      </div>
    </Show>
  )
}
