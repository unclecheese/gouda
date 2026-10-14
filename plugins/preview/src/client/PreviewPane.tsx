import { createEffect, createSignal, on, onCleanup, onMount, Show, type JSX } from 'solid-js'
import { IconButton } from '@gouda/ui/kit.tsx'
import type { PreviewAction, PreviewHost, PreviewRect, PreviewState } from '../contract.ts'
import { addressUrl } from './address.ts'
import './preview.css'

/** The renderer's floating UI. A preview is a native view drawn above the page, so it hides while one overlaps it. */
export const FLOATING = '.g-overlay, .g-context, .g-menu, .g-toast, .g-picker-pop, .g-palette, .project-menu, .setting-menu, [role="dialog"]'

const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

/**
 * A worktree's Preview tool: its page under an address bar with back, forward, reload and home. The page opens at
 * `home` whenever that changes, and keeps wherever it has browsed to while it doesn't.
 */
export function PreviewPane(props: {
  host: PreviewHost
  worktreeId: string
  home: string | null
  placeholder(): JSX.Element
  devtools?: boolean
  onOpenExternal(url: string): void
  onError(error: unknown): void
}) {
  const key = props.worktreeId
  const [state, setState] = createSignal<PreviewState | undefined>(props.host.state(key))
  const [opened, setOpened] = createSignal(state() != null)
  const [typed, setTyped] = createSignal<string | null>(null)
  const [refused, setRefused] = createSignal<string | null>(null)
  const [covered, setCovered] = createSignal(false)
  let page!: HTMLDivElement
  let placed: PreviewRect | null = null
  let frame = 0

  onCleanup(props.host.onState((next) => next.key === key && setState(next)))
  createEffect(on(() => state()?.url, () => setTyped(null), { defer: true }))

  const attempt = <T,>(call: Promise<T>) => call.catch((error) => {
    props.onError(error)
    return undefined
  })

  const sync = () => {
    frame = 0
    const rect = page.getBoundingClientRect()
    const next = { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    if (!placed || placed.x !== next.x || placed.y !== next.y || placed.width !== next.width || placed.height !== next.height) {
      placed = next
      void attempt(props.host.bounds(key, next, { width: window.innerWidth, height: window.innerHeight }))
    }
    setCovered([...document.querySelectorAll(FLOATING)].some((el) => overlaps(el.getBoundingClientRect(), rect)))
  }
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(sync)
  }

  let live = true
  onCleanup(() => (live = false))
  const settle = (url: string, ok: boolean | undefined) => {
    if (!live) return
    if (!ok) return void setRefused(url)
    placed = null
    sync()
    setOpened(true)
  }
  const navigate = async (url: string) => {
    setRefused(null)
    settle(url, (opened() && (await attempt(props.host.load(key, url)))) || (await attempt(props.host.open(key, url))))
  }

  createEffect(on(() => props.home, (home) => {
    if (!home) return
    setRefused(null)
    void attempt(props.host.open(key, home)).then((ok) => settle(home, ok))
  }))

  createEffect(() => {
    if (!opened()) return
    void attempt(covered() ? props.host.hide(key) : props.host.show(key))
  })

  onMount(() => {
    const resize = new ResizeObserver(schedule)
    resize.observe(page)
    const mutations = new MutationObserver(schedule)
    mutations.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('resize', schedule)
    onCleanup(() => {
      resize.disconnect()
      mutations.disconnect()
      window.removeEventListener('resize', schedule)
      cancelAnimationFrame(frame)
      void attempt(props.host.hide(key))
    })
  })

  const act = (action: PreviewAction) => void attempt(props.host.command(key, action))
  const go = () => {
    const text = typed() ?? (state()?.url || props.home || '')
    const url = addressUrl(text)
    if (url) void navigate(url)
    else setRefused(text.trim())
  }
  const onKeyDown = (event: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      go()
    } else if (event.key === 'Escape') {
      setTyped(null)
      event.currentTarget.blur()
    }
  }

  return (
    <div class="preview">
      <div class="preview-bar">
        <IconButton icon="chevron-left" title="Back" disabled={!state()?.canGoBack} onClick={() => act('back')} />
        <IconButton icon="chevron-right" title="Forward" disabled={!state()?.canGoForward} onClick={() => act('forward')} />
        <Show when={state()?.loading} fallback={<IconButton icon="refresh" title="Reload" disabled={!opened()} onClick={() => act('reload')} />}>
          <IconButton icon="x" title="Stop" onClick={() => act('stop')} />
        </Show>
        <IconButton icon="house" title="Dev server" disabled={!props.home} onClick={() => props.home && void navigate(props.home)} />
        <input
          class="g-input preview-address"
          aria-label="Address"
          placeholder="localhost:3000"
          spellcheck={false}
          autocomplete="off"
          value={typed() ?? (state()?.url || props.home || '')}
          onInput={(e) => setTyped(e.currentTarget.value)}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={onKeyDown}
        />
        <IconButton icon="external-link" title="Open in browser" disabled={!state()?.url} onClick={() => props.onOpenExternal(state()!.url)} />
        <Show when={props.devtools}>
          <IconButton icon="code" title="Developer tools" disabled={!opened()} onClick={() => act('devtools')} />
        </Show>
      </div>
      <Show when={refused() != null}>
        <div class="preview-refused" role="alert">
          {refused() ? `Gouda can’t preview “${refused()}”.` : 'Type an address to preview.'} It opens http and https addresses, other than Gouda’s own.
        </div>
      </Show>
      <div class="preview-page" ref={page}>
        <Show when={!opened()}>{props.placeholder()}</Show>
      </div>
    </div>
  )
}
