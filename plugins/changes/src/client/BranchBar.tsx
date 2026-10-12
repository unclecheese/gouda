import { createEffect, createMemo, createSignal, on, onCleanup, Show, untrack, type JSX } from 'solid-js'
import { readOnlyReason, switchBlocked, type GitStatus, type ProjectRemotes, type WorktreeOrigin } from '@gouda/protocol/domain.ts'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import { Button, ContextMenu, Icon, IconButton } from '@gouda/ui/kit.tsx'
import type { Branch, BranchWorktree, SwitchRequest, Switched } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { BranchPicker, type BranchChoice } from './BranchPicker.tsx'
import { BusyConfirm, createBusyHold } from './busy.tsx'
import { FETCH_EVERY_MS, FETCH_FRESH_MS, fetchedOf } from './fetched.ts'
import { primaryRemote, pushToActions, REMOTE_MENU, remoteActions, type RemoteAction, type RemoteActionId } from './remote.ts'

/** How the branch stands against its push remote's copy, naming the remote when it isn't origin. */
function syncLabel(git: GitStatus): string {
  const counts = [git.ahead && `${git.ahead} ahead`, git.behind && `${git.behind} behind`].filter(Boolean)
  const label = !git.upstream ? 'Not pushed' : counts.length ? counts.join(' · ') : 'Up to date'
  return git.remote && git.remote !== 'origin' ? `${label} · ${git.remote}` : label
}

/** Props for switching the worktree's branch from the branch bar. */
export type BranchSwitching = {
  /** Where the worktree came from, since one a workflow or a schedule made stays on its branch. */
  origin?: WorktreeOrigin
  /** Runs before a switch rewrites the worktree's files, such as saving the editor's unsaved files. A rejection stops the switch. */
  beforeSwitch?(): Promise<void>
  /** The worktree switched to `branch`, stashing its changes first as `stashed` when it did. */
  onSwitched?(branch: string, stashed: string | null): void
  /** Shows another worktree, one a branch is checked out in or one just made for a branch. Left out, neither is offered. */
  onGoToWorktree?(worktreeId: string): void
  /** Asks for the branch picker to open, as the palette does; `onPickBranchOpened` hears it was taken. */
  pickBranch?: boolean
  onPickBranchOpened?(): void
}

type DirtyHold = { choice: BranchChoice; force: boolean; message: string }

/**
 * The worktree's branch, which opens the branch picker, how it stands against its push remote's copy, any `actions` of
 * its own, and the remote actions: a main button for the obvious next step and a menu of the rest. It fetches on
 * opening a worktree that hasn't fetched for a minute, and every few minutes while it's showing.
 */
export function BranchBar(props: BranchSwitching & {
  api: ChangesApi
  worktreeId: string
  /** The worktree's project, which Open in a new worktree makes the worktree in. */
  projectId: string
  git: GitStatus
  /** The branch Rebase on <default> rebases onto and Merge <default> merges in. */
  defaultBranch: string
  /** The remote whose copy of the default branch Rebase on <default> and Merge <default> take in. Origin unless the project says otherwise. */
  baseRemote?: string
  actions?: JSX.Element
  onPushed?(): void
  onPulled?(): void
  onRebased?(): void
  onMerged?(): void
}) {
  const fetched = fetchedOf(props.api)
  const [running, setRunning] = createSignal<RemoteActionId | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [fetchFailed, setFetchFailed] = createSignal<string | null>(null)
  const busy = createBusyHold()
  // Push to… swaps the menu for one of the remotes, at the same place.
  const [menu, setMenu] = createSignal<{ x: number; y: number; remotes?: string[] } | null>(null)
  const readOnly = () => readOnlyReason({ origin: props.origin, branch: props.git.branch ?? '' })
  const actions = createMemo(() => remoteActions(props.git, props.defaultBranch, props.baseRemote, readOnly()))
  const main = () => actions()[primaryRemote(props.git, readOnly() != null)]
  const [picking, setPicking] = createSignal(false)
  const [switching, setSwitching] = createSignal(false)
  // A fetch in the background doesn't hold up a switch, but any other git action does, and a switch holds them all.
  const occupied = () => switching() || (running() != null && running() !== 'fetch')
  const [dirty, setDirty] = createSignal<DirtyHold | null>(null)
  const [inUse, setInUse] = createSignal<BranchWorktree | null>(null)
  const blocked = () => switchBlocked({ origin: props.origin }, props.git.operation)
  let switcher!: HTMLDivElement

  const post = (worktreeId: string, action: RemoteAction, force: boolean) => {
    const body = force ? { ...action.body, force: true } : action.body
    return props.api.post<{ status?: GitStatus } | null>(`/v1/worktrees/${worktreeId}/changes/${action.route}`, body)
  }

  const noteFetch = (worktreeId: string, failed: string | null) => {
    fetched.set(worktreeId, { at: Date.now(), failed })
    if (worktreeId === props.worktreeId) setFetchFailed(failed)
  }

  const run = async (action: RemoteAction, force = false) => {
    if (running() || switching()) return
    const worktreeId = props.worktreeId
    setRunning(action.id)
    setError(null)
    busy.clear()
    try {
      const res = await post(worktreeId, action, force)
      if (action.route === 'push') props.onPushed?.()
      else noteFetch(worktreeId, null)
      // A rebase or merge that stopped at a conflict waits in the operation banner rather than reading as done.
      if (res?.status?.operation) return
      if (action.route === 'pull') props.onPulled?.()
      if (action.route === 'rebase') props.onRebased?.()
      if (action.route === 'merge') props.onMerged?.()
    } catch (e) {
      if (!busy.hold(e, action.label, () => void run(action, true))) setError(messageOf(e))
    } finally {
      setRunning(null)
    }
  }

  // Changes the switch would overwrite wait on Stash and switch, which stashes them first and never brings them back by itself.
  const switchTo = async (choice: BranchChoice, options: { stash?: boolean; force?: boolean } = {}) => {
    if (occupied()) return
    const worktreeId = props.worktreeId
    setPicking(false)
    setError(null)
    setDirty(null)
    setInUse(null)
    busy.clear()
    setSwitching(true)
    try {
      await props.beforeSwitch?.()
      const body: SwitchRequest = { ...choice, ...(options.stash ? { stash: true } : {}), ...(options.force ? { force: true } : {}) }
      const res = await props.api.post<Switched | null>(`/v1/worktrees/${worktreeId}/changes/switch`, body)
      props.onSwitched?.(choice.branch, res?.stashed ?? null)
    } catch (e) {
      if (e instanceof ApiError && e.code === 'switch_dirty') return void setDirty({ choice, force: options.force === true, message: e.message })
      if (busy.hold(e, 'Switch', () => void switchTo(choice, { ...options, force: true }))) return
      setError(messageOf(e))
      if (e instanceof ApiError && e.code === 'branch_in_use') setInUse((e.details.worktree as BranchWorktree | undefined) ?? null)
    } finally {
      setSwitching(false)
    }
  }

  const openInWorktree = async (branch: Branch) => {
    setPicking(false)
    setError(null)
    try {
      const worktree = await props.api.post<{ id: string }>(`/v1/projects/${props.projectId}/worktrees`, { kind: 'branch', branch: branch.name })
      props.onGoToWorktree?.(worktree.id)
    } catch (e) {
      setError(messageOf(e))
    }
  }

  const goTo = (worktreeId: string) => {
    setPicking(false)
    props.onGoToWorktree?.(worktreeId)
  }

  // Quiet about failing, beyond a muted note; a repository with no remote has nothing to note.
  const fetchInBackground = async () => {
    if (running()) return
    const worktreeId = props.worktreeId
    fetched.set(worktreeId, { at: Date.now(), failed: fetched.get(worktreeId)?.failed ?? null })
    setRunning('fetch')
    try {
      await post(worktreeId, actions().fetch, false)
      noteFetch(worktreeId, null)
    } catch (e) {
      noteFetch(worktreeId, e instanceof ApiError && e.code === 'no_remote' ? null : messageOf(e))
    } finally {
      setRunning(null)
    }
  }

  createEffect(on(() => props.worktreeId, (worktreeId) => {
    setError(null)
    busy.clear()
    setMenu(null)
    setPicking(false)
    setDirty(null)
    setInUse(null)
    setFetchFailed(fetched.get(worktreeId)?.failed ?? null)
    if (Date.now() - (fetched.get(worktreeId)?.at ?? 0) > FETCH_FRESH_MS) void fetchInBackground()
  }))
  const timer = setInterval(() => void fetchInBackground(), FETCH_EVERY_MS)
  onCleanup(() => clearInterval(timer))

  createEffect(() => {
    if (!props.pickBranch) return
    props.onPickBranchOpened?.()
    if (!untrack(blocked) && !untrack(occupied)) setPicking(true)
  })

  const branchButton = (label: string) => (
    <div ref={switcher} class="g-picker changes-branch-switch">
      <button
        type="button"
        class="changes-branch-name changes-branch-button"
        aria-haspopup="dialog"
        aria-expanded={picking()}
        title={blocked() ?? 'Switch branch'}
        disabled={occupied() || blocked() != null}
        onClick={() => setPicking(!picking())}
      >
        {switching() ? 'Switching…' : label}
      </button>
      <Show when={picking()}>
        <BranchPicker
          api={props.api}
          worktreeId={props.worktreeId}
          within={switcher}
          onChoose={(choice) => void switchTo(choice)}
          onGoTo={props.onGoToWorktree && goTo}
          onOpenInWorktree={props.onGoToWorktree && ((branch) => void openInWorktree(branch))}
          onClose={() => setPicking(false)}
        />
      </Show>
    </div>
  )

  const openMenu = (e: MouseEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setMenu({ x: rect.left, y: rect.bottom + 4 })
  }

  const pushTo = async (at: { x: number; y: number }) => {
    setError(null)
    try {
      const { remotes } = await props.api.get<ProjectRemotes>(`/v1/projects/${props.projectId}/remotes`)
      setMenu({ ...at, remotes: remotes.map((remote) => remote.name) })
    } catch (e) {
      setError(messageOf(e))
    }
  }

  const menuItem = (action: RemoteAction, onSelect = () => void run(action)) => ({
    label: action.label,
    icon: action.icon,
    title: action.blocked ?? action.command,
    disabled: action.blocked != null,
    confirm: action.confirm,
    danger: action.confirm != null,
    onSelect,
  })

  return (
    <div class="changes-bar">
      <div class="changes-branch">
        <Icon name="git-branch" size={12} stroke={2.2} />
        <Show when={props.git.branch} fallback={branchButton('Detached HEAD')}>
          {(branch) => (
            <>
              {branchButton(branch())}
              <Show
                when={readOnly()}
                fallback={<span class="changes-sync" title={props.git.upstream ? `Against ${props.git.upstream}` : 'No upstream yet'}>{syncLabel(props.git)}</span>}
              >
                {(why) => <span class="changes-sync" title={why()}>Read-only</span>}
              </Show>
              <Show when={fetchFailed()}>{(why) => <span class="changes-fetch-failed" title={why()}>Couldn't fetch</span>}</Show>
              <div class="changes-branch-actions">
                {props.actions}
                <div class="changes-remote">
                  <Button icon={main().icon} title={main().blocked ?? main().command} disabled={running() != null || switching() || main().blocked != null} onClick={() => void run(main())}>
                    {running() === main().id ? main().running : main().label}
                  </Button>
                  <IconButton icon="chevron-down" title="Remote actions" aria-haspopup="menu" aria-expanded={menu() != null} size={13} disabled={running() != null || switching()} onClick={openMenu} />
                </div>
              </div>
            </>
          )}
        </Show>
      </div>
      <BusyConfirm hold={busy} />
      <Show when={dirty()}>
        {(held) => (
          <div class="changes-busy" role="alertdialog" aria-label="Stash and switch?">
            <span class="changes-busy-text">{held().message}</span>
            <Button variant="filled" icon="archive" onClick={() => void switchTo(held().choice, { stash: true, force: held().force })}>stash and switch</Button>
            <Button variant="quiet" onClick={() => setDirty(null)}>Cancel</Button>
          </div>
        )}
      </Show>
      <Show when={error()}>
        {(text) => (
          <div class="changes-branch-error" role="alert">
            {text()}
            <Show when={props.onGoToWorktree && inUse()?.id}>{(id) => <Button variant="quiet" onClick={() => goTo(id())}>Go to {inUse()?.name}</Button>}</Show>
          </div>
        )}
      </Show>
      <Show when={menu()}>
        {(at) => (
          <ContextMenu
            x={at().x}
            y={at().y}
            onClose={() => setMenu(null)}
            items={at().remotes
              ? pushToActions(props.git, at().remotes!).map((action) => menuItem(action))
              : REMOTE_MENU.map((id) => {
                if (id === 'separator') return id
                const action = actions()[id]
                const place = { x: at().x, y: at().y }
                return id === 'push-to' ? menuItem(action, () => void pushTo(place)) : menuItem(action)
              })}
          />
        )}
      </Show>
    </div>
  )
}
