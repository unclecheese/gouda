import { listen } from '@tauri-apps/api/event'
import { onCleanup, onMount, Show } from 'solid-js'
import { GO_TO_FILE } from '@gouda/plugin-editor/client/commands.ts'
import { closeFocusedTab } from '@gouda/plugin-editor/client/session.ts'
import { Button, EmptyState, Spinner } from '@gouda/ui/kit.tsx'
import { useService } from './api/service.tsx'
import { AppProvider, useApp } from './state/app.tsx'
import { Shell } from './shell/Shell.tsx'
import { findInFiles } from './state/editor.ts'
import { closeSession, newSession } from './state/sessions.ts'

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

type Command = 'palette' | 'settings' | 'new-session' | 'close-session' | 'notes' | 'pull-request' | 'context' | 'editor' | 'database' | 'go-to-file' | 'find-in-files'

const KEYS: Record<string, Command> = { k: 'palette', ',': 'settings', t: 'new-session', w: 'close-session', '⇧d': 'notes', '⇧r': 'pull-request', '⇧x': 'context', '⇧e': 'editor', '⇧j': 'database', p: 'go-to-file', '⇧f': 'find-in-files' }

/** ⌘ shortcuts. In the app they arrive from the native menu; in a plain browser, from keydown. */
function Shortcuts() {
  const app = useApp()
  const run = (command: Command) => {
    if (document.querySelector('.g-overlay')) return
    if (command === 'palette') app.setUi('palette', { at: null })
    else if (command === 'settings') app.setUi('settingsOpen', true)
    else if (command === 'new-session') void newSession(app)
    else if (command === 'notes') app.setUi({ tool: 'notes', section: null })
    else if (command === 'context') app.setUi({ tool: 'context', section: null })
    else if (command === 'editor') app.setUi({ tool: 'editor', section: null })
    else if (command === 'find-in-files') findInFiles(app)
    else if (command === 'go-to-file') {
      const worktree = app.worktree()
      if (worktree && !worktree.archivedAt) app.setUi('palette', { at: GO_TO_FILE })
    }
    else if (command === 'pull-request') {
      const worktree = app.worktree()
      if (worktree && app.data.prs[worktree.id]) app.setUi({ tool: 'pr', section: null })
    }
    else if (command === 'database') {
      if (app.database(app.worktree()?.id)) app.setUi({ tool: 'database', section: null })
    }
    else if (command === 'close-session') {
      if (app.ui.tool === 'editor') closeFocusedTab()
      else if (app.ui.tool === 'agent') {
        const session = app.session()
        if (session) void closeSession(app, session.id)
      }
    }
  }
  const onKey = (event: KeyboardEvent) => {
    const command = event.metaKey ? KEYS[event.shiftKey ? `⇧${event.key.toLowerCase()}` : event.key] : undefined
    if (!command) return
    event.preventDefault()
    run(command)
  }
  let unlisten: (() => void) | undefined
  let disposed = false
  onMount(() => {
    if (!('__TAURI_INTERNALS__' in window)) return window.addEventListener('keydown', onKey)
    void listen<Command>('menu', (event) => run(event.payload)).then((off) => (disposed ? off() : (unlisten = off)))
  })
  onCleanup(() => {
    disposed = true
    unlisten?.()
    window.removeEventListener('keydown', onKey)
  })
  return null
}
