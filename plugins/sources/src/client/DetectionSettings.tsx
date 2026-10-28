import { createSignal, For, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Field, Label, Spinner, TextInput } from '@gouda/ui/kit.tsx'
import type { IssueDetection } from '../contract.ts'
import type { SourcesApi } from './api.ts'

const PLACES = [
  { key: 'branch', label: 'Branch name' },
  { key: 'title', label: 'Pull request title' },
  { key: 'description', label: 'Pull request description' },
] as const

/** Where a project looks for the issues its worktrees are for, and what their identifiers look like. It saves only a change. */
export function DetectionSettings(props: { api: SourcesApi; projectId: string; register(save: () => Promise<boolean>): void }) {
  const path = `/v1/projects/${encodeURIComponent(props.projectId)}/sources/detection`
  const [stored, setStored] = createSignal<IssueDetection | null>(null)
  const [draft, setDraft] = createSignal<IssueDetection | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  props.api.get<IssueDetection>(path).then((detection) => {
    setStored(detection)
    setDraft(detection)
  }, (e) => setError(messageOf(e)))

  const change = (patch: Partial<IssueDetection>) => {
    setDraft({ ...draft()!, ...patch })
    setError(null)
  }

  props.register(async () => {
    const was = stored()
    const now = draft()
    if (!was || !now) return true
    const next = { ...now, pattern: now.pattern?.trim() || null }
    if (next.pattern === was.pattern && PLACES.every(({ key }) => next[key] === was[key])) return true
    try {
      setStored(await props.api.put<IssueDetection>(path, next))
      return true
    } catch (e) {
      setError(messageOf(e))
      return false
    }
  })

  return (
    <div class="src-detection">
      <Label>Linking</Label>
      <span class="g-field-hint">Each worktree is linked to the issues found here. Unlinking one sticks.</span>
      <Show when={draft()} fallback={<Show when={error()} fallback={<Spinner size={12} />}><span class="g-field-error">{error()}</span></Show>}>
        {(now) => (
          <>
            <div class="src-scopes" role="group" aria-label="Look in">
              <For each={PLACES}>
                {(place) => (
                  <label class="src-scope">
                    <input type="checkbox" checked={now()[place.key]} onChange={(e) => change({ [place.key]: e.currentTarget.checked })} />
                    {place.label}
                  </label>
                )}
              </For>
            </div>
            <Field
              label="Identifier pattern"
              error={error()}
              hint={<>A regular expression, case-insensitive, whose first group is the identifier. <code>Completes ([a-z]+-\d+)</code> finds FAST-1234 in “Completes FAST-1234”.</>}
            >
              <TextInput value={now().pattern ?? ''} placeholder="Each source’s own, such as ENG-42" onInput={(e) => change({ pattern: e.currentTarget.value })} />
            </Field>
          </>
        )}
      </Show>
    </div>
  )
}
