import { createEffect, createMemo, createSignal, on, onCleanup, Show, type JSX } from 'solid-js'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import { Button, ContextMenu, Icon, IconButton } from '@gouda/ui/kit.tsx'
import type { ChangesApi } from './api.ts'
import { BusyConfirm, isBusy } from './busy.tsx'
import { FETCH_EVERY_MS, FETCH_FRESH_MS, fetchedOf } from './fetched.ts'
import { primaryRemote, REMOTE_MENU, remoteActions, type RemoteAction, type RemoteActionId } from './remote.ts'

function syncLabel(git: GitStatus): string {
  if (!git.upstream) return 'Not pushed'
  const parts = [git.ahead && `${git.ahead} ahead`, git.behind && `${git.behind} behind`].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'Up to date'
}

/**
 * The worktree's branch, how it stands against origin's copy of it, any `actions` of its own, and the remote actions:
 * a main button for the obvious next step and a menu of the rest. It fetches on opening a worktree that hasn't
 * fetched for a minute, and every few minutes while it's showing.
 */
export function BranchBar(props: {
  api: ChangesApi
  worktreeId: string
  git: GitStatus
  /** The branch Rebase on <default> rebases onto. */
  defaultBranch?: string
  actions?: JSX.Element
  onPushed?(): void
  onPulled?(): void
  onRebased?(): void
}) {
  const fetched = fetchedOf(props.api)
  const [running, setRunning] = createSignal<RemoteActionId | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [fetchFailed, setFetchFailed] = createSignal<string | null>(null)
  const [held, setHeld] = createSignal<{ action: RemoteAction; message: string } | null>(null)
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)
  const actions = createMemo(() => remoteActions(props.git, props.defaultBranch))
  const main = () => actions()[primaryRemote(props.git)]

  const post = (worktreeId: string, action: RemoteAction, force: boolean) => {
    const body = force ? { ...action.body, force: true } : action.body
    return props.api.post<{ status?: GitStatus } | null>(`/v1/worktrees/${worktreeId}/changes/${action.route}`, body)
  }

  const noteFetch = (worktreeId: string, failed: string | null) => {
    fetched.set(worktreeId, { at: Date.now(), failed })
    if (worktreeId === props.worktreeId) setFetchFailed(failed)
  }

  const run = async (action: RemoteAction, force = false) => {
    if (running()) return
    const worktreeId = props.worktreeId
    setRunning(action.id)
    setError(null)
    setHeld(null)
    try {
      const res = await post(worktreeId, action, force)
      if (action.route === 'push') props.onPushed?.()
      else noteFetch(worktreeId, null)
      // A rebase that stopped at a conflict waits in the operation banner rather than reading as done.
      if (res?.status?.operation) return
      if (action.route === 'pull') props.onPulled?.()
      if (action.route === 'rebase') props.onRebased?.()
    } catch (e) {
      if (isBusy(e)) setHeld({ action, message: e.message })
      else setError(messageOf(e))
    } finally {
      setRunning(null)
    }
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
    setHeld(null)
    setMenu(null)
    setFetchFailed(fetched.get(worktreeId)?.failed ?? null)
    if (Date.now() - (fetched.get(worktreeId)?.at ?? 0) > FETCH_FRESH_MS) void fetchInBackground()
  }))
  const timer = setInterval(() => void fetchInBackground(), FETCH_EVERY_MS)
  onCleanup(() => clearInterval(timer))

  const openMenu = (e: MouseEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setMenu({ x: rect.left, y: rect.bottom + 4 })
  }

  return (
    <div class="changes-bar">
      <div class="changes-branch">
        <Icon name="git-branch" size={12} stroke={2.2} />
        <Show when={props.git.branch} fallback={<span class="changes-branch-name">Detached HEAD</span>}>
          {(branch) => (
            <>
              <span class="changes-branch-name">{branch()}</span>
              <span class="changes-sync" title={props.git.upstream ? `Against ${props.git.upstream}` : 'No upstream yet'}>{syncLabel(props.git)}</span>
              <Show when={fetchFailed()}>{(why) => <span class="changes-fetch-failed" title={why()}>Couldn't fetch</span>}</Show>
              <div class="changes-branch-actions">
                {props.actions}
                <div class="changes-remote">
                  <Button icon={main().icon} title={main().blocked ?? main().command} disabled={running() != null || main().blocked != null} onClick={() => void run(main())}>
                    {running() === main().id ? main().running : main().label}
                  </Button>
                  <IconButton icon="chevron-down" title="Remote actions" aria-haspopup="menu" aria-expanded={menu() != null} size={13} disabled={running() != null} onClick={openMenu} />
                </div>
              </div>
            </>
          )}
        </Show>
      </div>
      <Show when={held()}>
        {(pending) => (
          <BusyConfirm message={pending().message} verb={pending().action.label} onConfirm={() => void run(pending().action, true)} onCancel={() => setHeld(null)} />
        )}
      </Show>
      <Show when={error()}>{(text) => <div class="changes-branch-error" role="alert">{text()}</div>}</Show>
      <Show when={menu()}>
        {(at) => (
          <ContextMenu
            x={at().x}
            y={at().y}
            onClose={() => setMenu(null)}
            items={REMOTE_MENU.map((id) => {
              if (id === 'separator') return id
              const action = actions()[id]
              return {
                label: action.label,
                icon: action.icon,
                title: action.blocked ?? action.command,
                disabled: action.blocked != null,
                confirm: action.confirm,
                danger: action.confirm != null,
                onSelect: () => void run(action),
              }
            })}
          />
        )}
      </Show>
    </div>
  )
}
