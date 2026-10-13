import { createEffect, createMemo, createSignal, For, on, Show, type JSX } from 'solid-js'
import { diffLines } from '@gouda/core/diff-lines.ts'
import { EmptyState, IconButton, Spinner } from '@gouda/ui/kit.tsx'
import type { CommitDetail as Detail, CommitFileChange } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { DiffFrame } from './DiffFrame.tsx'
import { DiffLines } from './DiffLines.tsx'
import { FileSummary } from './FileSummary.tsx'
import { OpenInEditorButton, type OpenInEditor } from './OpenInEditor.tsx'

/** A commit's message, author and date, its changed files, and the selected file's diff. A stash shows the same way. */
export function CommitDetail(props: {
  api: ChangesApi
  /** Where the detail is read, such as a commit's or a stash's, with each file's diff under its `/diff`. */
  route: string
  /** Buttons beside the commit's details, such as a stash's Apply and Pop. */
  actions?: JSX.Element
  /** The project's GitHub repo, as `owner/name`, which Open on GitHub opens the commit on. */
  githubRepo?: string | null
  onOpenUrl?(url: string): void
  onOpenInEditor?: OpenInEditor
  onError(error: unknown): void
}) {
  const [detail, setDetail] = createSignal<Detail | null>(null)
  const [file, setFile] = createSignal<CommitFileChange | null>(null)
  const [diff, setDiff] = createSignal<string | null>(null)
  const base = () => props.route
  const subject = () => detail()?.message.split('\n', 1)[0] ?? ''
  const body = () => detail()?.message.split('\n').slice(1).join('\n').trim() ?? ''

  createEffect(on(base, async (route) => {
    setDetail(null)
    setFile(null)
    try {
      const next = await props.api.get<Detail>(route)
      if (route !== base()) return
      setDetail(next)
      setFile(next.files[0] ?? null)
    } catch (error) {
      props.onError(error)
    }
  }))

  createEffect(on(file, async (current) => {
    setDiff(null)
    if (!current) return
    const query = new URLSearchParams(current.from ? { path: current.path, from: current.from } : { path: current.path })
    const route = `${base()}/diff?${query}`
    try {
      const { diff: text } = await props.api.get<{ diff: string }>(route)
      if (file() === current) setDiff(text)
    } catch (error) {
      props.onError(error)
    }
  }))

  return (
    <div class="commit-detail">
      <Show when={detail()} fallback={<div class="changes-loading"><Spinner /></div>}>
        {(commit) => (
          <>
            <div class="commit-detail-head">
              <div class="commit-detail-subject">{subject()}</div>
              <Show when={body()}><div class="commit-detail-body">{body()}</div></Show>
              <div class="commit-detail-meta">
                <span class="commit-detail-author">{commit().author}</span>
                <span class="commit-detail-email">&lt;{commit().email}&gt;</span>
                <span class="commit-detail-date">{new Date(commit().at).toLocaleString()}</span>
                <span class="history-sha">{commit().sha.slice(0, 7)}</span>
                <IconButton icon="copy" title="Copy SHA" size={13} onClick={() => void navigator.clipboard?.writeText(commit().sha).catch(() => {})} />
                <Show when={props.githubRepo && props.onOpenUrl}>
                  <IconButton icon="github" title="Open on GitHub" size={13} onClick={() => props.onOpenUrl?.(`https://github.com/${props.githubRepo}/commit/${commit().sha}`)} />
                </Show>
              </div>
              <Show when={props.actions}><div class="commit-detail-actions">{props.actions}</div></Show>
            </div>
            <Show when={commit().files.length} fallback={<EmptyState icon="git-commit" title="No changes" body="This commit changes no files." />}>
              <div class="commit-detail-files">
                <For each={commit().files}>
                  {(entry) => <CommitFileRow file={entry} selected={file() === entry} onSelect={() => setFile(entry)} />}
                </For>
              </div>
              <Show when={file()}>
                {(current) => (
                  <CommitDiff
                    file={current()}
                    diff={diff()}
                    onOpen={props.onOpenInEditor && ((line) => props.onOpenInEditor?.(current().path, line, commit().sha))}
                  />
                )}
              </Show>
            </Show>
          </>
        )}
      </Show>
    </div>
  )
}

function CommitFileRow(props: { file: CommitFileChange; selected: boolean; onSelect(): void }) {
  return (
    <div class="changes-row" classList={{ selected: props.selected }} onClick={props.onSelect} title={props.file.path}>
      <FileSummary path={props.file.path} status={props.file.status} additions={props.file.additions} deletions={props.file.deletions} stat />
    </div>
  )
}

/**
 * A file's diff in a commit. A file the worktree no longer has can't be opened, nor can a stash's untracked file,
 * which the commit's own tree doesn't have to number its lines. `gone` says otherwise where the diff is of the worktree.
 */
export function CommitDiff(props: { file: CommitFileChange; diff: string | null; gone?: boolean; onOpen?(line?: number): void }) {
  const lines = createMemo(() => diffLines(props.diff ?? ''))
  const gone = () => props.gone ?? (!props.file.onDisk || props.file.status === 'untracked')
  const head = (
    <>
      <span class="diff-path">{props.file.path}</span>
      <Show when={props.file.from}>{(from) => <span class="diff-side">from {from()}</span>}</Show>
      <OpenInEditorButton rows={lines()} deleted={gone()} onOpen={props.onOpen} />
    </>
  )
  return (
    <DiffFrame head={head} loaded={props.diff != null} empty={!lines().length}>
      <DiffLines rows={lines()} onOpen={gone() ? undefined : props.onOpen} />
    </DiffFrame>
  )
}
