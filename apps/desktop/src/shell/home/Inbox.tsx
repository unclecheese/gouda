import { createMemo, createSignal, For, Show } from 'solid-js'
import type { RequestResolution } from '@gouda/plugin-agents/contract/events.ts'
import type { RequestEvent } from '@gouda/plugin-agents/contract/glance.ts'
import { answerRequest } from '@gouda/plugin-agents/client/api.ts'
import { formatDuration } from '@gouda/plugin-agents/client/model.ts'
import { useApp } from '../../state/app.tsx'
import { openExternal } from '../../state/dialogs.ts'
import { FILTER_OF, openOn, type HomeModel, type InboxFilter, type InboxItem, type InboxKind } from '../../state/home.ts'
import { goToSession } from '../../state/notifications.ts'
import { relativeTime } from '../../views/time.ts'

const KINDS: Record<InboxKind, { tag: string; tone: string }> = {
  input: { tag: 'Needs input', tone: 'warn' },
  failed: { tag: 'Failed', tone: 'bad' },
  checks: { tag: 'Checks failing', tone: 'bad' },
  conflict: { tag: 'Conflict', tone: 'bad' },
  changes: { tag: 'Changes requested', tone: 'warn' },
  review: { tag: 'Review', tone: 'accent' },
  finished: { tag: 'Finished', tone: 'good' },
}
const FILTERS: Array<[InboxFilter, string]> = [['all', 'All'], ['input', 'Input'], ['blocked', 'Blocked'], ['reviews', 'Reviews'], ['finished', 'Finished']]
const EMPTY: Record<InboxFilter, string> = {
  all: 'Nothing needs you.',
  input: 'No session is waiting on you.',
  blocked: 'Nothing is blocked.',
  reviews: 'No reviews waiting.',
  finished: 'No finished turns to read.',
}

type Answer = { label: string; resolution: RequestResolution }

/** The answers a request can take in one click: a permission's options, or the choices of a lone single-choice question. */
function answersOf(request: RequestEvent): Answer[] {
  if (request.kind === 'permission') return (request.options ?? []).map((option) => ({ label: option.label, resolution: { optionId: option.id } }))
  const [question, ...more] = request.questions ?? []
  if (request.kind !== 'question' || !question || more.length || question.multiple) return []
  return (question.options ?? []).map((option) => ({ label: option.label, resolution: { answers: { [question.id]: option.label } } }))
}

/** What a request asks, as a person reads it. */
function asked(request: RequestEvent): string {
  const questions = request.questions ?? []
  if (questions.length === 1) return questions[0]!.prompt
  return [request.title, request.detail].filter(Boolean).join('\n')
}

/** Everything across your projects that waits on you, by kind, most pressing first. Answers a question in a click. */
export function Inbox(props: { model: HomeModel }) {
  const app = useApp()
  const [filter, setFilter] = createSignal<InboxFilter>('all')
  const [answering, setAnswering] = createSignal<string | null>(null)
  const count = (key: InboxFilter) => (key === 'all' ? props.model.inbox().length : props.model.inbox().filter((item) => FILTER_OF[item.kind] === key).length)
  const shown = createMemo(() => props.model.inbox().filter((item) => filter() === 'all' || FILTER_OF[item.kind] === filter()).map((item) => item.key))
  const byKey = createMemo(() => new Map(props.model.inbox().map((item) => [item.key, item])))

  const open = (item: InboxItem) => {
    if (item.session) return goToSession(app, item.session.id)
    if (item.worktree) return openOn(app, item.worktree, 'pr')
    if (item.pull) void openExternal(item.pull.url)
  }
  const answer = (item: InboxItem, request: RequestEvent, choice: Answer) => {
    setAnswering(item.key)
    answerRequest(app.api, item.session!.id, request.requestId, choice.resolution).catch(app.fail).finally(() => setAnswering(null))
  }
  const prNumber = (item: InboxItem) => item.pull?.number ?? (item.worktree ? app.data.prs[item.worktree.id]?.number : undefined)
  const detail = (item: InboxItem): string => {
    const { session, glance, pull } = item
    if (item.kind === 'input') return 'Waiting on you.'
    if (session && item.kind === 'failed') return `Session "${session.title}" failed: ${glance?.error ?? 'its turn stopped'}`
    if (session && item.kind === 'finished') {
      const took = glance?.turnAt && glance.endedAt ? ` · ${formatDuration(glance.endedAt - glance.turnAt)}` : ''
      const files = glance?.files ? ` · ${glance.files} file${glance.files === 1 ? '' : 's'} changed` : ''
      return `Session "${session.title}" finished a turn${took}${files}`
    }
    if (!pull) return ''
    if (item.kind === 'conflict') return `Conflicts with ${pull.baseRef} · ${pull.title}`
    if (item.kind === 'checks') return `Checks failing · ${pull.title}`
    if (item.kind === 'changes') return `Changes requested · ${pull.title}`
    return `${pull.author ?? 'Someone'} requested your review · ${pull.title}`
  }

  return (
    <section class="home-section" aria-label="Inbox">
      <div class="home-title">
        <h2>Inbox</h2>
        <span class="home-count">{props.model.inbox().length}</span>
        <span class="home-rule" />
        <div class="home-filters" role="group" aria-label="Show">
          <For each={FILTERS}>
            {([key, label]) => (
              <button type="button" aria-pressed={filter() === key} onClick={() => setFilter(key)}>
                {label}<span class="n">{count(key)}</span>
              </button>
            )}
          </For>
        </div>
      </div>
      <div class="home-card inbox">
        <For each={shown()} fallback={<p class="inbox-empty">{EMPTY[filter()]}</p>}>
          {(key) => {
            // Kept by key, so the row stays put as what it says changes, and holds its last word as it goes.
            const item = createMemo<InboxItem>((last) => byKey().get(key) ?? last, byKey().get(key)!)
            return (
              <div
                class="inbox-item"
                role="button"
                tabindex="0"
                data-kind={item().kind}
                onClick={() => open(item())}
                onKeyDown={(event) => event.target === event.currentTarget && event.key === 'Enter' && open(item())}
              >
                <span class="home-bar" style={{ background: item().project.colour }} />
                <div class="inbox-body">
                  <div class="inbox-line">
                    <span class="inbox-tag" data-tone={KINDS[item().kind].tone}>{KINDS[item().kind].tag}</span>
                    <span class="inbox-project">{item().project.name}</span>
                    <span class="inbox-sep">/</span>
                    <span class="inbox-worktree">{item().worktree?.name ?? item().pull?.headRef}</span>
                    <Show when={prNumber(item())}>{(number) => <span class="inbox-pr">#{number()}</span>}</Show>
                  </div>
                  <Show when={item().glance?.request} fallback={<span class="inbox-detail">{detail(item())}</span>}>
                    {(request) => (
                      <>
                        <p class="inbox-question">{asked(request())}</p>
                        <div class="inbox-answers">
                          <For each={answersOf(request())}>
                            {(choice, index) => (
                              <button
                                type="button"
                                class="inbox-answer"
                                disabled={answering() === key}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  answer(item(), request(), choice)
                                }}
                              >
                                <span class="n">{index() + 1}</span>{choice.label}
                              </button>
                            )}
                          </For>
                          <button type="button" class="inbox-reply" onClick={(event) => {
                            event.stopPropagation()
                            open(item())
                          }}>reply in session…</button>
                        </div>
                      </>
                    )}
                  </Show>
                </div>
                <div class="inbox-side">
                  <span>{relativeTime(item().at, props.model.now())}</span>
                  <span aria-hidden="true">→</span>
                </div>
              </div>
            )
          }}
        </For>
      </div>
    </section>
  )
}
