import { createResource, createSignal, For, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Label, Spinner } from '@gouda/ui/kit.tsx'
import type { ProjectSource, SourceConnection, SourceProviderInfo, SourceScope } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import './sources.css'

const keyOf = (source: ProjectSource) => `${source.connectionId}\n${source.scopeId}`

/**
 * The Sources section of Project settings: which teams and projects of each connection the project shows,
 * or for a source whose connection is one project, which connections. A project that picks none shows no
 * issues. It registers a save that sends the mapping only when it changed.
 */
export function SourcesSettings(props: { api: SourcesApi; projectId: string; register(save: () => Promise<boolean>): void }) {
  const path = `/v1/projects/${encodeURIComponent(props.projectId)}/sources`
  const [connections] = createResource(() => props.api.get<SourceConnection[]>('/v1/sources/connections'))
  const [providers] = createResource(() => props.api.get<SourceProviderInfo[]>('/v1/sources/providers').catch(() => []))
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
      <Show when={connections() && stored() && providers()} fallback={<Show when={!error()}><Spinner /></Show>}>
        <Show when={connections()!.length} fallback={<span class="g-field-hint">Connect Linear or Rollbar in Settings to show issues here.</span>}>
          <span class="g-field-hint">The Issues section shows only what's picked here.</span>
          <For each={connections()}>
            {(connection) => (
              <ConnectionScopes
                api={props.api}
                connection={connection}
                whole={!!providers()!.find((p) => p.id === connection.provider)?.wholeConnection}
                picked={picked()}
                onToggle={toggle}
              />
            )}
          </For>
        </Show>
      </Show>
    </section>
  )
}

/** A connection's teams and projects to pick from, or with `whole`, the connection itself as its one scope. */
function ConnectionScopes(props: { api: SourcesApi; connection: SourceConnection; whole: boolean; picked: Set<string>; onToggle(source: ProjectSource, on: boolean): void }) {
  const [scopes] = createResource(() => props.api.get<SourceScope[]>(`/v1/sources/connections/${encodeURIComponent(props.connection.id)}/scopes`))
  const pick = (scope: SourceScope, label: string) => {
    const source = { connectionId: props.connection.id, scopeId: scope.id }
    return (
      <label class="src-scope">
        <input type="checkbox" checked={props.picked.has(keyOf(source))} onChange={(e) => props.onToggle(source, e.currentTarget.checked)} />
        {label}
      </label>
    )
  }
  return (
    <div class="src-connection">
      <Show when={!props.whole}><span class="src-label">{props.connection.label}</span></Show>
      <Show when={!scopes.error} fallback={<span class="g-field-error">{props.whole ? `${props.connection.label}: ` : ''}{messageOf(scopes.error)}</span>}>
        <Show when={scopes()} fallback={<Spinner size={12} />}>
          <Show when={scopes()!.length} fallback={<span class="src-text">Nothing to pick in this workspace.</span>}>
            <div class="src-scopes">
              <Show when={props.whole} fallback={<For each={scopes()}>{(scope) => pick(scope, scope.label)}</For>}>
                {pick(scopes()![0]!, props.connection.label)}
              </Show>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  )
}
