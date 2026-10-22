import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js'
import type { TestFilter } from '@gouda/core/test-files.ts'
import { EmptyState, Label, PanelResize, Spinner } from '@gouda/ui/kit.tsx'
import type { BranchChanges } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { CommitDiff } from './CommitDetail.tsx'
import { FileSummary } from './FileSummary.tsx'
import type { OpenInEditor } from './OpenInEditor.tsx'
import { FileCount, shownFiles } from './TestFiles.tsx'

/** Everything the branch changes against the project's default branch, as its pull request would show it, read-only. */
export function BranchChangesView(props: {
  api: ChangesApi
  worktreeId: string
  /** Shown above the files, such as the switch back to the uncommitted changes. */
  head: JSX.Element
  /** Shown under the files, such as the commit box. */
  foot?: JSX.Element
  onOpenInEditor?: OpenInEditor
  onError(error: unknown): void
  /** Which files are tests, which the list leaves out while tests are hidden. */
  tests?: TestFilter
}) {
  const [changes, setChanges] = createSignal<BranchChanges | null>(null)
  const [path, setPath] = createSignal<string | null>(null)
  const [diff, setDiff] = createSignal<string | null>(null)
  const route = () => `/v1/worktrees/${props.worktreeId}/changes/branch`
  const file = () => changes()?.files.find((f) => f.path === path()) ?? null
  const listed = createMemo(() => shownFiles(changes()?.files ?? [], (f) => f.path, props.tests))
  const totals = () => listed().shown.reduce((sum, f) => ({ additions: sum.additions + f.additions, deletions: sum.deletions + f.deletions }), { additions: 0, deletions: 0 })

  const loadDiff = async () => {
    const current = file()
    if (!current) return setDiff(null)
    const query = new URLSearchParams(current.from ? { path: current.path, from: current.from } : { path: current.path })
    try {
      const { diff: text } = await props.api.get<{ diff: string }>(`${route()}/diff?${query}`)
      if (file()?.path === current.path) setDiff(text)
    } catch (error) {
      props.onError(error)
    }
  }
  const load = async () => {
    const worktreeId = props.worktreeId
    try {
      const next = await props.api.get<BranchChanges>(route())
      if (worktreeId !== props.worktreeId) return
      setChanges(next)
      if (keepPath()) void loadDiff()
    } catch (error) {
      props.onError(error)
    }
  }

  /** Moves off a file the list no longer shows, onto its first. Says whether the file stayed. */
  const keepPath = () => {
    const shown = listed().shown
    if (shown.some((f) => f.path === path())) return true
    setPath(shown[0]?.path ?? null)
    return false
  }

  createEffect(on(() => props.worktreeId, () => {
    setChanges(null)
    setPath(null)
    setDiff(null)
    void load()
  }))
  createEffect(on(path, () => {
    setDiff(null)
    void loadDiff()
  }, { defer: true }))
  createEffect(on(() => props.tests?.shown(), keepPath, { defer: true }))
  onCleanup(props.api.on('git:status', (payload: { worktreeId: string }) => {
    if (payload.worktreeId === props.worktreeId) void load()
  }))

  return (
    <>
      <div class="changes-list" classList={{ 'changes-clean': changes()?.files.length === 0 }}>
        {props.head}
        <Show when={changes()} fallback={<div class="changes-loading"><Spinner /></div>}>
          {(found) => (
            <Show
              when={found().base}
              fallback={<EmptyState icon="git-branch" title="No base branch" body="This repo has no copy of its default branch to compare the branch against." />}
            >
              {(base) => (
                <Show when={found().files.length} fallback={<EmptyState icon="check" title="No changes" body={`This branch matches ${base()}.`} />}>
                  <div class="changes-files">
                    <div class="changes-section-head">
                      <Label>Against {base()}</Label>
                      <FileCount shown={listed().shown.length} hidden={listed().hidden} />
                      <span class="changes-stat changes-totals"><span class="add">+{totals().additions}</span> <span class="del">−{totals().deletions}</span></span>
                    </div>
                    <For each={listed().shown}>
                      {(entry) => (
                        <div class="changes-row" classList={{ selected: path() === entry.path }} onClick={() => setPath(entry.path)} title={entry.path}>
                          <FileSummary path={entry.path} status={entry.status} additions={entry.additions} deletions={entry.deletions} stat />
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              )}
            </Show>
          )}
        </Show>
        {props.foot}
      </div>
      <Show when={file()}>
        {(current) => (
          <>
            <PanelResize id="changes-list" label="Resize the file list" min={220} />
            <div class="changes-diff">
              <CommitDiff
                file={current()}
                diff={diff()}
                gone={!current().onDisk}
                onOpen={props.onOpenInEditor && ((line) => props.onOpenInEditor?.(current().path, line))}
              />
            </div>
          </>
        )}
      </Show>
    </>
  )
}
