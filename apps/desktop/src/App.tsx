import { onCleanup, onMount, Show } from 'solid-js'
import { EmptyState, Spinner } from '@gouda/ui/kit.tsx'
import { useService } from './api/service.tsx'
import { AppProvider, useApp } from './state/app.tsx'
import { Shell } from './shell/Shell.tsx'
import { closeSession, newSession } from './state/sessions.ts'

export function App() {
  const { client, status } = useService()
  return (
    <Show
      when={client()}
      keyed
      fallback={<EmptyState icon="loader" title={status() === 'lost' ? 'Restarting the Gouda service…' : 'Starting Gouda…'} body={<Spinner />} />}
    >
      {(api) => (
        <AppProvider api={api}>
          <Shortcuts />
          <Shell />
        </AppProvider>
      )}
    </Show>
  )
}

function Shortcuts() {
  const app = useApp()
  const onKey = (event: KeyboardEvent) => {
    if (!event.metaKey || document.querySelector('.g-overlay')) return
    if (event.key === ',') {
      event.preventDefault()
      app.setUi('settingsOpen', true)
    } else if (event.key === 't') {
      event.preventDefault()
      void newSession(app)
    } else if (event.key === 'w') {
      event.preventDefault()
      const session = app.session()
      if (session && app.ui.tool === 'agent') void closeSession(app, session.id)
    }
  }
  onMount(() => window.addEventListener('keydown', onKey))
  onCleanup(() => window.removeEventListener('keydown', onKey))
  return null
}
