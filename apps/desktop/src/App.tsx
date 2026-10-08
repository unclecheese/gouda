import { listen } from '@tauri-apps/api/event'
import { onCleanup, onMount, Show } from 'solid-js'
import { OPEN_CONTEXT } from '@gouda/plugin-agents/client/commands.ts'
import { GO_TO_FILE } from '@gouda/plugin-editor/client/commands.ts'
import { OPEN_PULL_REQUEST } from '@gouda/plugin-github/client/commands.ts'
import { OPEN_NOTES } from '@gouda/plugin-notes/client/commands.ts'
import { closeFocusedTab } from '@gouda/plugin-editor/client/session.ts'
import { Button, EmptyState, Spinner } from '@gouda/ui/kit.tsx'
import { useService } from './api/service.tsx'
import { AppProvider, useApp } from './state/app.tsx'
import { Shell } from './shell/Shell.tsx'
import { findInFiles } from './state/editor.ts'
import { runCommand } from './state/commands.ts'

export function App() {
  const service = useService()
  const { client, status } = service
  const waiting = () => (
    <div style={{ height: '100vh', display: 'flex' }}>
    <Show
      when={status() === 'failed'}
      fallback={<EmptyState icon="loader" title={status() === 'lost' ? 'Restarting the Gouda service…' : 'Starting Gouda…'} body={<Spinner />} />}
    >
      <EmptyState
        icon="alert"
        title="Gouda's service won't start"
        body={service.failure?.()}
        action={<Button variant="filled" icon="refresh" onClick={() => service.retry?.()}>try again</Button>}
      />
    </Show>
    </div>
  )
  return (
    <Show when={client()} keyed fallback={waiting()}>
      {(api) => (
        <AppProvider api={api}>
          <Shortcuts />
          <Shell />
        </AppProvider>
      )}
    </Show>
  )
}

type Shortcut = 'palette' | 'settings' | 'new-session' | 'close-session' | 'notes' | 'pull-request' | 'context' | 'editor' | 'database' | 'go-to-file' | 'find-in-files'

const KEYS: Record<string, Shortcut> = { k: 'palette', ',': 'settings', t: 'new-session', w: 'close-session', '⇧d': 'notes', '⇧r': 'pull-request', '⇧x': 'context', '⇧e': 'editor', '⇧j': 'database', p: 'go-to-file', '⇧f': 'find-in-files' }

/** The palette action each shortcut runs, so a shortcut and its palette entry are one action. */
const COMMANDS: Record<Exclude<Shortcut, 'palette' | 'go-to-file' | 'find-in-files'>, string> = {
  settings: 'settings',
  'new-session': 'new-session',
  'close-session': 'close-session',
  notes: OPEN_NOTES,
  'pull-request': OPEN_PULL_REQUEST,
  context: OPEN_CONTEXT,
  editor: 'tool.editor',
  database: 'tool.database',
}

/** ⌘ shortcuts. In the app they arrive from the native menu; in a plain browser, from keydown. */
function Shortcuts() {
  const app = useApp()
  const run = (shortcut: Shortcut) => {
    if (document.querySelector('.g-overlay')) return
    if (shortcut === 'palette') app.setUi('palette', { at: null })
    else if (shortcut === 'find-in-files') findInFiles(app)
    else if (shortcut === 'go-to-file') {
      const worktree = app.worktree()
      if (worktree && !worktree.archivedAt) app.setUi('palette', { at: GO_TO_FILE })
    }
    else if (shortcut === 'close-session' && app.ui.tool === 'editor') closeFocusedTab()
    else if (shortcut !== 'close-session' || app.ui.tool === 'agent') void runCommand(app, COMMANDS[shortcut])
  }
  const onKey = (event: KeyboardEvent) => {
    const shortcut = event.metaKey ? KEYS[event.shiftKey ? `⇧${event.key.toLowerCase()}` : event.key] : undefined
    if (!shortcut) return
    event.preventDefault()
    run(shortcut)
  }
  let unlisten: (() => void) | undefined
  let disposed = false
  onMount(() => {
    if (!('__TAURI_INTERNALS__' in window)) return window.addEventListener('keydown', onKey)
    void listen<Shortcut>('menu', (event) => run(event.payload)).then((off) => (disposed ? off() : (unlisten = off)))
  })
  onCleanup(() => {
    disposed = true
    unlisten?.()
    window.removeEventListener('keydown', onKey)
  })
  return null
}
