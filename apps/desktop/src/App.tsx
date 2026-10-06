import { createResource, Show } from 'solid-js'
import type { Health } from '@gouda/protocol/health.ts'
import { useService } from './api/service.tsx'

export function App() {
  const { client, status } = useService()
  const [health] = createResource(client, (c) => c.get<Health>('/v1/health'))
  return (
    <div style={{ padding: '60px 24px', color: 'var(--muted)' }}>
      <Show when={health()} fallback={<span>service: {status()}</span>}>
        {(h) => <span>service ready · v{h().version} · {h().dataDir}</span>}
      </Show>
    </div>
  )
}
