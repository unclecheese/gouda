import { createEffect, createResource, createSignal, For, on, Show } from 'solid-js'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { Alert, Button, Dialog, Field, Kbd, TextInput } from '@gouda/ui/kit.tsx'
import type { CreatePullInput, PullCandidate } from '../contract.ts'
import type { GitHubApi } from './api.ts'
import { prefillPull } from './new-pull.ts'
import { actionFailure } from './pr/model.ts'
import './github.css'

/** Opens a pull request from the worktree's branch, pushing it first when origin doesn't have all of it. */
export function CreatePullDialog(props: {
  api: GitHubApi
  worktreeId: string
  /** `owner/name`. */
  repo: string
  defaultBase: string
  onClose(): void
  onCreated(pr: PullRequest): void
}) {
  const [base, setBase] = createSignal(props.defaultBase)
  const [title, setTitle] = createSignal('')
  const [body, setBody] = createSignal('')
  const [draft, setDraft] = createSignal(false)
  const [touched, setTouched] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const [candidate] = createResource(base, (into) =>
    props.api.get<PullCandidate>(`/v1/worktrees/${props.worktreeId}/pull-request/new?base=${encodeURIComponent(into)}`))
  const [branches] = createResource(() => props.api.get<string[]>(`/v1/github/repos/${props.repo}/branches`).catch(() => []))
  const head = () => candidate.latest?.head ?? ''
  const bases = () => {
    const names = (branches() ?? []).filter((name) => name !== head())
    return names.includes(base()) ? names : [base(), ...names]
  }

  createEffect(on(() => candidate.latest, (found) => {
    if (!found?.head || touched()) return
    const filled = prefillPull(found.commits, found.head)
    setTitle(filled.title)
    setBody(filled.body)
  }))

  const canSubmit = () => !busy() && !!head() && !!title().trim()
  const submit = async () => {
    if (!canSubmit()) return
    setBusy(true)
    setError(null)
    try {
      const input: CreatePullInput = { title: title().trim(), body: body(), base: base(), draft: draft() }
      props.onCreated(await props.api.post<PullRequest>(`/v1/worktrees/${props.worktreeId}/pull-request`, input))
    } catch (e) {
      setError(actionFailure(e).text)
    } finally {
      setBusy(false)
    }
  }
  const edit = (set: (value: string) => void) => (e: { currentTarget: { value: string } }) => {
    setTouched(true)
    set(e.currentTarget.value)
  }

  return (
    <Dialog
      title="Create pull request"
      onClose={props.onClose}
      width={520}
      footer={
        <>
          <Button disabled={busy()} onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" icon="pr" disabled={!canSubmit()} onClick={() => void submit()}>
            {busy() ? 'Creating…' : candidate.latest?.needsPush ? 'Push and create' : 'Create'}
          </Button>
        </>
      }
    >
      <div class="gh-branches">
        <Field label="From">
          <TextInput value={head()} readOnly aria-label="From" />
        </Field>
        <Field label="Into">
          <select class="g-input" aria-label="Into" value={base()} onChange={(e) => setBase(e.currentTarget.value)}>
            <For each={bases()}>{(name) => <option value={name}>{name}</option>}</For>
          </select>
        </Field>
      </div>
      <Field label="Title">
        <TextInput autofocus aria-label="Title" value={title()} onInput={edit(setTitle)} />
      </Field>
      <Field label="Description" hint={<><Kbd>⌘⏎</Kbd> to create</>}>
        <textarea
          class="g-input gh-pull-body"
          aria-label="Description"
          rows={6}
          placeholder="What changed, and why?"
          value={body()}
          onInput={edit(setBody)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
            e.preventDefault()
            void submit()
          }}
        />
      </Field>
      <label class="g-check">
        <input type="checkbox" checked={draft()} onChange={(e) => setDraft(e.currentTarget.checked)} />
        Create as draft
      </label>
      <Show when={error()}>{(text) => <Alert>{text()}</Alert>}</Show>
    </Dialog>
  )
}
