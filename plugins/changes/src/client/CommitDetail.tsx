import { createEffect, createMemo, createSignal, For, on, Show } from 'solid-js'
import { diffLines } from '@gouda/core/diff-lines.ts'
import { EmptyState, IconButton, Spinner } from '@gouda/ui/kit.tsx'
import type { CommitDetail as Detail, CommitFileChange } from '../contract/changes.ts'
import type { ChangesApi } from './api.ts'
import { DiffLines } from './DiffLines.tsx'
import { splitPath, statusLetter } from './model.ts'
import { OpenInEditorButton, type OpenInEditor } from './OpenInEditor.tsx'

/** A commit's message, author and date, its changed files, and the selected file's diff. */
export function CommitDetail(props: {
  api: ChangesApi
  worktreeId: string
  sha: string
  /** The project's GitHub repo, as `owner/name`, which Open on GitHub opens the commit on. */
  githubRepo?: string | null
  onOpenUrl?(url: string): void
  onOpenInEditor?: OpenInEditor
  onError(error: unknown): void
}) {
  const [detail, setDetail] = createSignal<Detail | null>(null)
  const [file, setFile] = createSignal<CommitFileChange | null>(null)
  const [diff, setDiff] = createSignal<string | null>(null)
  const base = () => `/v1/worktrees/${props.worktreeId}/changes/commits/${props.sha}`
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
  const parts = () => splitPath(props.file.path)
  return (
    <div class="changes-row" classList={{ selected: props.selected }} onClick={props.onSelect} title={props.file.path}>
      <span class="changes-status" data-status={props.file.status}>{statusLetter(props.file.status)}</span>
      <span class="changes-path">
        <span class="changes-name">{parts().name}</span>
        <span class="changes-dir">{parts().dir}</span>
      </span>
      <span class="changes-stat">
        <Show when={props.file.additions}><span class="add">+{props.file.additions}</span></Show>
        <Show when={props.file.deletions}><span class="del">−{props.file.deletions}</span></Show>
      </span>
    </div>
  )
}

/** A file's diff in a commit. A file the worktree no longer has can't be opened. */
function CommitDiff(props: { file: CommitFileChange; diff: string | null; onOpen?(line?: number): void }) {
  const lines = createMemo(() => diffLines(props.diff ?? ''))
  const gone = () => !props.file.onDisk
  return (
    <div class="diff">
      <div class="diff-head">
        <span class="diff-path">{props.file.path}</span>
        <Show when={props.file.from}>{(from) => <span class="diff-side">from {from()}</span>}</Show>
        <OpenInEditorButton rows={lines()} deleted={gone()} onOpen={props.onOpen} />
      </div>
      <Show when={props.diff != null} fallback={<div class="changes-loading"><Spinner /></div>}>
        <Show when={lines().length} fallback={<div class="diff-empty">No textual changes.</div>}>
          <div class="diff-body">
            <DiffLines rows={lines()} onOpen={gone() ? undefined : props.onOpen} />
          </div>
        </Show>
      </Show>
    </div>
  )
}
