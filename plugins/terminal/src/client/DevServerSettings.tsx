import { createSignal, Match, Show, Switch } from 'solid-js'
import { Field, Label, SegmentedControl, TextInput } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import { MAX_READY_TIMEOUT_SECONDS, MIN_READY_TIMEOUT_SECONDS, type DevServerSettings as Settings, type DevServerUrlMode } from '../contract.ts'
import type { DevServerSettingsApi } from './api.ts'

/**
 * The Dev server section of Project settings. It registers a save with the dialog, which sends only the fields
 * that changed and resolves false, keeping the dialog open, when the service refuses them.
 */
export function DevServerSettings(props: { api: DevServerSettingsApi; projectId: string; register(save: () => Promise<boolean>): void }) {
  const path = `/v1/projects/${props.projectId}/dev-server/settings`
  const [stored, setStored] = createSignal<Settings | null>(null)
  const [edits, setEdits] = createSignal<Partial<Settings>>({})
  const [error, setError] = createSignal<string | null>(null)
  props.api.get<Settings>(path).then(setStored, (e) => setError(messageOf(e)))

  const value = <K extends keyof Settings>(key: K): Settings[K] => (edits()[key] ?? stored()![key]) as Settings[K]
  const edit = <K extends keyof Settings>(key: K, next: Settings[K]) => {
    setEdits((current) => ({ ...current, [key]: next }))
    setError(null)
  }

  props.register(async () => {
    const current = stored()
    if (!current) return true
    const changed = Object.fromEntries(Object.entries(edits()).filter(([key, next]) => current[key as keyof Settings] !== next))
    if (!Object.keys(changed).length) return true
    try {
      setStored(await props.api.patch<Settings>(path, changed))
      setEdits({})
      return true
    } catch (e) {
      setError(messageOf(e))
      return false
    }
  })

  return (
    <section style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
      <Label>Dev server</Label>
      <Show when={error()}><span class="g-field-error">{error()}</span></Show>
      <Show when={stored()}>
        <Field
          label="Command"
          hint={<>Runs in the worktree with its own port in <code>PORT</code>, <code>GOUDA_DEV_PORT</code> and <code>{'{port}'}</code>. If your server ignores <code>PORT</code>, pass it on, as in Vite's <code>--port {'{port}'} --strictPort</code>.</>}
        >
          <TextInput placeholder="pnpm dev" value={value('command')} onInput={(e) => edit('command', e.currentTarget.value)} />
        </Field>
        <div class="g-field">
          <Label>URL</Label>
          <SegmentedControl<DevServerUrlMode>
            options={[
              { value: 'port', label: 'its port' },
              { value: 'detect', label: 'from its output' },
              { value: 'fixed', label: 'fixed' },
              { value: 'command', label: 'a command' },
            ]}
            value={value('urlMode')}
            onChange={(next) => edit('urlMode', next)}
          />
          <span class="g-field-hint">
            <Switch>
              <Match when={value('urlMode') === 'port'}>http://127.0.0.1 on the worktree's port.</Match>
              <Match when={value('urlMode') === 'detect'}>The first localhost URL the server prints.</Match>
              <Match when={value('urlMode') === 'fixed'}>The same URL for every worktree.</Match>
              <Match when={value('urlMode') === 'command'}>What a command prints, worked out for each worktree.</Match>
            </Switch>
          </span>
        </div>
        <Switch>
          <Match when={value('urlMode') === 'port'}>
            <Field label="Path" hint="Added after the port. Leave blank for the root.">
              <TextInput placeholder="/" value={value('url')} onInput={(e) => edit('url', e.currentTarget.value)} />
            </Field>
          </Match>
          <Match when={value('urlMode') === 'fixed'}>
            <Field label="Fixed URL">
              <TextInput placeholder="http://localhost:3000" value={value('url')} onInput={(e) => edit('url', e.currentTarget.value)} />
            </Field>
          </Match>
          <Match when={value('urlMode') === 'command'}>
            <Field
              label="URL command"
              hint={<>Runs in the worktree with the server's port in <code>PORT</code>, <code>GOUDA_DEV_PORT</code> and <code>{'{port}'}</code>. The last line it prints is the URL. Until it prints one, it runs again every second.</>}
            >
              <TextInput placeholder="echo https://$(basename $PWD).app.test" value={value('urlCommand')} onInput={(e) => edit('urlCommand', e.currentTarget.value)} />
            </Field>
          </Match>
        </Switch>
        <Field label="Ready path" hint="Gouda calls the server ready once this answers with anything below 500.">
          <TextInput placeholder="/" value={value('readyPath')} onInput={(e) => edit('readyPath', e.currentTarget.value)} />
        </Field>
        <Field label="Ready timeout" hint="Seconds to wait for it to answer.">
          <TextInput
            type="number"
            min={MIN_READY_TIMEOUT_SECONDS}
            max={MAX_READY_TIMEOUT_SECONDS}
            value={value('readyTimeoutSeconds')}
            onInput={(e) => edit('readyTimeoutSeconds', e.currentTarget.valueAsNumber)}
          />
        </Field>
      </Show>
    </section>
  )
}
