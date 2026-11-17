import { createMemo, createSignal, For, Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Badge, Button, IconButton } from '@gouda/ui/kit.tsx'
import { diffLines, type DiffLine } from '@gouda/core/diff-lines.ts'
import { withGaps, type DiffRow } from '@gouda/plugin-changes/client/model.ts'
import type { PendingComment, PullFile, Side, Thread } from '../../contract.ts'
import { HtmlBody } from './HtmlBody.tsx'
import { createDraft } from './lazy.ts'
import { MentionTextarea } from './Mentions.tsx'
import { avatarUrl, hasRenderableBody, threadComments } from './model.ts'
import type { LineExtras } from './PrDiff.tsx'
import type { Pull } from './state.ts'


const sideOf = (thread: Thread): Side => (thread.side === 'LEFT' ? 'LEFT' : 'RIGHT')

/** The keys a diff line answers to: its new-side line on the right, its old-side line on the left. */
const lineKeys = (line: DiffLine): string[] => {
  if (line.kind === 'add') return [`RIGHT:${line.new}`]
  if (line.kind === 'del') return [`LEFT:${line.old}`]
  if (line.kind === 'context') return [`RIGHT:${line.new}`, `LEFT:${line.old}`]
  return []
}

/** Where a side and line sit in a file's rows, or -1 when the diff doesn't show that line. */
export function lineIndex(rows: DiffRow[], side: Side, line: number): number {
  return rows.findIndex((row) => row.kind !== 'gap' && lineKeys(row).includes(`${side}:${line}`))
}

/** Up to five diff lines ending at a thread's line, or null when the diff can't supply them. */
export function snippetLines(file: PullFile | undefined, thread: Thread): DiffLine[] | null {
  if (!file?.patch || thread.line == null) return null
  const rows = withGaps(diffLines(file.patch))
  const at = lineIndex(rows, sideOf(thread), thread.line)
  if (at < 0) return null
  const lines: DiffLine[] = []
  for (let i = at; i >= 0 && lines.length < 5; i--) {
    const row = rows[i]!
    if (row.kind === 'gap' || row.kind === 'hunk' || row.kind === 'note') break
    lines.unshift(row)
  }
  return lines
}

const snippetText = (line: DiffLine) => {
  const marker = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '
  const gutter = `${'old' in line ? line.old : ''}`.padStart(5) + `${'new' in line ? line.new : ''}`.padStart(6)
  return `${gutter} ${marker} ${line.text}`
}

/** The few lines of code a file thread is about, cut from the diff. */
export function ThreadSnippet(props: { pull: Pull; thread: Thread }) {
  const lines = () => snippetLines(props.pull.files().find((f) => f.path === props.thread.path), props.thread)
  return (
    <Show when={!props.pull.filesLoading()}>
      <Show when={lines()} fallback={<span class="muted">Snippet unavailable.</span>}>
        {(shown) => <pre class="pr-snippet">{shown().map(snippetText).join('\n')}</pre>}
      </Show>
    </Show>
  )
}

/** Inline threads and the new-comment box for the PR diff, as extras for each file's lines. */
export function createThreadExtras(pull: Pull, onOpen: (url: string) => void): (file: PullFile) => LineExtras {
  const [resolvedOverride, setResolvedOverride] = createSignal(new Map<string, boolean>())
  const [composing, setComposing] = createSignal<{ path: string; side: Side; line: number } | null>(null)
  const byFile = createMemo(() => {
    const map = new Map<string, Map<string, Thread[]>>()
    for (const thread of pull.detail()?.threads ?? []) {
      if (!thread.path || thread.line == null || !thread.comments.length) continue
      const lines = map.get(thread.path) ?? new Map<string, Thread[]>()
      const key = `${sideOf(thread)}:${thread.line}`
      lines.set(key, [...(lines.get(key) ?? []), thread])
      map.set(thread.path, lines)
    }
    return map
  })
  const resolved = (thread: Thread) => resolvedOverride().get(thread.threadId) ?? thread.resolved
  const setResolved = (thread: Thread, next: boolean) => {
    setResolvedOverride((current) => new Map(current).set(thread.threadId, next))
    pull.post(`/threads/${encodeURIComponent(thread.threadId)}/resolve`, { resolved: next }).catch((error) => {
      setResolvedOverride((current) => {
        const copy = new Map(current)
        copy.delete(thread.threadId)
        return copy
      })
      pull.setActionFailure(error)
    })
  }
  const anchorOf = (line: DiffLine): { side: Side; line: number } | null =>
    line.kind === 'del' ? { side: 'LEFT', line: line.old } : line.kind === 'add' || line.kind === 'context' ? { side: 'RIGHT', line: line.new } : null

  return (file) => ({
    gutter: (line) => {
      const anchor = anchorOf(line)
      return (
        <Show when={anchor && pull.pull()?.headSha}>
          <IconButton icon="plus" title="Comment on this line" size={11} onClick={() => setComposing({ path: file.path, ...anchor! })} />
        </Show>
      )
    },
    below: (line) => {
      const threads = () => lineKeys(line).flatMap((key) => byFile().get(file.path)?.get(key) ?? [])
      const pending = () => pull.pending().filter((c) => c.path === file.path && lineKeys(line).includes(`${c.side}:${c.line}`))
      const anchor = anchorOf(line)
      const open = () => {
        const c = composing()
        return c != null && anchor != null && c.path === file.path && c.side === anchor.side && c.line === anchor.line
      }
      return (
        <>
          <For each={threads()}>
            {(thread) => <InlineThread pull={pull} thread={thread} resolved={resolved(thread)} onResolve={(next) => setResolved(thread, next)} onOpen={onOpen} />}
          </For>
          <For each={pending()}>{(comment) => <PendingCard pull={pull} comment={comment} />}</For>
          <Show when={open()}>
            <LineComposer pull={pull} path={file.path} side={anchor!.side} line={anchor!.line} onDone={() => setComposing(null)} />
          </Show>
        </>
      )
    },
  })
}

function InlineThread(props: { pull: Pull; thread: Thread; resolved: boolean; onResolve(next: boolean): void; onOpen(url: string): void }) {
  const [hidden, setHidden] = createSignal<boolean | null>(null)
  const collapsed = () => hidden() ?? props.resolved
  const comments = createMemo(() => threadComments(props.thread))
  const [reply, setReply] = createDraft(`thread-reply:${props.pull.repo}/${props.pull.number}/${props.thread.threadId}`)
  const [replying, setReplying] = createSignal(false)
  const send = async () => {
    const body = reply().trim()
    const first = comments()[0]?.databaseId
    if (!body || first == null || replying()) return
    setReplying(true)
    try {
      await props.pull.post(`/review-comments/${first}/replies`, { body })
      setReply('')
      await props.pull.load()
    } catch (error) {
      props.pull.setActionFailure(error)
    } finally {
      setReplying(false)
    }
  }
  return (
    <div class="pr-thread" data-resolved={props.resolved ? '' : undefined} aria-label={`Thread on line ${props.thread.line}`}>
      <div class="pr-thread-head">
        <Badge tone={props.resolved ? 'ok' : 'warn'}>{props.resolved ? 'Resolved' : 'Unresolved'}</Badge>
        <span class="muted">{comments().length} comment{comments().length === 1 ? '' : 's'}</span>
        <span class="pr-thread-actions">
          <Button variant="quiet" onClick={() => props.onResolve(!props.resolved)}>{props.resolved ? 'Unresolve' : 'Resolve'}</Button>
          <Button variant="quiet" onClick={() => setHidden(!collapsed())}>{collapsed() ? 'Show' : 'Hide'}</Button>
        </span>
      </div>
      <Show when={!collapsed()}>
        <For each={comments()}>
          {(comment) => (
            <div class="pr-reply">
              <span class="pr-byline">
                <Show when={comment.author}>{(login) => <img class="g-avatar" src={avatarUrl(login())} alt="" width={16} height={16} />}</Show>
                <strong>{comment.author ?? 'unknown'}</strong>
                <Show when={relativeAge(comment.createdAt)}>{(age) => <span class="muted">{age()}</span>}</Show>
              </span>
              <Show when={hasRenderableBody(comment.body)} fallback={<span class="muted">No content.</span>}>
                <HtmlBody html={comment.body!} onOpen={props.onOpen} />
              </Show>
            </div>
          )}
        </For>
        <MentionTextarea
          pull={props.pull}
          class="pr-textarea"
          rows={2}
          placeholder="Reply…"
          aria-label="Reply"
          value={reply()}
          onInput={(e) => setReply(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.metaKey) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div class="pr-actions">
          <Button variant="filled" disabled={replying() || !reply().trim()} onClick={() => void send()}>{replying() ? 'Replying…' : 'Reply'}</Button>
        </div>
      </Show>
    </div>
  )
}

/** A line comment held for the next review, where it will land. */
function PendingCard(props: { pull: Pull; comment: PendingComment }) {
  return (
    <div class="pr-thread" data-pending="" aria-label={`Pending comment on line ${props.comment.line}`}>
      <div class="pr-thread-head">
        <Badge tone="accent">Pending</Badge>
        <span class="pr-thread-actions">
          <IconButton icon="trash" title="Discard" size={12} onClick={() => props.pull.discardPending(props.comment.id)} />
        </span>
      </div>
      <div class="pr-pending-body">{props.comment.body}</div>
    </div>
  )
}

function LineComposer(props: { pull: Pull; path: string; side: Side; line: number; onDone(): void }) {
  const [body, setBody] = createSignal('')
  const [sending, setSending] = createSignal<'review' | 'now' | null>(null)
  /** Holds the comment for the review, or posts it on its own straight away. */
  const send = async (to: 'review' | 'now') => {
    const text = body().trim()
    if (!text || sending()) return
    setSending(to)
    try {
      const comment = { body: text, path: props.path, line: props.line, side: props.side }
      if (to === 'review') {
        await props.pull.post('/pending-comments', comment)
        props.onDone()
        await props.pull.loadPending()
      } else {
        await props.pull.post('/review-comments', comment)
        props.onDone()
        await props.pull.load()
      }
    } catch (error) {
      props.pull.setActionFailure(error)
    } finally {
      setSending(null)
    }
  }
  return (
    <div class="pr-thread">
      <MentionTextarea
        pull={props.pull}
        class="pr-textarea"
        rows={3}
        placeholder="Comment on this line…"
        aria-label="Comment on this line…"
        ref={(el) => queueMicrotask(() => el.focus())}
        value={body()}
        onInput={(e) => setBody(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.metaKey) {
            e.preventDefault()
            void send(props.pull.pending().length ? 'review' : 'now')
          }
          if (e.key === 'Escape') props.onDone()
        }}
      />
      <div class="pr-actions">
        <Button variant="quiet" onClick={() => props.onDone()}>Cancel</Button>
        <Button disabled={sending() != null || !body().trim()} onClick={() => void send('now')}>{sending() === 'now' ? 'Commenting…' : 'Comment now'}</Button>
        <Button variant="filled" disabled={sending() != null || !body().trim()} onClick={() => void send('review')}>{sending() === 'review' ? 'Adding…' : 'Add to review'}</Button>
      </div>
    </div>
  )
}
