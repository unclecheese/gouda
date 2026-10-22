import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js'
import { diffLines, isChange } from '@gouda/core/diff-lines.ts'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { Button, ConfirmButton, EmptyState, IconButton, Label, PanelResize, SegmentedControl, Spinner, Tabs } from '@gouda/ui/kit.tsx'
import type { ConflictSides } from '@gouda/core/conflicts.ts'
import type { TestFilter } from '@gouda/core/test-files.ts'
import type { ChangedFile, Conflicts, FileDiff, FileStatus, LinesRequest } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { BranchBar, type BranchSwitching } from './BranchBar.tsx'
import { BranchChangesView } from './BranchChangesView.tsx'
import { BusyConfirm, createBusyHold, type BusyHold } from './busy.tsx'
import { CommitBox, type CommitRequest, type CommitTarget } from './CommitBox.tsx'
import { ConflictCard } from './ConflictCard.tsx'
import { DiffFrame } from './DiffFrame.tsx'
import { DiffLines } from './DiffLines.tsx'
import { FileSummary } from './FileSummary.tsx'
import { HistoryView } from './HistoryView.tsx'
import { pickLines, sections, type Entry, type Side } from './model.ts'
import { OpenInEditorButton, type OpenInEditor } from './OpenInEditor.tsx'
import { OperationBanner } from './OperationBanner.tsx'
import { StashesView, type StashEvent } from './StashesView.tsx'
import { FileCount, shownFiles, TestsToggle } from './TestFiles.tsx'
import './changes.css'

type Selection = { path: string; side: Side }
type LinesAction = LinesRequest['action']

type Tab = 'changes' | 'history' | 'stashes'
/** All the branch changes against the default branch, or only what's uncommitted. */
type Scope = 'all' | 'unstaged'
const SCOPES: Array<{ value: Scope; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'unstaged', label: 'Unstaged' },
]
// Kept while the app runs, so coming back to Changes from the Editor finds it as it was left.
const [scope, setScope] = createSignal<Scope>('all')
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'changes', label: 'Changes' },
  { id: 'history', label: 'History' },
  { id: 'stashes', label: 'Stashes' },
]

export function ChangesView(props: BranchSwitching & {
  api: ChangesApi
  worktreeId: string
  /** The worktree's project, whose worktrees share one list of stashes. */
  projectId: string
  git?: GitStatus
  /** The project's default branch, which Rebase on <default> rebases onto and Merge <default> merges in. */
  defaultBranch: string
  /** The remote whose copy of the default branch Rebase on <default> and Merge <default> take in. */
  baseRemote?: string
  /** Further actions on the branch bar, before its remote actions. */
  branchActions?: JSX.Element
  onError(error: unknown): void
  onCommitted?(sha: string): void
  onPushed?(): void
  onPulled?(): void
  onRebased?(): void
  onMerged?(): void
  onStash?(event: StashEvent): void
  onOpenInEditor?: OpenInEditor
  /** The project's GitHub repo, as `owner/name`, which a commit's Open on GitHub opens it on. */
  githubRepo?: string | null
  onOpenUrl?(url: string): void
  /** Which files are tests, which the lists leave out while tests are hidden. Staging and committing still take in every file. */
  tests?: TestFilter
  /** On a stack with branches below the worktree's: its own branch then those, nearest first, and how a commit goes to one of them. */
  stack?: { targets: CommitTarget[]; commit(to: CommitTarget, request: CommitRequest): Promise<void> }
}) {
  const [files, setFiles] = createSignal<ChangedFile[] | null>(null)
  const [selected, setSelected] = createSignal<Selection | null>(null)
  const [diff, setDiff] = createSignal<FileDiff | null>(null)
  const [notice, setNotice] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [tab, setTab] = createSignal<Tab>('changes')
  // An apply from the Stashes tab meant to keep the stash, so its conflicts don't say to drop it.
  const [applied, setApplied] = createSignal(false)
  const stashKept = () => conflicts()?.stash != null && !applied()
  const [conflicts, setConflicts] = createSignal<Conflicts | null>(null)
  const held = createBusyHold()
  const markers = createBusyHold('conflict_markers')
  const base = () => `/v1/worktrees/${props.worktreeId}/changes`
  const grouped = createMemo(() => sections(files() ?? []))
  const listed = createMemo(() => sections(shownFiles(files() ?? [], (file) => file.path, props.tests).shown))
  const conflicted = createMemo(() => (files() ?? []).filter((file) => file.unstaged === 'conflicted').map((file) => file.path))
  const conflictOf = (path: string) => conflicts()?.files.find((file) => file.path === path)
  // A conflicted file shows a card in place of git's combined diff.
  const isConflicted = (sel: Selection) => sel.side === 'unstaged' && (files() ?? []).some((file) => file.path === sel.path && file.unstaged === 'conflicted')
  const card = createMemo(() => {
    const sel = selected()
    const file = sel && isConflicted(sel) ? conflictOf(sel.path) : undefined
    const sides = conflicts()?.sides
    return file && sides ? { file, sides } : null
  })
  // Discarding mid-rebase or mid-merge would leave the operation stranded, so it waits until that's done.
  const discardable = () => !props.git?.operation

  const load = async () => {
    try {
      const { files: next } = await props.api.get<{ files: ChangedFile[] }>(base())
      setFiles(next)
      setConflicts(next.some((file) => file.unstaged === 'conflicted') ? await props.api.get<Conflicts>(`${base()}/conflicts`) : null)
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

  // A staged rename diffs against its old path, so it reads as a rename.
  const renamedFrom = (sel: Selection) => (sel.side === 'staged' ? (files() ?? []).find((file) => file.path === sel.path)?.from : undefined)

  const loadDiff = async () => {
    const sel = selected()
    if (!sel || isConflicted(sel)) return setDiff(null)
    const from = renamedFrom(sel)
    const query = `?path=${encodeURIComponent(sel.path)}${sel.side === 'staged' ? '&staged=1' : ''}${from ? `&from=${encodeURIComponent(from)}` : ''}`
    try {
      setDiff(await props.api.get<FileDiff>(`${base()}/diff${query}`))
    } catch (error) {
      props.onError(error)
    }
  }

  createEffect(on(() => props.worktreeId, () => {
    setFiles(null)
    setSelected(null)
    setApplied(false)
    setConflicts(null)
    held.clear()
    markers.clear()
    void load()
  }))
  createEffect(on(() => props.git?.conflicted ?? 0, (count) => {
    if (!count) setApplied(false)
  }, { defer: true }))
  createEffect(on(selected, () => {
    setNotice(null)
    void loadDiff()
  }, { defer: true }))
  createEffect(on(listed, (shown) => {
    const sel = selected()
    if (sel && !shown[sel.side].some((entry) => entry.file.path === sel.path)) setSelected(null)
  }, { defer: true }))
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
  // Sends `body` to `route`, and when `hold` holds the refusal, asks again before sending it with `force`.
  const send = (hold: BusyHold, verb: string, route: string, body?: object, done?: () => void) => {
    hold.clear()
    const post = (force: boolean): Promise<void> =>
      act(async () => {
        try {
          await props.api.post(`${base()}/${route}`, force ? { ...body, force: true } : body)
          done?.()
        } catch (error) {
          if (!hold.hold(error, verb, () => void post(true))) throw error
        }
      })
    void post(false)
  }
  // Marking a conflicted file resolved refuses while it still has markers, naming how many, until confirmed.
  const toggle = (entry: Entry, side: Side) => {
    if (side === 'staged') return void act(() => props.api.post(`${base()}/unstage`, { paths: [entry.file.path] }))
    send(markers, entry.status === 'conflicted' ? 'Mark resolved' : 'Stage', 'stage', { paths: [entry.file.path] })
  }
  const toggleAll = (side: Side) => {
    const paths = grouped()[side].map((e) => e.file.path)
    if (!paths.length) return
    if (side === 'staged') void act(() => props.api.post(`${base()}/unstage`, { paths }))
    else send(markers, 'Stage', 'stage', { paths })
  }

  const discard = (route: 'discard' | 'discard-all', body?: { paths: string[]; from?: string }) => send(held, 'Discard', route, body)
  const stash = (message: string) => send(held, 'Stash', 'stash', message ? { message } : {}, () => props.onStash?.('stashed'))
  const take = (path: string, side: keyof ConflictSides) => send(held, 'Keep', 'conflicts/take', { path, side })
  const restart = (path: string) => send(held, 'Reset', 'conflicts/restart', { path })
  const discardFile = (file: ChangedFile) => discard('discard', file.from ? { paths: [file.path], from: file.from } : { paths: [file.path] })

  // Sends the rows of the diff on screen with its digest. A diff that changed since is refused, and the notice says so
  // over the fresh diff that act loads once it's done.
  const applyLines = (action: LinesAction, lines: number[]) => {
    const sel = selected()
    const shown = diff()
    if (!sel || !shown) return
    held.clear()
    setNotice(null)
    const from = renamedFrom(sel)
    const body: LinesRequest = { path: sel.path, ...(from ? { from } : {}), side: sel.side, action, digest: shown.digest, lines }
    const send = (force: boolean): Promise<void> =>
      act(async () => {
        try {
          await props.api.post(`${base()}/lines`, force ? { ...body, force: true } : body)
        } catch (error) {
          if (error instanceof ApiError && error.code === 'diff_stale') return void setNotice(error.message)
          if (action !== 'discard' || !held.hold(error, 'Discard', () => void send(true))) throw error
        }
      })
    void send(false)
  }

  const commit = async (request: CommitRequest, to: CommitTarget | null) => {
    setBusy(true)
    try {
      if (to && props.stack) return await props.stack.commit(to, request)
      const { sha } = await props.api.post<{ sha: string }>(`${base()}/commit`, request)
      props.onCommitted?.(sha)
    } finally {
      setBusy(false)
      await load()
    }
  }

  const scopeSwitch = () => (
    <div class="changes-scope">
      <SegmentedControl options={SCOPES} value={scope()} onChange={setScope} />
      <Show when={props.tests}>{(tests) => <TestsToggle tests={tests()} />}</Show>
    </div>
  )
  const commitBox = () => (
    <CommitBox api={props.api} worktreeId={props.worktreeId} staged={grouped().staged.length} changed={files()?.length ?? 0} disabled={busy()} targets={props.stack?.targets} onCommit={commit} />
  )

  return (
    <div class="changes">
      <Show when={props.git?.operation || props.git?.conflicted}>
        <OperationBanner
          api={props.api}
          worktreeId={props.worktreeId}
          operation={props.git?.operation ?? null}
          conflicted={props.git?.conflicted ?? 0}
          files={conflicted()}
          stashKept={stashKept()}
          onOpen={props.onOpenInEditor && ((path) => props.onOpenInEditor?.(path, conflictOf(path)?.line ?? undefined))}
          onDone={() => void load()}
        />
      </Show>
      <Show when={props.git}>
        {(git) => (
          <BranchBar
            api={props.api}
            worktreeId={props.worktreeId}
            projectId={props.projectId}
            git={git()}
            defaultBranch={props.defaultBranch}
            baseRemote={props.baseRemote}
            actions={props.branchActions}
            origin={props.origin}
            beforeSwitch={props.beforeSwitch}
            onSwitched={props.onSwitched}
            onGoToWorktree={props.onGoToWorktree}
            pickBranch={props.pickBranch}
            onPickBranchOpened={props.onPickBranchOpened}
            onPushed={props.onPushed}
            onPulled={props.onPulled}
            onRebased={props.onRebased}
            onMerged={props.onMerged}
          />
        )}
      </Show>
      <BusyConfirm hold={held} />
      <BusyConfirm hold={markers} />
      <Tabs tabs={TABS} active={tab()} onChange={setTab} label="Changes views" />
      <Show when={tab() === 'stashes'}>
        <StashesView
          api={props.api}
          worktreeId={props.worktreeId}
          projectId={props.projectId}
          git={props.git}
          onOpenInEditor={props.onOpenInEditor}
          onError={props.onError}
          onStash={props.onStash}
          onConflicted={(action) => setApplied(action === 'apply')}
        />
      </Show>
      <Show when={tab() === 'history'}>
        <HistoryView
          api={props.api}
          worktreeId={props.worktreeId}
          git={props.git}
          githubRepo={props.githubRepo}
          onOpenUrl={props.onOpenUrl}
          onOpenInEditor={props.onOpenInEditor}
          onError={props.onError}
        />
      </Show>
      <div class="changes-body" hidden={tab() !== 'changes' || scope() !== 'all'}>
        <Show when={scope() === 'all'}>
          <BranchChangesView
            api={props.api}
            worktreeId={props.worktreeId}
            tests={props.tests}
            head={scopeSwitch()}
            foot={<Show when={files()?.length}>{commitBox()}</Show>}
            onOpenInEditor={props.onOpenInEditor}
            onError={props.onError}
          />
        </Show>
      </div>
      <div class="changes-body" hidden={tab() !== 'changes' || scope() !== 'unstaged'}>
        <Show when={files()} fallback={<div class="changes-list">{scopeSwitch()}<div class="changes-loading"><Spinner /></div></div>}>
          {(list) => (
            <>
              <div class="changes-list" classList={{ 'changes-clean': !list().length }}>
                {scopeSwitch()}
                <Show when={list().length} fallback={<EmptyState icon="check" title="No changes" body="This worktree matches its last commit." />}>
                  <div class="changes-files">
                    <For each={['staged', 'unstaged'] as const}>
                      {(side) => (
                        <Show when={grouped()[side].length}>
                          <div class="changes-section">
                            <div class="changes-section-head">
                              <Label>{side === 'staged' ? 'Staged' : 'Changes'}</Label>
                              <FileCount shown={listed()[side].length} hidden={grouped()[side].length - listed()[side].length} />
                              <IconButton
                                icon={side === 'staged' ? 'minus' : 'plus'}
                                title={side === 'staged' ? 'Unstage all' : 'Stage all'}
                                size={13}
                                disabled={busy()}
                                onClick={() => toggleAll(side)}
                              />
                            </div>
                            <For each={listed()[side]}>
                              {(entry) => (
                                <FileRow
                                  entry={entry}
                                  side={side}
                                  selected={selected()?.path === entry.file.path && selected()?.side === side}
                                  busy={busy()}
                                  onSelect={() => setSelected({ path: entry.file.path, side })}
                                  onToggle={() => void toggle(entry, side)}
                                  onDiscard={discardable() ? () => discardFile(entry.file) : undefined}
                                />
                              )}
                            </For>
                          </div>
                        </Show>
                      )}
                    </For>
                    <Show when={discardable()}>
                      <div class="changes-discard-all">
                        <StashButton disabled={busy()} onStash={stash} />
                        <ConfirmButton variant="quiet" icon="undo" confirmLabel="Discard all changes?" disabled={busy()} onConfirm={() => discard('discard-all')}>
                          Discard all
                        </ConfirmButton>
                      </div>
                    </Show>
                  </div>
                </Show>
                <Show when={scope() === 'unstaged'}>{commitBox()}</Show>
              </div>
              <Show when={list().length}>
                <PanelResize id="changes-list" label="Resize the file list" min={220} />
                <div class="changes-diff">
                  <Show when={selected()} fallback={<EmptyState icon="changes" title="Select a file" body="Pick a file to see its diff." />}>
                    {(sel) => (
                      <Show
                        when={card()}
                        fallback={
                          <DiffView
                            path={sel().path}
                            side={sel().side}
                            status={grouped()[sel().side].find((e) => e.file.path === sel().path)?.status}
                            diff={diff()}
                            notice={notice()}
                            busy={busy()}
                            discardable={sel().side === 'unstaged' && discardable() && grouped().unstaged.find((e) => e.file.path === sel().path)?.status !== 'untracked'}
                            onLines={applyLines}
                            onOpen={props.onOpenInEditor && ((line) => props.onOpenInEditor?.(sel().path, line, sel().side === 'staged' ? 'index' : undefined))}
                          />
                        }
                      >
                        {(conflict) => (
                          <ConflictCard
                            file={conflict().file}
                            sides={conflict().sides}
                            busy={busy()}
                            onOpen={props.onOpenInEditor && ((line) => props.onOpenInEditor?.(sel().path, line))}
                            onTake={(side) => take(sel().path, side)}
                            onRestart={() => restart(sel().path)}
                          />
                        )}
                      </Show>
                    )}
                  </Show>
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  )
}

/** Stash, which takes an optional message first: Enter or Stash saves, and Escape or Cancel leaves it. */
function StashButton(props: { disabled: boolean; onStash(message: string): void }) {
  const [asking, setAsking] = createSignal(false)
  return (
    <Show when={asking()} fallback={<Button variant="quiet" icon="archive" disabled={props.disabled} onClick={() => setAsking(true)}>Stash</Button>}>
      <StashMessage
        disabled={props.disabled}
        onStash={(message) => {
          setAsking(false)
          props.onStash(message)
        }}
        onCancel={() => setAsking(false)}
      />
    </Show>
  )
}

function StashMessage(props: { disabled: boolean; onStash(message: string): void; onCancel(): void }) {
  let input!: HTMLInputElement
  onMount(() => input.focus())
  const stash = () => props.onStash(input.value.trim())
  return (
    <span class="changes-stash">
      <input
        ref={input}
        class="g-input"
        aria-label="Stash message"
        placeholder="Message (optional)"
        spellcheck={false}
        autocomplete="off"
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Escape') props.onCancel()
          else if (!props.disabled) stash()
        }}
      />
      <Button variant="quiet" icon="archive" disabled={props.disabled} onClick={stash}>Stash</Button>
      <Button variant="quiet" onClick={() => props.onCancel()}>Cancel</Button>
    </span>
  )
}

function FileRow(props: { entry: Entry; side: Side; selected: boolean; busy: boolean; onSelect(): void; onToggle(): void; onDiscard?(): void }) {
  // Staging a conflicted file is how git hears it's resolved.
  const conflicted = () => props.entry.status === 'conflicted'
  return (
    <div class="changes-row" classList={{ selected: props.selected }} onClick={props.onSelect} title={props.entry.file.path}>
      <FileSummary
        path={props.entry.file.path}
        status={props.entry.status}
        additions={props.entry.file.additions}
        deletions={props.entry.file.deletions}
        stat={props.side === 'unstaged' || props.entry.file.unstaged == null}
      />
      <Show when={props.onDiscard}>
        {(onDiscard) => (
          <span class="changes-discard" onClick={(e) => e.stopPropagation()}>
            <ConfirmButton variant="quiet" icon="undo" title="Discard" confirmLabel="Discard?" disabled={props.busy} onConfirm={() => onDiscard()()} />
          </span>
        )}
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

function DiffView(props: {
  path: string
  side: Side
  status?: FileStatus
  diff: FileDiff | null
  notice: string | null
  busy: boolean
  /** Whether hunks can be discarded: the working tree's side, outside an operation, of a file git tracks. */
  discardable: boolean
  onLines(action: LinesAction, lines: number[]): void
  onOpen?(line?: number): void
}) {
  const lines = createMemo(() => diffLines(props.diff?.diff ?? ''))
  const deleted = () => props.status === 'deleted'
  const [picked, setPicked] = createSignal<ReadonlySet<number>>(new Set())
  // Where a shift-click's range starts: the last line ticked or unticked without shift.
  let anchor: number | undefined
  createEffect(on(() => props.diff, () => {
    setPicked(new Set<number>())
    anchor = undefined
  }))
  const onPick = (index: number, ticked: boolean, range: boolean) => {
    setPicked(pickLines(lines(), picked(), index, ticked, range ? anchor : undefined))
    if (!range || anchor == null) anchor = index
  }
  const pickedRows = () => [...picked()].sort((a, b) => a - b)
  const count = () => `${picked().size} line${picked().size === 1 ? '' : 's'}`
  const changeRows = (hunk: number) => {
    const rows: number[] = []
    for (let i = hunk + 1; i < lines().length && lines()[i]!.kind !== 'hunk'; i++) {
      if (isChange(lines()[i])) rows.push(i)
    }
    return rows
  }
  const move = () => (props.side === 'staged' ? { action: 'unstage', label: 'Unstage' } as const : { action: 'stage', label: 'Stage' } as const)
  const hunkAction = (_line: unknown, index: number) => (
    <>
      <Button variant="quiet" disabled={props.busy} onClick={() => props.onLines(move().action, changeRows(index))}>
        {`${move().label} hunk`}
      </Button>
      <Show when={props.discardable}>
        <ConfirmButton variant="quiet" confirmLabel="Discard hunk?" disabled={props.busy} onConfirm={() => props.onLines('discard', changeRows(index))}>
          Discard hunk
        </ConfirmButton>
      </Show>
    </>
  )
  const head = (
    <>
      <span class="diff-path">{props.path}</span>
      <span class="diff-side">{props.side === 'staged' ? 'staged' : 'working tree'}</span>
      <Show when={picked().size}>
        <span class="diff-line-actions">
          <Button variant="quiet" disabled={props.busy} onClick={() => props.onLines(move().action, pickedRows())}>
            {`${move().label} ${count()}`}
          </Button>
          <Show when={props.discardable}>
            <ConfirmButton variant="quiet" confirmLabel={`Discard ${count()}?`} disabled={props.busy} onConfirm={() => props.onLines('discard', pickedRows())}>
              {`Discard ${count()}`}
            </ConfirmButton>
          </Show>
        </span>
      </Show>
      <OpenInEditorButton rows={lines()} deleted={deleted()} onOpen={props.onOpen} />
    </>
  )
  return (
    <DiffFrame head={head} notice={props.notice} loaded={props.diff != null} empty={!lines().length}>
      <DiffLines
        rows={lines()}
        onOpen={deleted() ? undefined : props.onOpen}
        hunkAction={props.diff?.lineControls ? hunkAction : undefined}
        selection={props.diff?.lineControls ? { picked: picked(), onPick } : undefined}
      />
    </DiffFrame>
  )
}
