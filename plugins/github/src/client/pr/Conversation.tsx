import { createMemo, For, Match, Show, Switch, type Accessor, type JSX } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Avatar, Badge, Button, IconButton, Kbd } from '@gouda/ui/kit.tsx'
import type { PullCommit, ReviewEvent, Thread, ThreadComment } from '../../contract.ts'
import { HtmlBody, htmlText } from './HtmlBody.tsx'
import { createDraft, createNear } from './lazy.ts'
import { MentionTextarea } from './Mentions.tsx'
import { avatarUrl, conversationEntries, hasRenderableBody, pendingPlace, reviewAction, threadComments, type ConversationEntry } from './model.ts'
import type { Pull } from './state.ts'

const NOT_DRAWN = 'Shown when you scroll to it.'

export type ThreadSnippet = (thread: Thread) => JSX.Element

/** The comment box, the review box, then every comment, review, commit and file thread, oldest first. */
export function Conversation(props: { pull: Pull; onOpen(url: string): void; snippet?: ThreadSnippet }) {
  const key = `${props.pull.repo}/${props.pull.number}`
  const [comment, setComment] = createDraft(`pr-comment:${key}`)
  const [review, setReview] = createDraft(`review-body:${key}`)
  const entries = createMemo(() => conversationEntries(props.pull.detail()))
  const keys = createMemo(() => entries().map((entry) => entry.key))
  const byKey = createMemo(() => new Map(entries().map((entry) => [entry.key, entry])))
  const busy = () => props.pull.busy() != null

  const submitComment = async () => {
    const body = comment().trim()
    if (!body || busy()) return
    if (await props.pull.run('comment', () => props.pull.post('/comments', { body }))) setComment('')
  }
  const pending = () => props.pull.pending()
  const canSay = () => !!review().trim() || pending().length > 0
  const submitReview = async (event: ReviewEvent) => {
    const body = review().trim()
    if ((event !== 'APPROVE' && !canSay()) || busy()) return
    if (await props.pull.run('review', () => props.pull.post('/reviews', { event, body }))) setReview('')
  }

  return (
    <div class="pr-conversation">
      <Composer pull={props.pull} placeholder="Leave a comment…" value={comment()} onInput={setComment} onSubmit={() => void submitComment()} busy={busy()}>
        <Button variant="filled" disabled={busy() || !comment().trim()} onClick={() => void submitComment()}>Comment</Button>
      </Composer>
      <div class="pr-review" role="group" aria-label="Your review">
        <Show when={pending().length}>
          <div class="pr-pending">
            <span class="g-label">{pending().length} pending comment{pending().length === 1 ? '' : 's'}</span>
            <ul class="pr-pending-list">
              <For each={pending()}>
                {(comment) => (
                  <li class="pr-pending-row">
                    <button type="button" class="pr-link" title={comment.path} onClick={() => props.pull.openFile(comment.path, { side: comment.side, number: comment.line })}>
                      {pendingPlace(comment)}
                    </button>
                    <span class="pr-pending-body">{comment.body}</span>
                    <IconButton icon="trash" title="Discard" size={12} onClick={() => props.pull.discardPending(comment.id)} />
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>
        <Composer pull={props.pull} placeholder="Leave a review comment…" value={review()} onInput={setReview} onSubmit={() => void submitReview('COMMENT')} busy={busy()}>
          <Button disabled={busy()} onClick={() => void submitReview('APPROVE')}>Approve</Button>
          <Button disabled={busy() || !canSay()} onClick={() => void submitReview('REQUEST_CHANGES')}>Request changes</Button>
          <Button variant="filled" disabled={busy() || !canSay()} onClick={() => void submitReview('COMMENT')}>Comment</Button>
        </Composer>
      </div>
      <ol class="pr-timeline" aria-label="Pull request conversation">
        <For each={keys()} fallback={<li class="muted">No comments or commits.</li>}>
          {(key) => (
            <Show when={byKey().get(key)}>
              {(entry) => <Turn entry={entry()} pull={props.pull} onOpen={props.onOpen} snippet={props.snippet} />}
            </Show>
          )}
        </For>
      </ol>
    </div>
  )
}

function Composer(props: { pull: Pull; placeholder: string; value: string; onInput(value: string): void; onSubmit(): void; busy: boolean; children: JSX.Element }) {
  return (
    <div class="pr-composer">
      <MentionTextarea
        pull={props.pull}
        class="pr-textarea"
        rows={3}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.metaKey) {
            e.preventDefault()
            props.onSubmit()
          }
        }}
      />
      <div class="pr-composer-row">
        <span class="muted"><Kbd>⌘⏎</Kbd> to send</span>
        <div class="pr-actions">{props.children}</div>
      </div>
    </div>
  )
}

/** One entry, keyed so it keeps its element, and its body, across re-reads. */
function Turn(props: { entry: ConversationEntry; pull: Pull; onOpen(url: string): void; snippet?: ThreadSnippet }) {
  let el: HTMLLIElement | undefined
  const near = createNear(() => el)
  const as = <K extends ConversationEntry['kind']>(kind: K) => (props.entry.kind === kind ? (props.entry as Extract<ConversationEntry, { kind: K }>) : null)
  return (
    <li ref={el} class="pr-turn" data-key={props.entry.key}>
      <Switch>
        <Match when={as('comment')}>
          {(e) => <Card author={e().comment.author} action="commented" body={e().comment.body} createdAt={e().createdAt} near={near} onOpen={props.onOpen} />}
        </Match>
        <Match when={as('review')}>
          {(e) => <Card author={e().review.author} action={reviewAction(e().review.state)} body={e().review.body} state={e().review.state} createdAt={e().createdAt} near={near} onOpen={props.onOpen} />}
        </Match>
        <Match when={as('commit')}>{(e) => <CommitCard commit={e().commit} />}</Match>
        <Match when={as('thread')}>{(e) => <ThreadCard thread={e().thread} near={near} pull={props.pull} onOpen={props.onOpen} snippet={props.snippet} />}</Match>
      </Switch>
    </li>
  )
}

function Byline(props: { author: string | null | undefined; action: string; createdAt: number | null }) {
  return (
    <span class="pr-byline">
      <Show when={props.author}>{(login) => <Avatar src={avatarUrl(login())} alt="" />}</Show>
      <strong>{props.author ?? 'unknown'}</strong>
      <span class="muted">{props.action}</span>
      <Show when={relativeAge(props.createdAt)}>{(age) => <span class="muted">{age()}</span>}</Show>
    </span>
  )
}

const STRIPE: Record<string, string> = { APPROVED: 'ok', CHANGES_REQUESTED: 'danger' }

function Card(props: { author: string | null; action: string; body: string | null; state?: string | null; createdAt: number | null; near: Accessor<boolean>; onOpen(url: string): void }) {
  const hasBody = () => hasRenderableBody(props.body)
  return (
    <div class="pr-card" data-stripe={STRIPE[(props.state ?? '').toUpperCase()] ?? 'accent'}>
      <div class="pr-card-head">
        <Byline author={props.author} action={props.action} createdAt={props.createdAt} />
        <Show when={hasBody()}>
          <IconButton icon="copy" title="Copy comment" size={12} onClick={() => void navigator.clipboard?.writeText(htmlText(props.body!))} />
        </Show>
      </div>
      <Show when={hasBody()}>
        <Show when={props.near()} fallback={<span class="muted">{NOT_DRAWN}</span>}>
          <HtmlBody html={props.body!} onOpen={props.onOpen} />
        </Show>
      </Show>
    </div>
  )
}

function CommitCard(props: { commit: PullCommit }) {
  return (
    <div class="pr-card" data-kind="commit">
      <div class="pr-card-head">
        <span class="pr-byline">
          <Show when={props.commit.authorLogin}>{(login) => <Avatar src={avatarUrl(login())} alt="" />}</Show>
          <Badge tone="accent">{props.commit.sha.slice(0, 7)}</Badge>
          <span class="pr-commit-message">{props.commit.message || 'No commit message.'}</span>
        </span>
      </div>
      <span class="pr-byline muted">
        <span>{props.commit.author ?? props.commit.authorLogin ?? 'unknown'}</span>
        <Show when={relativeAge(props.commit.committedAt)}>{(age) => <span>{age()}</span>}</Show>
      </span>
    </div>
  )
}

function ThreadCard(props: { thread: Thread; near: Accessor<boolean>; pull: Pull; onOpen(url: string): void; snippet?: ThreadSnippet }) {
  const comments = createMemo(() => threadComments(props.thread))
  const path = () => props.thread.path ?? 'Unknown file'
  const fileName = () => path().split('/').pop() || path()
  return (
    <div class="pr-card" data-stripe="accent">
      <div class="pr-card-head">
        <Byline author={comments()[0]?.author} action="commented" createdAt={comments()[0]?.createdAt ?? null} />
        <Show when={props.thread.resolved}><Badge tone="ok">Resolved</Badge></Show>
      </div>
      <button type="button" class="pr-link" title={path()} onClick={() => props.thread.path && props.pull.openFile(props.thread.path, props.thread.line != null ? { side: props.thread.side === 'LEFT' ? 'LEFT' : 'RIGHT', number: props.thread.line } : undefined)}>
        {fileName()}{props.thread.line != null ? `, line ${props.thread.line}` : ''}
      </button>
      <Show when={props.near() && props.snippet}>{props.snippet!(props.thread)}</Show>
      <For each={comments()}>
        {(comment, index) => <ThreadReply comment={comment} first={index() === 0} near={props.near} onOpen={props.onOpen} />}
      </For>
    </div>
  )
}

function ThreadReply(props: { comment: ThreadComment; first: boolean; near: Accessor<boolean>; onOpen(url: string): void }) {
  return (
    <div class="pr-reply">
      <Show when={!props.first}><Byline author={props.comment.author} action="commented" createdAt={props.comment.createdAt} /></Show>
      <Show when={hasRenderableBody(props.comment.body)} fallback={<span class="muted">No content.</span>}>
        <Show when={props.near()} fallback={<span class="muted">{NOT_DRAWN}</span>}>
          <HtmlBody html={props.comment.body!} onOpen={props.onOpen} />
        </Show>
      </Show>
    </div>
  )
}
