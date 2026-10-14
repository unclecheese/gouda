import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { relativeAge } from '@gouda/ui/age.ts'
import { Badge, Button, EmptyState, PanelResize, Spinner } from '@gouda/ui/kit.tsx'
import type { CommitLog, LogCommit } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { CommitDetail } from './CommitDetail.tsx'
import { refLabel } from './model.ts'
import type { OpenInEditor } from './OpenInEditor.tsx'

export function HistoryView(props: {
  api: ChangesApi
  worktreeId: string
  git?: GitStatus
  githubRepo?: string | null
  onOpenUrl?(url: string): void
  onOpenInEditor?: OpenInEditor
  onError(error: unknown): void
}) {
  const [log, setLog] = createSignal<CommitLog | null>(null)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [loadingMore, setLoadingMore] = createSignal(false)
  const route = () => `/v1/worktrees/${props.worktreeId}/changes/log`
  const firstOnBase = () => log()?.commits.findIndex((commit) => commit.onBase) ?? -1

  const load = async () => {
    const worktreeId = props.worktreeId
    try {
      const next = await props.api.get<CommitLog>(route())
      if (worktreeId === props.worktreeId) setLog(next)
    } catch (error) {
      props.onError(error)
    }
  }

  const loadMore = async () => {
    const current = log()
    if (!current?.head) return
    setLoadingMore(true)
    try {
      const next = await props.api.get<CommitLog>(`${route()}?head=${current.head}&skip=${current.commits.length}`)
      // A reload since asking starts the list over, so this page no longer follows on from it.
      if (log() === current) setLog({ ...current, commits: [...current.commits, ...next.commits], more: next.more })
    } catch (error) {
      props.onError(error)
    } finally {
      setLoadingMore(false)
    }
  }

  // A push, fetch or publish moves the push remote's branches without moving HEAD, changing what's pushed and on base.
  const remote = (status?: GitStatus) => status && `${status.upstream} ${status.ahead} ${status.behind}`
  let seen: string | undefined

  createEffect(on(() => props.worktreeId, () => {
    setLog(null)
    setSelected(null)
    seen = remote(props.git)
    void load()
  }))
  const off = props.api.on('git:status', (payload: { worktreeId: string; status?: GitStatus }) => {
    if (payload.worktreeId !== props.worktreeId) return
    const moved = remote(payload.status) !== seen
    seen = remote(payload.status)
    if (log() && (payload.status?.head !== log()?.head || moved)) void load()
  })
  onCleanup(off)

  return (
    <div class="history" classList={{ 'history-split': selected() != null }}>
      <Show when={log()} fallback={<div class="changes-loading"><Spinner /></div>}>
        {(current) => (
          <Show when={current().commits.length} fallback={<EmptyState icon="git-commit" title="No commits yet" body="This branch's commits will show here." />}>
            <div class="history-list">
              <For each={current().commits}>
                {(commit, index) => (
                  <>
                    <Show when={index() === firstOnBase()}>
                      <div class="history-divider"><span>on {current().base}</span></div>
                    </Show>
                    <CommitRow commit={commit} remote={current().pushRemote} selected={selected() === commit.sha} onSelect={() => setSelected(commit.sha)} />
                  </>
                )}
              </For>
              <Show when={current().more}>
                <div class="history-more">
                  <Button variant="quiet" disabled={loadingMore()} onClick={() => void loadMore()}>Load more</Button>
                </div>
              </Show>
            </div>
          </Show>
        )}
      </Show>
      <Show when={selected()}>
        {(sha) => (
          <>
            <PanelResize id="history-list" label="Resize the commit list" min={240} />
            <CommitDetail
              api={props.api}
              route={`/v1/worktrees/${props.worktreeId}/changes/commits/${sha()}`}
              githubRepo={props.githubRepo}
              onOpenUrl={props.onOpenUrl}
              onOpenInEditor={props.onOpenInEditor}
              onError={props.onError}
            />
          </>
        )}
      </Show>
    </div>
  )
}

function CommitRow(props: { commit: LogCommit; remote: string | null; selected: boolean; onSelect(): void }) {
  return (
    <div
      class="history-row"
      classList={{ 'history-on-base': props.commit.onBase, selected: props.selected }}
      title={props.commit.subject}
      onClick={props.onSelect}
    >
      <span class="history-sha">{props.commit.sha.slice(0, 7)}</span>
      <span class="history-subject">{props.commit.subject}</span>
      <For each={props.commit.refs.map(refLabel)}>
        {(ref) => <span class="history-ref" data-kind={ref.kind}>{ref.name}</span>}
      </For>
      <Show when={props.commit.parents.length > 1}>
        <Badge tone="muted">merge</Badge>
      </Show>
      <Show when={props.commit.pushed === false}>
        <span class="history-unpushed" title={`${props.remote} doesn't have this commit yet`}>not pushed</span>
      </Show>
      <span class="history-author">{props.commit.author}</span>
      <span class="history-age">{relativeAge(props.commit.at)}</span>
    </div>
  )
}
