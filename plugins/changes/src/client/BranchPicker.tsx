import { createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, IconButton, Label, Spinner } from '@gouda/ui/kit.tsx'
import type { Branch, Branches } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'

const LIMIT = 50

/** What the picker asks for: a branch to switch to, or a new one from `base`, or from here when it's left out. */
export type BranchChoice = { branch: string; remote?: string; create?: { base?: string } }

const matches = (terms: string[], branch: Branch) => terms.every((term) => `${branch.name} ${branch.worktree?.name ?? ''}`.toLowerCase().includes(term))

/**
 * The branches the worktree can switch to, filtered as you type: local ones newest first, a group for each remote's,
 * the base remote first, and ones checked out in another worktree, which offer to go there instead. A free branch can
 * also open in a new worktree, and Create branch starts a new one from here or from a base.
 */
export function BranchPicker(props: {
  api: ChangesApi
  worktreeId: string
  /** Where a click doesn't close the picker, such as the button that opens it. */
  within?: HTMLElement
  onChoose(choice: BranchChoice): void
  onGoTo?(worktreeId: string): void
  onOpenInWorktree?(branch: Branch): void
  onClose(): void
}) {
  const [loaded] = createResource(() => props.api.get<Branches>(`/v1/worktrees/${props.worktreeId}/changes/branches`))
  const [query, setQuery] = createSignal('')
  const [creating, setCreating] = createSignal(false)
  let root!: HTMLDivElement
  let input!: HTMLInputElement

  const found = createMemo(() => {
    const listed = loaded.error ? undefined : loaded()
    const terms = query().toLowerCase().split(/\s+/).filter(Boolean)
    const branches = (listed?.branches ?? []).filter((branch) => branch.name !== listed?.current && matches(terms, branch))
    return {
      local: branches.filter((branch) => branch.remote == null && !branch.worktree).slice(0, LIMIT),
      remotes: (listed?.remotes ?? []).map((remote) => ({ remote, branches: branches.filter((branch) => branch.remote === remote).slice(0, LIMIT) })),
      elsewhere: branches.filter((branch) => branch.worktree).slice(0, LIMIT),
    }
  })
  const bases = () => (loaded.error ? [] : (loaded()?.branches ?? [])).map((branch) => (branch.remote ? `${branch.remote}/${branch.name}` : branch.name))

  const onDown = (event: MouseEvent) => !(props.within ?? root).contains(event.target as Node) && props.onClose()
  const onKey = (event: KeyboardEvent) => event.key === 'Escape' && props.onClose()
  onMount(() => {
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    input.focus()
  })
  onCleanup(() => {
    window.removeEventListener('mousedown', onDown, true)
    window.removeEventListener('keydown', onKey)
  })

  const row = (branch: Branch) => (
    <div class="g-picker-row">
      <button type="button" class="g-menu-item changes-branch-row" title={branch.remote ? `${branch.remote}/${branch.name}` : branch.name} onClick={() => props.onChoose(branch.remote ? { branch: branch.name, remote: branch.remote } : { branch: branch.name })}>
        <span class="changes-branch-row-name">{branch.name}</span>
        <span class="changes-branch-row-age">{relativeAge(branch.updatedAt)}</span>
      </button>
      <Show when={props.onOpenInWorktree}>
        {(open) => <IconButton icon="plus" title={`Open ${branch.name} in a new worktree`} size={12} onClick={() => open()(branch)} />}
      </Show>
    </div>
  )

  const group = (label: string, branches: Branch[], render: (branch: Branch) => ReturnType<typeof row>) => (
    <Show when={branches.length}>
      <div class="changes-branch-group" role="group" aria-label={label}>
        <Label>{label}</Label>
        <For each={branches}>{render}</For>
      </div>
    </Show>
  )

  return (
    <div ref={root} class="g-picker-pop changes-branch-picker" role="dialog" aria-label="Switch branch">
      <Show
        when={creating()}
        fallback={
          <input
            ref={input}
            class="g-input"
            aria-label="Filter branches"
            placeholder="Filter branches"
            spellcheck={false}
            autocomplete="off"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
        }
      >
        <CreateBranch name={query().trim()} bases={bases()} onCreate={props.onChoose} onCancel={() => setCreating(false)} />
      </Show>
      <Show when={!creating()}>
        <div class="g-picker-list changes-branch-list">
          <Show when={!loaded.loading} fallback={<div class="g-picker-empty"><Spinner /></div>}>
            <Show when={loaded.error}>{(error) => <div class="g-picker-empty" role="alert">Couldn't load branches: {messageOf(error())}</div>}</Show>
            {group('Local', found().local, row)}
            <For each={found().remotes}>{({ remote, branches }) => group(remote, branches, row)}</For>
            {group('In another worktree', found().elsewhere, (branch) => (
              <div class="g-picker-row">
                <button
                  type="button"
                  class="g-menu-item changes-branch-row"
                  disabled={!branch.worktree?.id || !props.onGoTo}
                  title={branch.worktree?.name ? `${branch.name} is checked out in ${branch.worktree.name}` : `${branch.name} is checked out at ${branch.worktree?.path}`}
                  onClick={() => branch.worktree?.id && props.onGoTo?.(branch.worktree.id)}
                >
                  <span class="changes-branch-row-name">{branch.name}</span>
                  <span class="changes-branch-row-age">{branch.worktree?.id ? `Go to ${branch.worktree.name}` : 'Outside Gouda'}</span>
                </button>
              </div>
            ))}
          </Show>
        </div>
        <button type="button" class="g-menu-item" onClick={() => setCreating(true)}>
          {query().trim() ? `Create branch ${query().trim()}…` : 'Create branch…'}
        </button>
      </Show>
    </div>
  )
}

/** A new branch's name and where it starts: here, or a branch picked as its base. */
function CreateBranch(props: { name: string; bases: string[]; onCreate(choice: BranchChoice): void; onCancel(): void }) {
  const [name, setName] = createSignal(props.name)
  const [base, setBase] = createSignal('')
  let input!: HTMLInputElement
  onMount(() => input.focus())
  const create = (event?: Event) => {
    event?.preventDefault()
    const branch = name().trim()
    if (branch) props.onCreate({ branch, create: base() ? { base: base() } : {} })
  }
  return (
    <form class="changes-branch-create" onSubmit={create}>
      <input
        ref={input}
        class="g-input"
        aria-label="New branch name"
        placeholder="feat/thing"
        spellcheck={false}
        autocomplete="off"
        value={name()}
        onInput={(event) => setName(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          props.onCancel()
        }}
      />
      <select class="g-input" aria-label="Start from" value={base()} onChange={(event) => setBase(event.currentTarget.value)}>
        <option value="">From here</option>
        <For each={props.bases}>{(ref) => <option value={ref}>From {ref}</option>}</For>
      </select>
      <div class="changes-branch-create-actions">
        <Button variant="quiet" onClick={() => props.onCancel()}>Cancel</Button>
        <Button variant="filled" type="submit" disabled={!name().trim()}>create and switch</Button>
      </div>
    </form>
  )
}
