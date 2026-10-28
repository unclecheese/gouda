import { listen } from '@tauri-apps/api/event'
import { onCleanup, onMount, Show } from 'solid-js'
import { closeFocusedTab } from '@gouda/plugin-editor/client/session.ts'
import { Button, EmptyState, Spinner } from '@gouda/ui/kit.tsx'
import { useService } from './api/service.tsx'
import { AppProvider, useApp } from './state/app.tsx'
import { Shell } from './shell/Shell.tsx'
import { inTauri } from './state/dialogs.ts'
import { findInFiles } from './state/editor.ts'
import { runCommand } from './state/commands.ts'
import { projectPlace, shortcutCommand, shortcutOf, type Shortcut } from './state/shortcuts.ts'
import { LinkSync } from './state/links.ts'
import { NotificationSync } from './state/notifications.ts'
import { PreviewSync } from './state/preview.ts'
import { TraySync } from './state/tray.ts'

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
          <Show when={inTauri()}><TraySync /><NotificationSync /><PreviewSync /><LinkSync /></Show>
          <Shell />
        </AppProvider>
      )}
    </Show>
  )
}

/** ⌘ shortcuts. In the app they arrive from the native menu; in a plain browser, from keydown. */
function Shortcuts() {
  const app = useApp()
  const run = (shortcut: Shortcut) => {
    if (document.querySelector('.g-overlay')) return
    const place = projectPlace(shortcut)
    if (place != null) {
      const project = app.data.projects[place]
      if (project) app.setUi({ projectId: project.id, section: null })
    } else if (shortcut === 'palette') app.setUi('palette', { at: null })
    else if (shortcut === 'find-in-files') findInFiles(app)
    else if (shortcut === 'close-session' && app.tool() === 'editor') closeFocusedTab()
    else if (shortcut !== 'close-session' || app.tool() === 'agent') void runCommand(app, shortcutCommand(shortcut)!)
  }
  const onKey = (event: KeyboardEvent) => {
    const shortcut = shortcutOf(event)
    if (!shortcut) return
    event.preventDefault()
    run(shortcut)
  }
  let unlisten: (() => void) | undefined
  let disposed = false
  onMount(() => {
    if (!inTauri()) return window.addEventListener('keydown', onKey)
    void listen<Shortcut>('menu', (event) => run(event.payload)).then((off) => (disposed ? off() : (unlisten = off)))
  })
  onCleanup(() => {
    disposed = true
    unlisten?.()
    window.removeEventListener('keydown', onKey)
  })
  return null
}
