import { createResource, createSignal, For, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Label, Spinner } from '@gouda/ui/kit.tsx'
import type { ProjectSource, SourceConnection, SourceScope } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import './sources.css'

const keyOf = (source: ProjectSource) => `${source.connectionId}\n${source.scopeId}`

/**
 * The Sources section of Project settings: which teams and projects of each connection the project shows.
 * A project that picks none shows no issues. It registers a save that sends the mapping only when it changed.
 */
export function SourcesSettings(props: { api: SourcesApi; projectId: string; register(save: () => Promise<boolean>): void }) {
  const path = `/v1/projects/${encodeURIComponent(props.projectId)}/sources`
  const [connections] = createResource(() => props.api.get<SourceConnection[]>('/v1/sources/connections'))
  const [stored, setStored] = createSignal<ProjectSource[] | null>(null)
  const [picked, setPicked] = createSignal<Set<string>>(new Set())
  const [error, setError] = createSignal<string | null>(null)
  props.api.get<ProjectSource[]>(path).then((sources) => {
    setStored(sources)
    setPicked(new Set(sources.map(keyOf)))
  }, (e) => setError(messageOf(e)))

  const toggle = (source: ProjectSource, on: boolean) => {
    const next = new Set(picked())
    if (on) next.add(keyOf(source))
    else next.delete(keyOf(source))
    setPicked(next)
    setError(null)
  }

  props.register(async () => {
    const current = stored()
    if (!current) return true
    const was = new Set(current.map(keyOf))
    if (was.size === picked().size && [...was].every((key) => picked().has(key))) return true
    const sources = [...picked()].map((key) => {
      const [connectionId, scopeId] = key.split('\n') as [string, string]
      return { connectionId, scopeId }
    })
    try {
      setStored(await props.api.put<ProjectSource[]>(path, { sources }))
      return true
    } catch (e) {
      setError(messageOf(e))
      return false
    }
  })

  return (
    <section class="src-mapping">
      <Label>Sources</Label>
      <Show when={error()}><span class="g-field-error">{error()}</span></Show>
      <Show when={connections() && stored()} fallback={<Show when={!error()}><Spinner /></Show>}>
        <Show when={connections()!.length} fallback={<span class="g-field-hint">Connect Linear in Settings to show its issues here.</span>}>
          <span class="g-field-hint">The Issues section shows only what's picked here.</span>
          <For each={connections()}>
            {(connection) => <ConnectionScopes api={props.api} connection={connection} picked={picked()} onToggle={toggle} />}
          </For>
        </Show>
      </Show>
    </section>
  )
}

function ConnectionScopes(props: { api: SourcesApi; connection: SourceConnection; picked: Set<string>; onToggle(source: ProjectSource, on: boolean): void }) {
  const [scopes] = createResource(() => props.api.get<SourceScope[]>(`/v1/sources/connections/${encodeURIComponent(props.connection.id)}/scopes`))
  return (
    <div class="src-connection">
      <span class="src-label">{props.connection.label}</span>
      <Show when={!scopes.error} fallback={<span class="g-field-error">{messageOf(scopes.error)}</span>}>
        <Show when={scopes()} fallback={<Spinner size={12} />}>
          <Show when={scopes()!.length} fallback={<span class="src-text">Nothing to pick in this workspace.</span>}>
            <div class="src-scopes">
              <For each={scopes()}>
                {(scope) => {
                  const source = { connectionId: props.connection.id, scopeId: scope.id }
                  return (
                    <label class="src-scope">
                      <input type="checkbox" checked={props.picked.has(keyOf(source))} onChange={(e) => props.onToggle(source, e.currentTarget.checked)} />
                      {scope.label}
                    </label>
                  )
                }}
              </For>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  )
}
