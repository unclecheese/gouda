import { createSignal, For, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Field, Spinner, TextInput } from '@gouda/ui/kit.tsx'
import type { StackMeasureSettings as Settings } from '../../contract.ts'
import type { StacksApi } from './api.ts'
import './stacks.css'

type BadgeChoice = { id: string; label: string; linkKind: string }

/**
 * The Stacks page of Project settings: the command Measure across the stack runs on each branch, and the badge whose
 * link it runs against. It registers a save with the dialog, which resolves false when the service refuses it.
 */
export function StackMeasureSettings(props: { api: StacksApi; projectId: string; register(save: () => Promise<boolean>): void }) {
  const path = `/v1/projects/${props.projectId}/stack-measure`
  const [stored, setStored] = createSignal<Settings | null>(null)
  const [draft, setDraft] = createSignal<Settings | null>(null)
  const [badges, setBadges] = createSignal<BadgeChoice[]>([])
  const [error, setError] = createSignal<string | null>(null)
  const load = (saved: Settings) => {
    setStored(saved)
    setDraft(saved)
  }
  props.api.get<Settings>(path).then(load, (e) => setError(messageOf(e)))
  props.api.get<{ badges: BadgeChoice[] }>(`/v1/projects/${props.projectId}/badges`).then((r) => setBadges(r.badges.filter((badge) => badge.linkKind !== 'none')), () => {})

  props.register(async () => {
    const next = draft()
    if (!next || JSON.stringify(next) === JSON.stringify(stored())) return true
    try {
      load(await props.api.put<Settings>(path, next))
      return true
    } catch (e) {
      setError(messageOf(e))
      return false
    }
  })

  const edit = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setDraft((now) => (now ? { ...now, [key]: value } : now))
    setError(null)
  }

  return (
    <section class="measure-settings">
      <Show when={error()}><span class="g-field-error" role="alert">{error()}</span></Show>
      <Show when={draft()} fallback={<Show when={!error()}><Spinner /></Show>}>
        {(settings) => (
          <>
            <Field label="Measure command" hint={<>Runs once per sample in the stack’s top worktree. The last number it prints is the sample. It can use <code>{'{branch}'}</code>, <code>{'{pr_number}'}</code>, <code>{'{pr_url}'}</code> and <code>{'{url}'}</code>, and gets them as <code>GOUDA_BRANCH</code> and so on.</>}>
              <textarea
                class="g-input measure-command-input"
                aria-label="Measure command"
                rows={3}
                spellcheck={false}
                placeholder="curl -s -o /dev/null -w '%{time_total}' {url}/api/projects"
                value={settings().command}
                onInput={(e) => edit('command', e.currentTarget.value)}
              />
            </Field>
            <div class="measure-settings-row">
              <Field label="Against" hint="Its link for each branch’s pull request is {url}.">
                <select class="g-input" aria-label="Against" value={settings().badgeId ?? ''} onChange={(e) => edit('badgeId', e.currentTarget.value || null)}>
                  <option value="">Nothing</option>
                  <For each={badges()}>{(badge) => <option value={badge.id}>{badge.label || 'Untitled badge'}</option>}</For>
                </select>
              </Field>
              <Field label="Samples of each branch">
                <TextInput aria-label="Samples of each branch" type="number" min={1} max={20} value={settings().samples} onInput={(e) => edit('samples', Number(e.currentTarget.value))} />
              </Field>
              <Field label="Unit">
                <TextInput aria-label="Unit" placeholder="ms" value={settings().unit} onInput={(e) => edit('unit', e.currentTarget.value)} />
              </Field>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}
