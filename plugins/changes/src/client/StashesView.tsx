import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { relativeAge } from '@gouda/ui/age.ts'
import { Alert, Button, ConfirmButton, EmptyState, PanelResize, Spinner } from '@gouda/ui/kit.tsx'
import type { Stash, StashApplied } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { BusyConfirm, createBusyHold } from './busy.tsx'
import { CommitDetail } from './CommitDetail.tsx'
import type { OpenInEditor } from './OpenInEditor.tsx'

export type StashEvent = 'stashed' | 'applied' | 'popped' | 'dropped'

type StashAction = 'apply' | 'pop' | 'drop'
const DONE: Record<StashAction, StashEvent> = { apply: 'applied', pop: 'popped', drop: 'dropped' }

/** The repo's stashes, this branch's first, and the selected one's files and diffs with Apply, Pop and Drop. */
export function StashesView(props: {
  api: ChangesApi
  worktreeId: string
  /** The project whose `changes:stashes` reloads the list, since every worktree of the repo shares it. */
  projectId: string
  git?: GitStatus
  onOpenInEditor?: OpenInEditor
  onError(error: unknown): void
  onStash?(event: StashEvent): void
  /** An apply or pop that left files conflicted, keeping the stash. */
  onConflicted?(action: 'apply' | 'pop'): void
}) {
  const [stashes, setStashes] = createSignal<Stash[] | null>(null)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [notice, setNotice] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const held = createBusyHold()
  const base = () => `/v1/worktrees/${props.worktreeId}/changes/stashes`
  const groups = createMemo(() => {
    const all = stashes() ?? []
    const here = all.filter((stash) => stash.branch != null && stash.branch === props.git?.branch)
    return [
      { label: 'On this branch', stashes: here },
      { label: 'Other branches', stashes: all.filter((stash) => !here.includes(stash)) },
    ].filter((group) => group.stashes.length)
  })

  const load = async () => {
    const worktreeId = props.worktreeId
    try {
      const next = await props.api.get<Stash[]>(base())
      if (worktreeId !== props.worktreeId) return
      setStashes(next)
      if (!next.some((stash) => stash.sha === selected())) setSelected(null)
    } catch (error) {
      props.onError(error)
    }
  }

  createEffect(on(() => props.worktreeId, () => {
    setStashes(null)
    setSelected(null)
    setNotice(null)
    held.clear()
    void load()
  }))
  const off = props.api.on('changes:stashes', (payload: { projectId: string }) => {
    if (payload.projectId === props.projectId) void load()
  })
  // A stash made or dropped in a terminal tells no one, so coming back to the window looks again.
  const onFocus = () => void load()
  window.addEventListener('focus', onFocus)
  onCleanup(() => {
    off()
    window.removeEventListener('focus', onFocus)
  })

  // Apply and pop rewrite the worktree's files, so they ask again, naming what's working in it, before sending `force`.
  const act = (sha: string, action: StashAction) => {
    held.clear()
    setNotice(null)
    const send = async (force: boolean): Promise<void> => {
      setBusy(true)
      try {
        const done = await props.api.post<StashApplied | null>(`${base()}/${sha}/${action}`, force ? { force: true } : undefined)
        if (done?.conflicted) {
          setNotice('Applied with conflicts. The stash is kept; drop it once resolved.')
          if (action !== 'drop') props.onConflicted?.(action)
        } else props.onStash?.(DONE[action])
      } catch (error) {
        const verb = action === 'pop' ? 'Pop' : 'Apply'
        if (action === 'drop' || !held.hold(error, verb, () => void send(true))) props.onError(error)
      } finally {
        setBusy(false)
        await load()
      }
    }
    void send(false)
  }

  return (
    <div class="stashes">
      <div class="stashes-note">Stashes are shared by every worktree of this repo.</div>
      <BusyConfirm hold={held} />
      <Show when={notice()}>{(text) => <Alert tone="warn">{text()}</Alert>}</Show>
      <div class="history" classList={{ 'history-split': selected() != null }}>
        <Show when={stashes()} fallback={<div class="changes-loading"><Spinner /></div>}>
          {(list) => (
            <Show when={list().length} fallback={<EmptyState icon="archive" title="No stashes" body="Stash your changes to set them aside." />}>
              <div class="history-list">
                <For each={groups()}>
                  {(group) => (
                    <>
                      <div class="history-divider"><span>{group.label}</span></div>
                      <For each={group.stashes}>
                        {(stash) => <StashRow stash={stash} selected={selected() === stash.sha} onSelect={() => setSelected(stash.sha)} />}
                      </For>
                    </>
                  )}
                </For>
              </div>
            </Show>
          )}
        </Show>
        <Show when={selected()}>
          {(sha) => (
            <>
              <PanelResize id="history-list" label="Resize the stash list" min={240} />
              <CommitDetail
                api={props.api}
                route={`${base()}/${sha()}`}
                onOpenInEditor={props.onOpenInEditor}
                onError={props.onError}
                actions={
                  <>
                    <Button variant="quiet" disabled={busy()} onClick={() => act(sha(), 'apply')}>Apply</Button>
                    <Button variant="quiet" disabled={busy()} onClick={() => act(sha(), 'pop')}>Pop</Button>
                    <ConfirmButton variant="quiet" icon="trash" confirmLabel="Drop stash?" disabled={busy()} onConfirm={() => act(sha(), 'drop')}>
                      Drop
                    </ConfirmButton>
                  </>
                }
              />
            </>
          )}
        </Show>
      </div>
    </div>
  )
}

function StashRow(props: { stash: Stash; selected: boolean; onSelect(): void }) {
  return (
    <div class="history-row" classList={{ selected: props.selected }} title={props.stash.message} onClick={props.onSelect}>
      <span class="history-subject">{props.stash.message}</span>
      <span class="history-ref stash-branch">{props.stash.branch ?? 'detached HEAD'}</span>
      <span class="history-age">{relativeAge(props.stash.at)}</span>
    </div>
  )
}
