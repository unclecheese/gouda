import { createSignal, Match, Show, Switch } from 'solid-js'
import { Field, Label, SegmentedControl, TextInput } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { DatabaseSchemaSource, DatabaseSettings as Settings } from '../contract.ts'
import type { DatabaseSettingsApi } from './api.ts'
import './database.css'

/**
 * The Database section of Project settings. It registers a save with the dialog, which sends only the
 * fields that changed and resolves false, keeping the dialog open, when the service refuses them. With `focus`, it
 * focuses the connection URL command once loaded, which scrolls the section into view.
 */
export function DatabaseSettings(props: { api: DatabaseSettingsApi; projectId: string; register(save: () => Promise<boolean>): void; focus?: boolean }) {
  const path = `/v1/projects/${props.projectId}/database/settings`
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
      <Label>Database</Label>
      <Show when={error()}><span class="g-field-error">{error()}</span></Show>
      <Show when={stored()}>
        <Field label="Connection URL command" hint="Leave blank to use DATABASE_URL from the worktree's .env or the environment.">
          <TextInput autofocus={props.focus} placeholder="./scripts/db-url.sh" value={value('urlCommand')} onInput={(e) => edit('urlCommand', e.currentTarget.value)} />
        </Field>
        <div class="g-field">
          <Label>Schema source</Label>
          <SegmentedControl<DatabaseSchemaSource>
            options={[{ value: 'live', label: 'live database' }, { value: 'script', label: 'script' }, { value: 'file', label: 'file' }]}
            value={value('schemaSource')}
            onChange={(next) => edit('schemaSource', next)}
          />
          <span class="g-field-hint">What Generate SQL sends Claude as the schema.</span>
        </div>
        <Switch>
          <Match when={value('schemaSource') === 'script'}>
            <Field label="Schema script" hint="Runs in the worktree. Its output is the schema.">
              <TextInput placeholder={'pg_dump --schema-only "$DATABASE_URL"'} value={value('schemaScript')} onInput={(e) => edit('schemaScript', e.currentTarget.value)} />
            </Field>
          </Match>
          <Match when={value('schemaSource') === 'file'}>
            <Field label="Schema file" hint="A path relative to the worktree's root.">
              <TextInput placeholder="db/schema.sql" value={value('schemaFile')} onInput={(e) => edit('schemaFile', e.currentTarget.value)} />
            </Field>
          </Match>
        </Switch>
        <Field label="Schema notes" hint="Anything the schema doesn't say, such as what a status column's numbers mean. Sent with the schema.">
          <textarea
            class="g-input database-notes"
            aria-label="Schema notes"
            rows={4}
            spellcheck={false}
            placeholder={'orders.status: 0 pending, 1 paid, 2 refunded'}
            value={value('schemaNotes')}
            onInput={(e) => edit('schemaNotes', e.currentTarget.value)}
          />
        </Field>
      </Show>
    </section>
  )
}
