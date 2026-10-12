import { createResource, createSignal, For, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import { Alert, Button, Dialog, Field, TextInput } from '@gouda/ui/kit.tsx'
import type { SourceItemKey, SourceSeed } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import type { SourceView } from './view.ts'

type Choices = { defaultBranch: string; branches: string[] }

/**
 * Starts a worktree for an item, named and branched from the provider's seed. With "Ask Claude to start",
 * the seeded prompt goes to `onStarted` beside the worktree. An item already being worked on offers its
 * worktree instead.
 */
export function StartWorktreeDialog(props: {
  api: SourcesApi
  projectId: string
  itemKey: SourceItemKey
  view: SourceView
  onStarted(worktree: Worktree, prompt: string | null): void
  onGoToWorktree(worktreeId: string): void
  onClose(): void
}) {
  const { provider, connectionId, identifier } = props.itemKey
  const item = `${encodeURIComponent(provider)}/items/${encodeURIComponent(identifier)}`
  const connection = `connection=${encodeURIComponent(connectionId)}`
  const [seed] = createResource(() => props.api.get<SourceSeed>(`/v1/projects/${encodeURIComponent(props.projectId)}/sources/${item}/seed?${connection}`))
  const [choices] = createResource(() => props.api.get<Choices>(`/v1/projects/${encodeURIComponent(props.projectId)}/worktree-choices`))
  const seeded = () => (seed.error ? undefined : seed())
  const branches = () => (choices.error ? undefined : choices())

  const [name, setName] = createSignal<string | null>(null)
  const [branch, setBranch] = createSignal<string | null>(null)
  const [base, setBase] = createSignal<string | null>(null)
  const [ask, setAsk] = createSignal(props.view.startsClaude)
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal<{ text: string; worktreeId: string | null } | null>(null)

  const nameValue = () => name() ?? seeded()?.name ?? ''
  const branchValue = () => branch() ?? seeded()?.branch ?? ''
  const baseValue = () => base() ?? branches()?.defaultBranch ?? ''
  const canSubmit = () => !busy() && !!seeded() && !!nameValue().trim() && !!branchValue().trim()

  const submit = async (event?: Event) => {
    event?.preventDefault()
    if (!canSubmit()) return
    setBusy(true)
    setFailure(null)
    try {
      const body = { name: nameValue(), branch: branchValue(), base: baseValue() || undefined }
      const worktree = await props.api.post<Worktree>(`/v1/projects/${encodeURIComponent(props.projectId)}/sources/${item}/worktree?${connection}`, body)
      props.onStarted(worktree, ask() ? seeded()!.prompt : null)
      props.onClose()
    } catch (error) {
      const held = error instanceof ApiError && error.code === 'item_has_worktree' ? error.details.worktreeId : null
      setFailure({ text: messageOf(error), worktreeId: typeof held === 'string' ? held : null })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Start a worktree"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>cancel</Button>
          <Button variant="filled" icon="folder-plus" disabled={!canSubmit()} onClick={() => void submit()}>start</Button>
        </>
      }
    >
      <form onSubmit={submit} style={{ display: 'contents' }}>
        <Show when={seed.error}>{(error) => <span class="g-field-error">Couldn't read {identifier}: {messageOf(error())}</span>}</Show>
        <Show when={failure()}>
          {(failed) => (
            <Alert
              tone="warn"
              actions={failed().worktreeId
                ? <Button variant="quiet" onClick={() => { props.onGoToWorktree(failed().worktreeId!); props.onClose() }}>Go to worktree</Button>
                : undefined}
            >
              {failed().text}
            </Alert>
          )}
        </Show>
        <Field label="Name">
          <TextInput autofocus value={nameValue()} onInput={(e) => setName(e.currentTarget.value)} />
        </Field>
        <Field label="Branch">
          <TextInput value={branchValue()} onInput={(e) => setBranch(e.currentTarget.value)} />
        </Field>
        <Field label="Base">
          <select class="g-input" value={baseValue()} onChange={(e) => setBase(e.currentTarget.value)}>
            <For each={branches()?.branches ?? []}>{(b) => <option value={b}>{b}</option>}</For>
          </select>
        </Field>
        <label class="g-check">
          <input type="checkbox" checked={ask()} onChange={(e) => setAsk(e.currentTarget.checked)} />
          Ask Claude to start
        </label>
        <button type="submit" hidden />
      </form>
    </Dialog>
  )
}
