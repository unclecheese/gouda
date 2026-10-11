import { createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { Dialog, Icon } from '@gouda/ui/kit.tsx'
import type { AgentToolImage } from '../contract/events.ts'
import { toolImage, type AgentsApi } from './api.ts'

/** A tool row's images as a strip of thumbnails, each opening full size on click. `title` is the row's. */
export function ToolImages(props: { api: Pick<AgentsApi, 'blob'>; images: AgentToolImage[]; title: string }) {
  return (
    <div class="tool-images">
      <For each={props.images}>
        {(image, index) => <ToolImage api={props.api} image={image} title={props.title} label={`Open image ${index() + 1} full size`} />}
      </For>
    </div>
  )
}

function ToolImage(props: { api: Pick<AgentsApi, 'blob'>; image: AgentToolImage; title: string; label: string }) {
  const [source, setSource] = createSignal<string | null>(null)
  const [failed, setFailed] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  let shown: string | null = null
  let gone = false

  onMount(() => {
    toolImage(props.api, props.image.id).then(
      (blob) => {
        if (gone) return
        shown = URL.createObjectURL(blob)
        setSource(shown)
      },
      () => setFailed(true),
    )
  })
  onCleanup(() => {
    gone = true
    if (shown) URL.revokeObjectURL(shown)
  })

  return (
    <Show when={source()} fallback={<span class="tool-image" data-failed={failed() ? '' : undefined} title={failed() ? 'Unable to load this image.' : undefined}><Icon name={failed() ? 'alert' : 'loader'} size={12} /></span>}>
      {(url) => (
        <>
          <button class="tool-image" type="button" aria-label={props.label} title={props.label} onClick={() => setOpen(true)}>
            <img src={url()} alt="" />
          </button>
          <Show when={open()}>
            <Dialog title={props.title} width={960} onClose={() => setOpen(false)}>
              <img class="tool-image-full" src={url()} alt={props.title} />
            </Dialog>
          </Show>
        </>
      )}
    </Show>
  )
}
