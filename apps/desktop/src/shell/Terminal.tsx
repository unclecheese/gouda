import { createSignal, onCleanup, Show } from 'solid-js'
import { TerminalView } from '@gouda/plugin-terminal/client/TerminalView.tsx'
import { IconButton } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { openedTerminal } from '../state/terminals.ts'

const DEFAULT_HEIGHT = 280
const MIN_HEIGHT = 120
/** How much of the main panel the tool above keeps, however tall the terminal is dragged. */
const TOOL_ROOM = 160
const KEY_STEP = 24

/** The worktree's terminals, in a panel under the tool on screen that drags taller or shorter by its top edge. */
export function TerminalPanel() {
  const app = useApp()
  let panel!: HTMLElement
  const [dragged, setDragged] = createSignal<number | null>(null)
  const height = () => dragged() ?? app.ui.terminalHeight ?? DEFAULT_HEIGHT
  const clamp = (value: number) => {
    const room = (panel.parentElement?.getBoundingClientRect().height ?? 0) - TOOL_ROOM
    return Math.round(Math.max(MIN_HEIGHT, room > MIN_HEIGHT ? Math.min(value, room) : value))
  }
  const hide = () => app.setUi('terminalOpen', false)

  let stopDrag: (() => void) | undefined
  onCleanup(() => stopDrag?.())
  const startDrag = (event: MouseEvent) => {
    event.preventDefault()
    const from = event.clientY
    const start = panel.getBoundingClientRect().height
    const heightAt = (y: number) => clamp(start + from - y)
    const move = (moved: MouseEvent) => setDragged(heightAt(moved.clientY))
    const up = (released: MouseEvent) => {
      stopDrag?.()
      app.setUi('terminalHeight', heightAt(released.clientY))
    }
    stopDrag = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      setDragged(null)
      stopDrag = undefined
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const onHandleKey = (event: KeyboardEvent) => {
    const by = event.key === 'ArrowUp' ? KEY_STEP : event.key === 'ArrowDown' ? -KEY_STEP : 0
    if (!by) return
    event.preventDefault()
    app.setUi('terminalHeight', clamp(height() + by))
  }

  return (
    <Show when={app.worktree()}>
      {(worktree) => (
        <section class="terminal-panel" aria-label="Terminal" ref={panel} style={{ height: `${height()}px` }}>
          <div
            class="terminal-panel-resize"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize terminal"
            aria-valuenow={height()}
            tabIndex={0}
            onMouseDown={startDrag}
            onKeyDown={onHandleKey}
          />
          <TerminalView
            api={app.api}
            worktreeId={worktree().id}
            onError={app.fail}
            showId={openedTerminal()}
            autoStart
            onEmpty={hide}
            actions={<IconButton icon="chevron-down" title="Hide terminal" size={14} onClick={hide} />}
          />
        </section>
      )}
    </Show>
  )
}
