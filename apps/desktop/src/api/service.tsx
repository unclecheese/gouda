import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { QuitConcerns } from '@gouda/protocol/quit.ts'
import { createContext, createSignal, onCleanup, onMount, useContext, type Accessor, type ParentProps } from 'solid-js'
import { createApiClient, type ApiClient, type Endpoint } from './client.ts'
import { confirmAction } from '../state/dialogs.ts'

export type ServiceStatus = 'connecting' | 'ready' | 'lost' | 'failed'

type ServiceValue = { client: Accessor<ApiClient | null>; status: Accessor<ServiceStatus>; failure?: Accessor<string | null>; retry?(): void }

const ServiceContext = createContext<ServiceValue>()

export function useApi(): ApiClient {
  const value = useContext(ServiceContext)
  const client = value?.client()
  if (!client) throw new Error('useApi() called before the service is ready')
  return client
}

export function useService(): ServiceValue {
  const value = useContext(ServiceContext)
  if (!value) throw new Error('useService() called outside ServiceProvider')
  return value
}

/** For tests and storybook-style harnesses: a provider with a client already in hand. */
export function StaticServiceProvider(props: ParentProps<{ client: ApiClient }>) {
  return (
    <ServiceContext.Provider value={{ client: () => props.client, status: () => 'ready' }}>
      {props.children}
    </ServiceContext.Provider>
  )
}

/** What quitting would stop, one line each, or null when it would stop nothing. */
function quitMessage({ sessions, runs, schedules }: QuitConcerns): string | null {
  const lines = [
    sessions.length && `${sessions.length === 1 ? 'A session is' : `${sessions.length} sessions are`} still working: ${sessions.join(', ')}.`,
    runs.length && `${runs.length === 1 ? 'A workflow run is' : `${runs.length} workflow runs are`} still going: ${runs.map((run) => run.name).join(', ')}.`,
    schedules && `${schedules === 1 ? 'A schedule is' : `${schedules} schedules are`} on, and won’t run while Gouda is quit.`,
  ].filter(Boolean)
  return lines.length ? lines.join('\n') : null
}

export function ServiceProvider(props: ParentProps) {
  const [client, setClient] = createSignal<(ApiClient & { close(): void }) | null>(null)
  const [status, setStatus] = createSignal<ServiceStatus>('connecting')
  const [failure, setFailure] = createSignal<string | null>(null)
  const fail = (message: string) => {
    client()?.close()
    setClient(null)
    setFailure(message)
    setStatus('failed')
  }
  const retry = () => {
    setFailure(null)
    setStatus('connecting')
    void invoke('retry_service')
  }

  const adopt = (endpoint: Endpoint) => {
    client()?.close()
    setClient(createApiClient(endpoint))
    setStatus('ready')
  }

  const unlisteners: Array<() => void> = []
  onCleanup(() => {
    for (const unlisten of unlisteners) unlisten()
    client()?.close()
  })
  onMount(async () => {
    // Outside Tauri (a plain browser during development), the endpoint comes from the URL.
    if (!('__TAURI_INTERNALS__' in window)) {
      const params = new URLSearchParams(location.search)
      const port = Number(params.get('port'))
      const token = params.get('token')
      if (port && token) adopt({ port, token })
      return
    }
    unlisteners.push(await listen<Endpoint>('service-ready', (event) => adopt(event.payload)))
    unlisteners.push(await listen('quit-requested', async () => {
      const concerns = await client()?.get<QuitConcerns>('/v1/quit-concerns').catch(() => null)
      const message = concerns && quitMessage(concerns)
      if (message) {
        // The menu bar's Quit can ask while the window is hidden, and the question needs the window to show on.
        await invoke('show_window')
        if (!(await confirmAction(message, { title: 'Quit Gouda?', okLabel: 'Quit', danger: true }))) return
      }
      await invoke('confirm_quit')
    }))
    unlisteners.push(await listen('service-lost', () => {
      client()?.close()
      setClient(null)
      setStatus('lost')
    }))
    unlisteners.push(await listen<string>('service-failed', (event) => fail(event.payload)))
    try {
      const endpoint = await invoke<Endpoint | null>('service_endpoint')
      if (endpoint && !client()) adopt(endpoint)
    } catch (error) {
      fail(String(error))
    }
  })

  return <ServiceContext.Provider value={{ client, status, failure, retry }}>{props.children}</ServiceContext.Provider>
}
