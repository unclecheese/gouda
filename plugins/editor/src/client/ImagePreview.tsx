import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { EmptyState } from '@gouda/ui/kit.tsx'
import type { EditorApi } from './api.ts'
import './image.css'

/** An image tab's body: the file's current bytes, fitted to the pane and read again whenever the window regains focus. */
export function ImagePreview(props: { api: EditorApi; worktreeId: string; path: string }) {
  const route = `/v1/worktrees/${props.worktreeId}/editor/image?path=${encodeURIComponent(props.path)}`
  const [source, setSource] = createSignal<string | null>(null)
  const [failed, setFailed] = createSignal(false)
  let shown: string | null = null
  let asked = 0

  const show = (url: string | null) => {
    if (shown) URL.revokeObjectURL(shown)
    shown = url
    setSource(url)
    setFailed(!url)
  }

  const load = async () => {
    const ask = ++asked
    const blob = await props.api.blob(route).catch(() => null)
    if (ask !== asked) return
    show(blob && URL.createObjectURL(blob))
  }

  onMount(() => {
    void load()
    window.addEventListener('focus', load)
    onCleanup(() => {
      asked++
      window.removeEventListener('focus', load)
      if (shown) URL.revokeObjectURL(shown)
    })
  })

  return (
    <>
      <div class="editor-head">
        <span class="editor-path" title={props.path}>{props.path}</span>
      </div>
      <div class="editor-image">
        <Show
          when={source()}
          fallback={failed()
            ? <EmptyState icon="alert" title="Unable to preview this image." />
            : <EmptyState icon="loader" title="Loading image…" />}
        >
          {(url) => <img src={url()} alt={props.path.slice(props.path.lastIndexOf('/') + 1)} onError={() => show(null)} />}
        </Show>
      </div>
    </>
  )
}
