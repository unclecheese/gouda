import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { Button, EmptyState, IconButton, Kbd, Label, Spinner } from '@gouda/ui/kit.tsx'
import type { ChangedFile, FileStatus } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { BranchBar } from './BranchBar.tsx'
import { DiffLines } from './DiffLines.tsx'
import { diffLines, sections, splitPath, statusLetter, type Entry, type Side } from './model.ts'
import { OpenInEditorButton, type OpenInEditor } from './OpenInEditor.tsx'
import { OperationBanner } from './OperationBanner.tsx'
import './changes.css'

type Selection = { path: string; side: Side }

export function ChangesView(props: {
  api: ChangesApi
  worktreeId: string
  git?: GitStatus
  /** The project's default branch, which Rebase on <default> rebases onto. */
  defaultBranch?: string
  /** Further actions on the branch bar, before its remote actions. */
  branchActions?: JSX.Element
  onError(error: unknown): void
  onCommitted?(sha: string): void
  onPushed?(): void
  onPulled?(): void
  onRebased?(): void
  onOpenInEditor?: OpenInEditor
}) {
  const [files, setFiles] = createSignal<ChangedFile[] | null>(null)
  const [selected, setSelected] = createSignal<Selection | null>(null)
  const [diff, setDiff] = createSignal<string | null>(null)
  const [message, setMessage] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const base = () => `/v1/worktrees/${props.worktreeId}/changes`
  const grouped = createMemo(() => sections(files() ?? []))
  const conflicted = createMemo(() => (files() ?? []).filter((file) => file.unstaged === 'conflicted').map((file) => file.path))

  const load = async () => {
    try {
      const { files: next } = await props.api.get<{ files: ChangedFile[] }>(base())
      setFiles(next)
      const sel = selected()
      if (sel && !sections(next)[sel.side].some((e) => e.file.path === sel.path)) {
        const other: Side = sel.side === 'staged' ? 'unstaged' : 'staged'
        setSelected(sections(next)[other].some((e) => e.file.path === sel.path) ? { path: sel.path, side: other } : null)
      }
      await loadDiff()
    } catch (error) {
      props.onError(error)
    }
  }

  const loadDiff = async () => {
    const sel = selected()
    if (!sel) return setDiff(null)
    const query = `?path=${encodeURIComponent(sel.path)}${sel.side === 'staged' ? '&staged=1' : ''}`
    try {
      setDiff((await props.api.get<{ diff: string }>(`${base()}/diff${query}`)).diff)
    } catch (error) {
      props.onError(error)
    }
  }

  createEffect(on(() => props.worktreeId, () => {
    setFiles(null)
    setSelected(null)
    setMessage('')
    void load()
  }))
  createEffect(on(selected, () => void loadDiff(), { defer: true }))
  const off = props.api.on('git:status', (payload: { worktreeId: string }) => {
    if (payload.worktreeId === props.worktreeId) void load()
  })
  onCleanup(off)

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } catch (error) {
      props.onError(error)
    } finally {
      setBusy(false)
      await load()
    }
  }
  const toggle = (entry: Entry, side: Side) =>
    act(() => props.api.post(`${base()}/${side === 'staged' ? 'unstage' : 'stage'}`, { paths: [entry.file.path] }))
  const toggleAll = (side: Side) => {
    const paths = grouped()[side].map((e) => e.file.path)
    if (paths.length) void act(() => props.api.post(`${base()}/${side === 'staged' ? 'unstage' : 'stage'}`, { paths }))
  }

  const commitAll = () => grouped().staged.length === 0
  const canCommit = () => !busy() && message().trim().length > 0 && (files()?.length ?? 0) > 0
  const commit = () => {
    if (!canCommit()) return
    void act(async () => {
      const { sha } = await props.api.post<{ sha: string }>(`${base()}/commit`, { message: message(), all: commitAll() })
      setMessage('')
      props.onCommitted?.(sha)
    })
  }

  return (
    <div class="changes">
      <Show when={props.git?.operation}>
        {(operation) => (
          <OperationBanner
            api={props.api}
            worktreeId={props.worktreeId}
            operation={operation()}
            conflicted={props.git?.conflicted ?? 0}
            files={conflicted()}
            onOpen={props.onOpenInEditor && ((path) => props.onOpenInEditor?.(path))}
            onDone={() => void load()}
          />
        )}
      </Show>
      <Show when={props.git}>
        {(git) => (
          <BranchBar
            api={props.api}
            worktreeId={props.worktreeId}
            git={git()}
            defaultBranch={props.defaultBranch}
            actions={props.branchActions}
            onPushed={props.onPushed}
            onPulled={props.onPulled}
            onRebased={props.onRebased}
          />
        )}
      </Show>
      <div class="changes-body">
        <Show when={files()} fallback={<div class="changes-loading"><Spinner /></div>}>
          {(list) => (
            <Show when={list().length} fallback={<EmptyState icon="check" title="No changes" body="This worktree matches its last commit." />}>
              <>
              <div class="changes-list">
                <div class="changes-files">
                  <For each={['staged', 'unstaged'] as const}>
                    {(side) => (
                      <Show when={grouped()[side].length}>
                        <div class="changes-section">
                          <div class="changes-section-head">
                            <Label>{side === 'staged' ? 'Staged' : 'Changes'}</Label>
                            <span class="changes-count">{grouped()[side].length}</span>
                            <IconButton
                              icon={side === 'staged' ? 'minus' : 'plus'}
                              title={side === 'staged' ? 'Unstage all' : 'Stage all'}
                              size={13}
                              disabled={busy()}
                              onClick={() => toggleAll(side)}
                            />
                          </div>
                          <For each={grouped()[side]}>
                            {(entry) => (
                              <FileRow
                                entry={entry}
                                side={side}
                                selected={selected()?.path === entry.file.path && selected()?.side === side}
                                busy={busy()}
                                onSelect={() => setSelected({ path: entry.file.path, side })}
                                onToggle={() => void toggle(entry, side)}
                              />
                            )}
                          </For>
                        </div>
                      </Show>
                    )}
                  </For>
                </div>
                <div class="changes-commit">
                  <textarea
                    class="changes-message"
                    placeholder="Commit message"
                    rows={3}
                    value={message()}
                    onInput={(e) => setMessage(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.metaKey) {
                        e.preventDefault()
                        commit()
                      }
                    }}
                  />
                  <div class="changes-commit-row">
                    <span class="changes-hint"><Kbd>⌘⏎</Kbd> {commitAll() ? 'stages everything' : `${grouped().staged.length} staged`}</span>
                    <Button variant="filled" icon="git-commit" disabled={!canCommit()} onClick={commit}>
                      {commitAll() ? 'commit all' : 'commit'}
                    </Button>
                  </div>
                </div>
              </div>
              <div class="changes-diff">
                <Show when={selected()} fallback={<EmptyState icon="changes" title="Select a file" body="Pick a file to see its diff." />}>
                  {(sel) => (
                    <DiffView
                      path={sel().path}
                      side={sel().side}
                      status={grouped()[sel().side].find((e) => e.file.path === sel().path)?.status}
                      diff={diff()}
                      onOpen={props.onOpenInEditor && ((line) => props.onOpenInEditor?.(sel().path, line, sel().side === 'staged' ? 'index' : undefined))}
                    />
                  )}
                </Show>
              </div>
              </>
            </Show>
          )}
        </Show>
      </div>
    </div>
  )
}

function FileRow(props: { entry: Entry; side: Side; selected: boolean; busy: boolean; onSelect(): void; onToggle(): void }) {
  const parts = () => splitPath(props.entry.file.path)
  // Staging a conflicted file is how git hears it's resolved.
  const conflicted = () => props.entry.status === 'conflicted'
  return (
    <div class="changes-row" classList={{ selected: props.selected }} onClick={props.onSelect} title={props.entry.file.path}>
      <span class="changes-status" data-status={props.entry.status}>{statusLetter(props.entry.status)}</span>
      <span class="changes-path">
        <span class="changes-name">{parts().name}</span>
        <span class="changes-dir">{parts().dir}</span>
      </span>
      <Show when={props.side === 'unstaged' || props.entry.file.unstaged == null}>
        <span class="changes-stat">
          <Show when={props.entry.file.additions}><span class="add">+{props.entry.file.additions}</span></Show>
          <Show when={props.entry.file.deletions}><span class="del">−{props.entry.file.deletions}</span></Show>
        </span>
      </Show>
      <IconButton
        icon={conflicted() ? 'check' : props.side === 'staged' ? 'minus' : 'plus'}
        title={conflicted() ? 'Mark resolved' : props.side === 'staged' ? 'Unstage' : 'Stage'}
        size={13}
        disabled={props.busy}
        onClick={(e) => {
          e.stopPropagation()
          props.onToggle()
        }}
      />
    </div>
  )
}

function DiffView(props: { path: string; side: Side; status?: FileStatus; diff: string | null; onOpen?(line?: number): void }) {
  const lines = createMemo(() => diffLines(props.diff ?? ''))
  const deleted = () => props.status === 'deleted'
  return (
    <div class="diff">
      <div class="diff-head">
        <span class="diff-path">{props.path}</span>
        <span class="diff-side">{props.side === 'staged' ? 'staged' : 'working tree'}</span>
        <OpenInEditorButton rows={lines()} deleted={deleted()} onOpen={props.onOpen} />
      </div>
      <Show when={props.diff != null} fallback={<div class="changes-loading"><Spinner /></div>}>
        <Show when={lines().length} fallback={<div class="diff-empty">No textual changes.</div>}>
          <div class="diff-body">
            <DiffLines rows={lines()} onOpen={deleted() ? undefined : props.onOpen} />
          </div>
        </Show>
      </Show>
    </div>
  )
}
