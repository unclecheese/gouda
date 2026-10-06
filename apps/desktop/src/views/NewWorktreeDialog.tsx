import { createResource, createSignal, For, Show } from 'solid-js'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { branchFromName } from '@gouda/core/command/branch-name.ts'
import { Button, Dialog, Field, TextInput } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'

export function NewWorktreeDialog(props: { project: Project; onClose(): void }) {
  const app = useApp()
  const [name, setName] = createSignal('')
  const [branch, setBranch] = createSignal<string | null>(null)
  const [base, setBase] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [choices] = createResource(() => app.api.get<{ defaultBranch: string; branches: string[] }>(`/v1/projects/${props.project.id}/branches`))

  const derived = () => branch() ?? branchFromName(name())

  const submit = async (event?: Event) => {
    event?.preventDefault()
    if (!name().trim() || busy()) return
    setBusy(true)
    try {
      const worktree = await app.api.post<Worktree>(`/v1/projects/${props.project.id}/worktrees`, {
        name: name(),
        branch: derived(),
        base: base() ?? choices()?.defaultBranch,
      })
      app.setUi('worktreeByProject', props.project.id, worktree.id)
      app.setUi('section', null)
      props.onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="New worktree"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>cancel</Button>
          <Button variant="filled" disabled={!derived() || busy()} onClick={() => void submit()}>create</Button>
        </>
      }
    >
      <form onSubmit={submit} style={{ display: 'contents' }}>
        <Field label="Name" error={error()}>
          <TextInput autofocus placeholder="checkout-redesign" value={name()} onInput={(e) => { setName(e.currentTarget.value); setError(null) }} />
        </Field>
        <Field label="Branch" hint={branch() == null ? 'Derived from the name. Edit to choose your own.' : undefined}>
          <TextInput value={derived()} placeholder="feat/thing" onInput={(e) => setBranch(e.currentTarget.value || null)} />
        </Field>
        <Field label="Base">
          <select class="g-input" value={base() ?? choices()?.defaultBranch ?? ''} onChange={(e) => setBase(e.currentTarget.value)}>
            <For each={choices()?.branches ?? []}>{(b) => <option value={b}>{b}</option>}</For>
          </select>
        </Field>
        <Show when={props.project.postCreateCommand}>
          {(cmd) => <span class="g-field-hint">Runs <code>{cmd()}</code> after creating.</span>}
        </Show>
        <button type="submit" hidden />
      </form>
    </Dialog>
  )
}
