import { createEffect, createResource, createSignal, For, Match, on, Show, Switch } from 'solid-js'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { PullListPage } from '@gouda/plugin-github/contract.ts'
import { branchedName, branchFromName } from '@gouda/core/command/branch-name.ts'
import { Button, Dialog, Field, Label, SegmentedControl, TextInput } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { openNewWorktree } from '../state/worktrees.ts'
import { WorktreePicker, type FreeBranch, type Pick } from './WorktreePicker.tsx'

type Kind = 'new' | 'existing'

type Choices = {
  defaultBranch: string
  branches: string[]
  freeWorktrees: Array<{ path: string; branch: string }>
  freeBranches: FreeBranch[]
}

const KINDS: Array<{ value: Kind; label: string }> = [
  { value: 'new', label: 'new' },
  { value: 'existing', label: 'existing' },
]

/**
 * The New worktree dialog. Branching off `from`, it starts from `from`'s branch, named after it with the next free
 * number, as `feature-2`.
 */
export function NewWorktreeDialog(props: { project: Project; from?: Worktree; onClose(): void }) {
  const app = useApp()
  const [kind, setKind] = createSignal<Kind>('new')
  const projectWorktrees = () => app.data.worktrees.filter((w) => w.projectId === props.project.id)
  const branchedOff = (from: Worktree, branches: string[] = []) => branchedName(from.name, [...projectWorktrees().flatMap((w) => [w.name, w.branch]), ...branches])
  const [name, setName] = createSignal(props.from ? branchedOff(props.from) : '')
  const [branch, setBranch] = createSignal<string | null>(null)
  const [base, setBase] = createSignal<string | null>(props.from?.branch ?? null)
  const [picked, setPicked] = createSignal<Pick | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [loaded] = createResource(() => app.api.get<Choices>(`/v1/projects/${props.project.id}/worktree-choices`))
  const choices = () => (loaded.error ? undefined : loaded())
  // A fork's head branch is in another repo, so a branch here sharing its name isn't its head.
  const [pulls] = createResource(
    () => props.project.githubRepo != null,
    () => app.api.get<PullListPage>(`/v1/projects/${props.project.id}/pulls?state=open`)
      .then(({ pulls }) => new Map(pulls.filter((p) => !p.fork).map((p) => [p.headRef, p.number])), () => undefined),
  )
  const offered = () => {
    const branches = choices()?.branches ?? []
    return props.from && !branches.includes(props.from.branch) ? [props.from.branch, ...branches] : branches
  }
  // Branches the worktrees don't hold can take a name too, so the name moves past them once they're known, unless it's been edited.
  createEffect(on(choices, (loaded) => {
    const from = props.from
    if (!from || !loaded || name() !== branchedOff(from)) return
    setName(branchedOff(from, loaded.branches))
  }))
  const loadError = () => (loaded.error ? `Couldn't load branches and worktrees: ${loaded.error instanceof Error ? loaded.error.message : loaded.error}` : null)

  const derived = () => branch() ?? branchFromName(name())
  const canSubmit = () => {
    if (busy() || !choices()) return false
    if (kind() === 'new') return !!name().trim() && !!derived()
    return picked() != null
  }

  const body = () => {
    if (kind() === 'existing') {
      const pick = picked()!
      return pick.kind === 'existing' ? { kind: 'existing', path: pick.path, name: name() } : { kind: 'branch', branch: pick.branch, name: name() }
    }
    return { kind: 'new', name: name(), branch: derived(), base: base() ?? choices()?.defaultBranch }
  }

  const submit = async (event?: Event) => {
    event?.preventDefault()
    if (!canSubmit()) return
    setBusy(true)
    try {
      const worktree = await app.api.post<Worktree>(`/v1/projects/${props.project.id}/worktrees`, body())
      openNewWorktree(app, worktree)
      props.onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const nameField = (placeholder: string | undefined, hint?: string) => (
    <Field label="Name" error={error()} hint={hint}>
      <TextInput autofocus placeholder={placeholder} value={name()} onInput={(e) => { setName(e.currentTarget.value); setError(null) }} />
    </Field>
  )

  return (
    <Dialog
      title="New worktree"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>cancel</Button>
          <Button variant="filled" disabled={!canSubmit()} onClick={() => void submit()}>create</Button>
        </>
      }
    >
      <form onSubmit={submit} style={{ display: 'contents' }}>
        <SegmentedControl options={KINDS} value={kind()} onChange={(next) => { setKind(next); setError(null) }} />
        <Show when={loadError()}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
        <Switch>
          <Match when={kind() === 'new'}>
            {nameField('checkout-redesign')}
            <Field label="Branch" hint={branch() == null ? 'Derived from the name. Edit to choose your own.' : undefined}>
              <TextInput value={derived()} placeholder="feat/thing" onInput={(e) => setBranch(e.currentTarget.value || null)} />
            </Field>
            <Field label="Base">
              <select class="g-input" onChange={(e) => setBase(e.currentTarget.value)}>
                <For each={offered()}>{(b) => <option value={b} selected={b === (base() ?? choices()?.defaultBranch)}>{b}</option>}</For>
              </select>
            </Field>
            <Show when={props.from}>
              {(from) => <span class="g-field-hint">Starts from {from().name}’s last commit. Changes it hasn’t committed stay there.</span>}
            </Show>
            <Show when={props.project.postCreateCommand}>
              {(cmd) => <span class="g-field-hint">Runs <code>{cmd()}</code> after creating.</span>}
            </Show>
          </Match>
          <Match when={kind() === 'existing'}>
            <Show when={choices()}>
              {(c) => (
                <>
                  <div class="g-field">
                    <Label>Worktree or branch</Label>
                    <WorktreePicker worktrees={c().freeWorktrees} branches={c().freeBranches} pulls={pulls()} picked={picked()} onPick={setPicked} />
                  </div>
                  <Show when={picked()}>
                    {(pick) => nameField(pick().branch, pick().kind === 'branch' ? 'Defaults to the branch name. Gouda makes a worktree for it.' : 'Defaults to the branch name.')}
                  </Show>
                </>
              )}
            </Show>
          </Match>
        </Switch>
        <button type="submit" hidden />
      </form>
    </Dialog>
  )
}
