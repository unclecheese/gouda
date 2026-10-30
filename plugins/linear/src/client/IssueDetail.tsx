import { createSignal, For, Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Badge, Button, Chip, Facts, Icon, IconButton, Kbd, Tabs, type Fact, type IconName, type Tone } from '@gouda/ui/kit.tsx'
import type { SourceDetail } from '@gouda/plugin-sources/contract.ts'
import type { SourceDetailProps } from '@gouda/plugin-sources/client/view.ts'
import type { LinearActivityKind, LinearComment, LinearIssueDetail, LinearRelatedIssue, LinearStateType } from '../contract.ts'
import { Markdown } from './markdown.tsx'
import { stateIcon } from './states.ts'

type Tab = 'overview' | 'activity' | 'comments'

const STATE_TONES: Partial<Record<LinearStateType, Tone>> = { triage: 'warn', started: 'accent', completed: 'ok', canceled: 'muted', duplicate: 'muted' }

const ACTIVITY_ICONS: Record<LinearActivityKind, IconName> = { created: 'plus', state: 'circle-dot', assignee: 'history', label: 'paperclip', title: 'square-pen' }

// An attachment's source, named when it's one people know by name.
const SOURCE_NAMES: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', slack: 'Slack', figma: 'Figma' }

const isDone = (issue: LinearRelatedIssue) => issue.state?.type === 'completed' || issue.state?.type === 'canceled' || issue.state?.type === 'duplicate'

/** A date alone (`2026-10-31`) is that day where you are, not midnight in Greenwich. */
const dayOf = (value: string | number) =>
  new Date(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00` : value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** A Linear issue's state, in the detail's header. */
export function LinearStatus(props: { item: SourceDetail }) {
  const issue = () => props.item.detail as LinearIssueDetail
  return (
    <span class="lin-status">
      <Badge tone={STATE_TONES[issue().state.type] ?? 'neutral'}>{issue().state.name}</Badge>
      <Show when={issue().priority > 0}><Badge tone={issue().priority === 1 ? 'danger' : 'muted'}>{issue().priorityLabel}</Badge></Show>
    </span>
  )
}

/** A Linear issue read in full: Overview, Activity and Comments. */
export function LinearDetail(props: SourceDetailProps) {
  const issue = () => props.item.detail as LinearIssueDetail
  const [tab, setTab] = createSignal<Tab>('overview')
  return (
    <div class="lin-detail">
      <Tabs
        label="Issue sections"
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'activity', label: 'Activity' },
          { id: 'comments', label: issue().comments.length ? `Comments (${issue().comments.length})` : 'Comments' },
        ]}
        active={tab()}
        onChange={setTab}
      />
      <div class="lin-panel" role="tabpanel" aria-label={tab()}>
        <Show when={tab() === 'overview'}><Overview {...props} issue={issue()} /></Show>
        <Show when={tab() === 'activity'}><Activity issue={issue()} /></Show>
        <Show when={tab() === 'comments'}><Comments {...props} issue={issue()} /></Show>
      </div>
    </div>
  )
}

function Overview(props: SourceDetailProps & { issue: LinearIssueDetail }) {
  const facts = (): Fact[] => {
    const issue = props.issue
    return [
      issue.assignee ? { label: 'Assignee', value: issue.assignee } : null,
      issue.creator ? { label: 'Opened by', value: `${issue.creator} ${relativeAge(issue.createdAt)}`.trim() } : null,
      issue.estimate != null ? { label: 'Estimate', value: `${issue.estimate} point${issue.estimate === 1 ? '' : 's'}` } : null,
      issue.cycle ? { label: 'Cycle', value: issue.cycle.endsAt ? `Cycle ${issue.cycle.number}, ends ${dayOf(issue.cycle.endsAt)}` : `Cycle ${issue.cycle.number}` } : null,
      issue.dueDate ? { label: 'Due', value: dayOf(issue.dueDate) } : null,
      issue.team ? { label: 'Team', value: issue.team.name } : null,
      issue.project ? { label: 'Project', value: issue.project } : null,
    ].filter((fact) => fact !== null)
  }
  const done = () => props.issue.children.filter(isDone).length

  return (
    <div class="lin-overview">
      <Show when={props.issue.labels.length}>
        <div class="lin-labels" aria-label="Labels">
          <For each={props.issue.labels}>{(label) => <Chip colour={label.color}>{label.name}</Chip>}</For>
        </div>
      </Show>
      <Show when={props.issue.description} fallback={<p class="lin-muted">No description.</p>}>
        {(description) => <Markdown text={description()} onOpen={props.onOpen} />}
      </Show>
      <Show when={props.issue.branchName}>
        {(branch) => (
          <div class="lin-branch">
            <Icon name="git-branch" size={12} />
            <span class="lin-branch-name">{branch()}</span>
            <IconButton icon="copy" title="Copy the branch name" size={12} onClick={() => void navigator.clipboard?.writeText(branch())} />
          </div>
        )}
      </Show>
      <Show when={facts().length}>
        <Facts items={facts()} />
      </Show>
      <Show when={props.issue.attachments.length}>
        <section class="lin-group" aria-label="Links">
          <h3 class="g-label">Links</h3>
          <For each={props.issue.attachments}>
            {(link) => (
              <button type="button" class="lin-related" onClick={() => props.onOpen(link.url)}>
                <Icon name="external-link" size={12} />
                <span class="lin-related-title">{link.title}</span>
                <Show when={SOURCE_NAMES[link.source ?? ''] ?? link.subtitle}>{(meta) => <span class="lin-muted">{meta()}</span>}</Show>
              </button>
            )}
          </For>
        </section>
      </Show>
      <Show when={props.issue.relations.length}>
        <section class="lin-group" aria-label="Relations">
          <h3 class="g-label">Relations</h3>
          <For each={props.issue.relations}>
            {(relation) => <Related issue={relation.issue} meta={relation.label} onOpenItem={props.onOpenItem} />}
          </For>
        </section>
      </Show>
      <Show when={props.issue.parent}>
        {(parent) => (
          <section class="lin-group" aria-label="Parent">
            <h3 class="g-label">Parent</h3>
            <Related issue={parent()} onOpenItem={props.onOpenItem} />
          </section>
        )}
      </Show>
      <Show when={props.issue.children.length}>
        <section class="lin-group" aria-label="Sub-issues">
          <h3 class="g-label">Sub-issues</h3>
          <span class="lin-muted">{done()} of {props.issue.children.length} done</span>
          <For each={props.issue.children}>{(child) => <Related issue={child} onOpenItem={props.onOpenItem} />}</For>
        </section>
      </Show>
    </div>
  )
}

function Related(props: { issue: LinearRelatedIssue; meta?: string; onOpenItem(identifier: string): void }) {
  return (
    <button type="button" class="lin-related" data-done={isDone(props.issue) ? '' : undefined} onClick={() => props.onOpenItem(props.issue.identifier)}>
      <span class="lin-state" title={props.issue.state?.name} style={{ color: props.issue.state?.color }}>
        <Icon name={stateIcon(props.issue.state?.type ?? '')} size={12} />
      </span>
      <span class="lin-identifier">{props.issue.identifier}</span>
      <span class="lin-related-title">{props.issue.title}</span>
      <Show when={props.meta}>{(meta) => <span class="lin-muted">{meta()}</span>}</Show>
    </button>
  )
}

function Activity(props: { issue: LinearIssueDetail }) {
  return (
    <ol class="lin-activity" aria-label="Activity">
      <For each={props.issue.activity} fallback={<li class="lin-muted">No activity yet.</li>}>
        {(entry) => (
          <li class="lin-activity-row">
            <span class="lin-activity-icon" style={{ color: entry.color ?? undefined }}><Icon name={ACTIVITY_ICONS[entry.kind]} size={12} /></span>
            <span>
              <Show when={entry.actor}>{(actor) => <strong>{actor()} </strong>}</Show>
              {entry.text}
            </span>
            <span class="lin-muted">{relativeAge(entry.createdAt)}</span>
          </li>
        )}
      </For>
    </ol>
  )
}

function Comments(props: SourceDetailProps & { issue: LinearIssueDetail }) {
  const [replyingTo, setReplyingTo] = createSignal<string | null>(null)
  const top = () => props.issue.comments.filter((comment) => !comment.parentId)
  const repliesTo = (id: string) => props.issue.comments.filter((comment) => comment.parentId === id)

  const comment = (entry: LinearComment) => (
    <li class="lin-comment">
      <div class="lin-comment-head">
        <strong>{entry.author ?? 'Someone'}</strong>
        <span class="lin-muted">{relativeAge(entry.createdAt)}</span>
      </div>
      <Markdown text={entry.body} onOpen={props.onOpen} />
    </li>
  )

  return (
    <div class="lin-comments">
      <ol class="lin-thread-list" aria-label="Comments">
        <For each={top()} fallback={<li class="lin-muted">No comments yet.</li>}>
          {(entry) => (
            <li class="lin-thread">
              <ol class="lin-thread-comments">
                {comment(entry)}
                <For each={repliesTo(entry.id)}>{comment}</For>
              </ol>
              <Show
                when={replyingTo() === entry.id}
                fallback={<Button variant="quiet" onClick={() => setReplyingTo(entry.id)}>Reply</Button>}
              >
                <Composer
                  placeholder="Write a reply…"
                  submit="Reply"
                  posting={props.posting}
                  failure={props.postFailure}
                  onSubmit={async (body) => {
                    const posted = await props.comment(body, entry.id)
                    if (posted) setReplyingTo(null)
                    return posted
                  }}
                  onCancel={() => setReplyingTo(null)}
                />
              </Show>
            </li>
          )}
        </For>
      </ol>
      <Show when={!replyingTo()}>
        <Composer placeholder="Leave a comment…" submit="Comment" posting={props.posting} failure={props.postFailure} onSubmit={(body) => props.comment(body)} />
      </Show>
    </div>
  )
}

function Composer(props: {
  placeholder: string
  submit: string
  posting: boolean
  failure: string | null
  onSubmit(body: string): Promise<boolean>
  onCancel?(): void
}) {
  const [body, setBody] = createSignal('')
  const send = async () => {
    const text = body().trim()
    if (!text || props.posting) return
    if (await props.onSubmit(text)) setBody('')
  }
  return (
    <div class="lin-composer">
      <textarea
        class="lin-textarea"
        rows={3}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        value={body()}
        disabled={props.posting}
        onInput={(e) => setBody(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.metaKey) {
            e.preventDefault()
            void send()
          }
        }}
      />
      <Show when={props.failure}>{(failure) => <p class="lin-failure" role="alert">{failure()}</p>}</Show>
      <div class="lin-composer-row">
        <span class="lin-muted"><Kbd>⌘⏎</Kbd> to send</span>
        <span class="lin-actions">
          <Show when={props.onCancel}><Button variant="quiet" disabled={props.posting} onClick={() => props.onCancel!()}>Cancel</Button></Show>
          <Button variant="filled" disabled={props.posting || !body().trim()} onClick={() => void send()}>{props.submit}</Button>
        </span>
      </div>
    </div>
  )
}
