import { createSignal, For, Index, onCleanup, Show } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { Alert, Badge, Button, Fold, Icon, IconButton, Meter } from '@gouda/ui/kit.tsx'
import { bytesOf, type ContextItem, type ContextJump, type ContextSectionState, type WorktreeContext } from '../contract/context.ts'
import type { AgentsApi } from './api.ts'
import { pickTarget, pillText, recordSent, sentSections, syncStatus, targetFor } from './contextSync.ts'
import './context.css'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Bytes, and roughly how many tokens they cost: `68 B · ~17 tok`, `2.1 KB · ~525 tok`. */
export function formatSize(bytes: number): string {
  const tokens = Math.round(bytes / 4)
  const size = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
  return `${size} · ~${tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tok`
}

/** "2 sections · 5 items · 1 incomplete", counting the sections on show. */
export function contextSummary(sections: ContextSectionState[]): string {
  const items = sections.reduce((sum, section) => sum + section.items.length, 0)
  const absent = sections.filter((section) => section.absent).length
  return [plural(sections.length, 'section'), plural(items, 'item'), ...(absent ? [`${absent} incomplete`] : [])].join(' · ')
}

/** The most a section can weigh under its budget, or null when the budget doesn't say. */
const capOf = ({ budget }: ContextSectionState) => (budget.maxBytesPerItem == null ? null : (budget.maxItems ?? 1) * budget.maxBytesPerItem)

/** What Claude is told about a worktree: one fold per section, the exact block it gets, and a way to send it mid-session. */
export function ContextView(props: {
  api: AgentsApi
  worktreeId: string
  /** The worktree's running sessions, any of which can be sent the block. */
  sessions: Session[]
  /** Channels whose events can change a section, so the tool reads the context again. */
  watch: string[]
  onJump(jump: ContextJump): void
  onNotify(message: string): void
}) {
  const [context, setContext] = createSignal<WorktreeContext | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [open, setOpen] = createSignal<ReadonlySet<string>>(new Set())

  const [sending, setSending] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(clock))

  let generation = 0
  const load = async (): Promise<WorktreeContext | null> => {
    const mine = ++generation
    try {
      const next = await props.api.get<WorktreeContext>(`/v1/worktrees/${props.worktreeId}/context`)
      if (mine !== generation) return null
      setContext(next)
      setError(null)
      return next
    } catch (err) {
      if (mine === generation) setError(err instanceof Error ? err.message : String(err))
      return null
    }
  }
  void load()
  for (const channel of props.watch) onCleanup(props.api.on(channel, () => void load()))

  const include = async (id: string, included: boolean) => {
    const before = context()
    if (!before) return
    const mine = ++generation
    const sections = before.sections.map((section) => (section.id === id ? { ...section, included } : section))
    setContext({ ...before, sections })
    try {
      const selection = Object.fromEntries(sections.map((section) => [section.id, section.included]))
      const next = await props.api.put<WorktreeContext>(`/v1/worktrees/${props.worktreeId}/context/selection`, selection)
      if (mine !== generation) return
      setContext(next)
      setError(null)
    } catch (err) {
      if (mine !== generation) return
      setContext(before)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const target = () => targetFor(props.worktreeId, props.sessions)
  const status = () => {
    const session = target()
    const ctx = context()
    return session && ctx ? syncStatus(session.id, sentSections(ctx)) : null
  }

  const send = async () => {
    const session = target()
    if (!session) return setError('No session is running in this worktree.')
    setSending(true)
    try {
      const current = await load()
      if (!current) return
      if (!current.block) return setError('Nothing selected.')
      const { queued } = await props.api.post<{ queued: boolean }>(`/v1/sessions/${session.id}/context`)
      recordSent(session.id, sentSections(current))
      props.onNotify(queued ? 'Queued. It goes to Claude when it is free.' : 'Sent.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  const shown = () => context()?.sections.filter((section) => section.items.length || section.absent) ?? []
  const toggle = (key: string) => {
    const next = new Set(open())
    if (!next.delete(key)) next.add(key)
    setOpen(next)
  }

  const ItemRow = (row: { section: ContextSectionState; item: ContextItem }) => {
    const key = () => `${row.section.id}:${row.item.id}`
    const expandable = () => !!row.item.body || !!row.item.details?.length
    return (
      <div class="context-item">
        <div class="context-item-head">
          <button type="button" class="context-item-toggle" aria-expanded={open().has(key())} disabled={!expandable()} onClick={() => toggle(key())}>
            <Icon name={open().has(key()) ? 'chevron-down' : 'chevron-right'} size={11} stroke={2.5} />
            <span class="context-item-label">{row.item.label}</span>
            <Badge>{row.item.kind}</Badge>
            <Show when={row.item.origin?.author}>{(author) => <Badge>{author()}</Badge>}</Show>
          </button>
          <Show when={row.item.jump}>{(jump) => <IconButton icon="square-pen" size={13} title={jump().label} onClick={() => props.onJump(jump())} />}</Show>
        </div>
        <Show when={open().has(key())}>
          <div class="context-item-body">
            <Show when={row.item.body}>{(body) => <pre class="context-text">{body()}</pre>}</Show>
            <For each={row.item.details}>{(detail) => <div class="context-detail">{detail}</div>}</For>
          </div>
        </Show>
      </div>
    )
  }

  const SectionFold = (fold: { section: ContextSectionState }) => {
    const bytes = () => bytesOf(fold.section.compact)
    return (
      <Fold
        title={fold.section.label}
        count={fold.section.items.length}
        actions={
          <span class="context-meta">
            <Show when={fold.section.omitted}>{(omitted) => <span>+{omitted()} omitted</span>}</Show>
            <span>{formatSize(bytes())}</span>
            <Show when={capOf(fold.section)}>{(cap) => <Meter label={`${fold.section.label} budget`} value={bytes() / cap()} warnAt={0.8} />}</Show>
            <label class="g-check" title={`Include ${fold.section.label} in Claude's context`}>
              <input
                type="checkbox"
                aria-label={`Include ${fold.section.label} in Claude's context`}
                checked={fold.section.included}
                onChange={(e) => void include(fold.section.id, e.currentTarget.checked)}
              />
            </label>
          </span>
        }
      >
        <Show when={fold.section.absent}>{(absent) => <Alert tone="warn">{absent().reason}</Alert>}</Show>
        <For each={fold.section.items}>{(item) => <ItemRow section={fold.section} item={item} />}</For>
      </Fold>
    )
  }

  return (
    <div class="context">
      <div class="context-head">
        <span class="context-title">Context</span>
        <Show when={context()}><span class="context-summary">{contextSummary(shown())}</span></Show>
        <IconButton icon="refresh" title="Refresh" onClick={() => void load()} />
      </div>
      <Show when={error()}>{(message) => <div class="context-error"><Alert>{message()}</Alert></div>}</Show>
      <div class="context-body">
        <Show when={context()} fallback={<p class="context-empty">{error() ? '' : 'Loading…'}</p>}>
          <Show when={shown().length} fallback={<p class="context-empty">Nothing to tell Claude about this worktree yet.</p>}>
            <Index each={shown()}>{(section) => <SectionFold section={section()} />}</Index>
          </Show>
        </Show>
      </div>
      <Show when={context()}>
        {(ctx) => (
          <div class="context-foot">
            <Fold title="What Claude gets" defaultOpen={false} actions={<span class="context-meta">{formatSize(bytesOf(ctx().block))}</span>}>
              <pre class="context-text context-block">{ctx().block}</pre>
            </Fold>
            <div class="context-send">
              <Show when={target()}>
                {(session) => (
                  <select class="g-select" aria-label="Session" value={session().id} onChange={(e) => pickTarget(props.worktreeId, e.currentTarget.value)}>
                    <For each={props.sessions}>{(s) => <option value={s.id}>{s.title}</option>}</For>
                  </select>
                )}
              </Show>
              <Show when={status()}>{(sync) => <Badge tone={sync().kind === 'stale' ? 'warn' : 'neutral'}>{pillText(sync(), now())}</Badge>}</Show>
              <Button variant="filled" disabled={sending()} onClick={() => void send()}>Send context</Button>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
