import type { Text } from '@codemirror/state'
import { createEffect, createSignal, onCleanup, Show } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { createDocumentPool, type CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { EmptyState, Label } from '@gouda/ui/kit.tsx'
import type { EditorFile, EditorListing, EditorSaved } from '../contract/editor.ts'
import type { LineMarkers } from '../contract/markers.ts'
import type { EditorApi } from './api.ts'
import { FileTree } from './FileTree.tsx'
import { lineMarkersEffect, lineMarkersExtension } from './line-markers.ts'
import './editor.css'

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const sha256 = async (text: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function EditorView(props: { api: EditorApi; worktreeId: string }) {
  const base = `/v1/worktrees/${props.worktreeId}/editor`
  const query = (path: string) => `?path=${encodeURIComponent(path)}`
  const pool = createDocumentPool()
  const [missing, setMissing] = createSignal(false)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [document, setDocument] = createSignal<CodeDocument | null>(null)
  const [failure, setFailure] = createSignal<string | null>(null)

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

  const open = async (path: string) => {
    setSelected(path)
    const pooled = pool.get(path)
    if (pooled) {
      setFailure(null)
      return setDocument(pooled)
    }
    try {
      const { text } = await props.api.get<EditorFile>(`${base}/read${query(path)}`)
      if (selected() !== path) return
      setFailure(null)
      setDocument(pool.open(path, { text, path, save: save(path) }))
    } catch (error) {
      if (selected() !== path) return
      setDocument(null)
      setFailure(message(error))
    }
  }

  return (
    <Show when={!missing()} fallback={<EmptyState icon="folder" title="Can't find this worktree's files" body="Its folder isn't where Gouda expects it." />}>
      <div class="editor">
        <div class="editor-sidebar">
          <div class="editor-sidebar-head"><Label>Files</Label></div>
          <FileTree list={list} selected={selected()} onOpen={(path) => void open(path)} />
        </div>
        <div class="editor-main">
          <Show
            when={document()}
            fallback={
              <Show when={failure()} fallback={<EmptyState icon="editor" title="No file open" body="Pick a file from the tree to edit it." />}>
                {(reason) => <EmptyState icon="alert" title={`Can't open ${selected()}`} body={reason()} />}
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
                <CodeEditor document={doc()} extensions={lineMarkersExtension} label={`Contents of ${doc().key}`} />
              </>
            )}
          </Show>
        </div>
      </div>
    </Show>
  )
}
