import { createSignal, Match, Show, Switch } from 'solid-js'
import { Field, Label, SegmentedControl, TextInput } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { PreviewSettings as Settings, PreviewSource } from '../contract.ts'
import type { PreviewSettingsApi } from './api.ts'

/**
 * The Preview section of Project settings: where the project's previews open. It registers a save with the dialog,
 * which sends only the fields that changed and resolves false, keeping the dialog open, when the service refuses them.
 */
export function PreviewSettings(props: { api: PreviewSettingsApi; projectId: string; register(save: () => Promise<boolean>): void }) {
  const path = `/v1/projects/${props.projectId}/preview/settings`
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
      <Label>Preview</Label>
      <Show when={error()}><span class="g-field-error">{error()}</span></Show>
      <Show when={stored()}>
        <div class="g-field">
          <Label>Opens at</Label>
          <SegmentedControl<PreviewSource>
            options={[{ value: 'dev-server', label: 'dev server' }, { value: 'url', label: 'URL' }, { value: 'command', label: 'command' }]}
            value={value('source')}
            onChange={(next) => edit('source', next)}
          />
          <span class="g-field-hint">
            <Switch>
              <Match when={value('source') === 'dev-server'}>The dev server's URL, once it's running.</Match>
              <Match when={value('source') === 'url'}>The same address for every worktree.</Match>
              <Match when={value('source') === 'command'}>The first http or https URL the command prints.</Match>
            </Switch>
          </span>
        </div>
        <Switch>
          <Match when={value('source') === 'url'}>
            <Field label="Preview URL">
              <TextInput placeholder="http://localhost:8080" value={value('url')} onInput={(e) => edit('url', e.currentTarget.value)} />
            </Field>
          </Match>
          <Match when={value('source') === 'command'}>
            <Field label="URL command" hint="Runs in the worktree whenever its preview opens, and has 15 seconds to print the URL.">
              <TextInput placeholder="./scripts/preview-url.sh" value={value('command')} onInput={(e) => edit('command', e.currentTarget.value)} />
            </Field>
          </Match>
        </Switch>
      </Show>
    </section>
  )
}
