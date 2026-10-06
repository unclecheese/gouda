import { onCleanup, onMount, Show } from 'solid-js'
import { EmptyState, Spinner } from '@gouda/ui/kit.tsx'
import { useService } from './api/service.tsx'
import { AppProvider, useApp } from './state/app.tsx'
import { Shell } from './shell/Shell.tsx'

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
    if (event.metaKey && event.key === ',') {
      event.preventDefault()
      app.setUi('settingsOpen', true)
    }
  }
  onMount(() => window.addEventListener('keydown', onKey))
  onCleanup(() => window.removeEventListener('keydown', onKey))
  return null
}
