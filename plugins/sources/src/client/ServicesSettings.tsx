import { createResource, createSignal, For, onCleanup, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Badge, Button, ConfirmButton, Field, Spinner, TextInput } from '@gouda/ui/kit.tsx'
import type { SourceConnection, SourceProviderInfo } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import './sources.css'

type Fields = Record<string, string>

/** Settings' Services block: each source connection with its key's state, and a form to add one. */
export function ServicesSettings(props: { api: SourcesApi; onError(error: unknown): void }) {
  const [providers] = createResource(() => props.api.get<SourceProviderInfo[]>('/v1/sources/providers'))
  const [connections, { mutate, refetch }] = createResource(() => props.api.get<SourceConnection[]>('/v1/sources/connections'))
  const [adding, setAdding] = createSignal<SourceProviderInfo | null>(null)
  onCleanup(props.api.on('sources:connections', (next: SourceConnection[]) => mutate(next)))

  const put = (next: SourceConnection) => mutate((list) => {
    const rest = list ?? []
    return rest.some((c) => c.id === next.id) ? rest.map((c) => (c.id === next.id ? next : c)) : [...rest, next]
  })

  const add = async (provider: SourceProviderInfo, fields: Fields) => {
    put(await props.api.post<SourceConnection>('/v1/sources/connections', { provider: provider.id, fields }))
    setAdding(null)
  }

  return (
    <div class="src-settings">
      <Show when={providers() && connections()} fallback={<Spinner />}>
        <Show when={connections()!.length === 0 && !adding()}>
          <span class="src-text">Connect a service to work from its issues and errors.</span>
        </Show>
        <For each={connections()!.map((c) => c.id)}>
          {(id) => (
            <Show when={connections()!.find((c) => c.id === id)}>
              {(connection) => (
                <ConnectionRow
                  api={props.api}
                  connection={connection()}
                  provider={providers()!.find((p) => p.id === connection().provider)}
                  onChange={put}
                  onStale={() => void refetch()}
                  onRemove={() => mutate((list) => (list ?? []).filter((c) => c.id !== id))}
                  onError={props.onError}
                />
              )}
            </Show>
          )}
        </For>
        <Show
          when={adding()}
          fallback={
            <div class="src-row">
              <For each={providers()}>
                {(provider) => <Button variant="outline" icon="plus" onClick={() => setAdding(provider)}>Add {provider.label}</Button>}
              </For>
            </div>
          }
        >
          {(provider) => <KeyForm provider={provider()} submitLabel="Connect" onSubmit={(fields) => add(provider(), fields)} onCancel={() => setAdding(null)} />}
        </Show>
      </Show>
    </div>
  )
}

function ConnectionRow(props: {
  api: SourcesApi
  connection: SourceConnection
  provider: SourceProviderInfo | undefined
  onChange(connection: SourceConnection): void
  /** The test failed, which may have marked the connection. */
  onStale(): void
  onRemove(): void
  onError(error: unknown): void
}) {
  const [replacing, setReplacing] = createSignal(false)
  const [testing, setTesting] = createSignal(false)
  const [outcome, setOutcome] = createSignal<{ ok: boolean; text: string } | null>(null)
  const path = () => `/v1/sources/connections/${props.connection.id}`
  const needsAuth = () => props.connection.status === 'needs-auth'

  const test = async () => {
    setTesting(true)
    setOutcome(null)
    try {
      props.onChange(await props.api.post<SourceConnection>(`${path()}/test`))
      setOutcome({ ok: true, text: 'The key works.' })
    } catch (error) {
      setOutcome({ ok: false, text: messageOf(error) })
      props.onStale()
    } finally {
      setTesting(false)
    }
  }

  const replace = async (fields: Fields) => {
    props.onChange(await props.api.put<SourceConnection>(path(), { fields }))
    setReplacing(false)
    setOutcome(null)
  }

  const disconnect = async () => {
    try {
      await props.api.del(path())
      props.onRemove()
    } catch (error) {
      props.onError(error)
    }
  }

  return (
    <div class="src-connection" data-status={props.connection.status}>
      <div class="src-row">
        <span class="src-label">{props.connection.label}</span>
        <span class="src-text">{props.connection.account}</span>
        <Show when={needsAuth()}><Badge tone="warn">Needs a new key</Badge></Show>
        <Button variant="quiet" disabled={testing()} onClick={() => void test()}>Test</Button>
        <Button variant="quiet" disabled={!props.provider} onClick={() => setReplacing(true)}>Replace key</Button>
        <ConfirmButton variant="quiet" confirmLabel="Disconnect?" onConfirm={() => void disconnect()}>Disconnect</ConfirmButton>
      </div>
      <Show
        when={outcome()}
        fallback={<Show when={needsAuth()}><span class="g-field-error">{props.provider?.label ?? 'The service'} turned down this key. Replace it to reconnect.</span></Show>}
      >
        {(o) => <span class={o().ok ? 'src-text' : 'g-field-error'}>{o().text}</span>}
      </Show>
      <Show when={replacing() && props.provider}>
        {(provider) => <KeyForm provider={provider()} submitLabel="Save key" onSubmit={replace} onCancel={() => setReplacing(false)} />}
      </Show>
    </div>
  )
}

function KeyForm(props: { provider: SourceProviderInfo; submitLabel: string; onSubmit(fields: Fields): Promise<void>; onCancel(): void }) {
  const [values, setValues] = createSignal<Fields>({})
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)

  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await props.onSubmit(values())
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form class="src-form" onSubmit={(event) => void submit(event)}>
      <For each={props.provider.fields}>
        {(field, index) => (
          <Field label={field.label}>
            <TextInput
              type={field.secret ? 'password' : 'text'}
              placeholder={field.placeholder}
              autofocus={index() === 0}
              value={values()[field.id] ?? ''}
              onInput={(e) => setValues({ ...values(), [field.id]: e.currentTarget.value })}
            />
          </Field>
        )}
      </For>
      <Show when={error()} fallback={<span class="g-field-hint">{props.provider.hint}</span>}>
        <span class="g-field-error">{error()}</span>
      </Show>
      <div class="src-row">
        <Button type="submit" variant="filled" disabled={busy()}>{props.submitLabel}</Button>
        <Button variant="quiet" onClick={() => props.onCancel()}>Cancel</Button>
      </div>
    </form>
  )
}
