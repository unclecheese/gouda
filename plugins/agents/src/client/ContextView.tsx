import { createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { Alert, Badge, Button, EmptyState, Fold, Icon, IconButton, Label, Meter, PanelResize } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import { bytesOf, itemKey, sentSections, type ContextItem, type ContextJump, type ContextSectionState, type WorktreeContext } from '../contract/context.ts'
import type { AgentsApi } from './api.ts'
import { pickTarget, pillText, plural, sendContext, syncStatus, targetFor } from './contextSync.ts'
import './context.css'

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

/** An item of a section handed down from elsewhere, and where from. */
type Inherited = { section: ContextSectionState; item: ContextItem; from: string; key: string }

/** The most a section can weigh under its budget, or null when the budget doesn't say. */
const capOf = ({ budget }: ContextSectionState) => (budget.maxBytesPerItem == null ? null : (budget.maxItems ?? 1) * budget.maxBytesPerItem)

/**
 * What Claude is told about a worktree, in two panes: the worktree's own notes, what it inherits and every other source
 * on the left, and the notes editor or the picked source on the right. Below, the exact block Claude gets and a way to send it mid-session.
 */
export function ContextView(props: {
  api: AgentsApi
  worktreeId: string
  /** The worktree's sessions, any of which can be sent the block. Sending to an idle one starts it. */
  sessions: Session[]
  /** Channels whose events can change a section, so the tool reads the context again. */
  watch: string[]
  /** The section on show in the right pane, or null for the notes editor. */
  source: string | null
  onSource(id: string | null): void
  /** The worktree's own notes, standing in for `section`: their list and + on the left, their editor on the right. */
  notes?: { section: string; actions(): JSX.Element; list(): JSX.Element; editor(): JSX.Element }
  /** A line above the left pane. */
  lede?: string
  /**
   * Sections handed down from elsewhere, listed item by item with where each comes from. Each item can be left out
   * here. One with `unset` is listed as not set while it hands nothing down, opening where it's set.
   */
  inherited?: Array<{ section: string; from: string; unset?: { label: string; jump: ContextJump } }>
  onJump(jump: ContextJump): void
  onNotify(message: string): void
}) {
  const [context, setContext] = createSignal<WorktreeContext | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [closed, setClosed] = createSignal<ReadonlySet<string>>(new Set())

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
      if (mine === generation) setError(messageOf(err))
      return null
    }
  }
  void load()
  for (const channel of props.watch) onCleanup(props.api.on(channel, () => void load()))

  /** Shows a change to the selection at once and saves it, putting it back when the service refuses it. */
  const select = async (update: (section: ContextSectionState) => ContextSectionState, change: (sections: ContextSectionState[]) => Record<string, boolean>) => {
    const before = context()
    if (!before) return
    const mine = ++generation
    const sections = before.sections.map(update)
    setContext({ ...before, sections })
    try {
      const next = await props.api.put<WorktreeContext>(`/v1/worktrees/${props.worktreeId}/context/selection`, change(sections))
      if (mine !== generation) return
      setContext(next)
      setError(null)
    } catch (err) {
      if (mine !== generation) return
      setContext(before)
      setError(messageOf(err))
    }
  }
  const include = (id: string, included: boolean) =>
    select((section) => (section.id === id ? { ...section, included } : section), (sections) => Object.fromEntries(sections.map((section) => [section.id, section.included])))
  const kept = (row: Inherited) => row.section.included && !row.section.leftOut.includes(row.item.id)
  const keep = (row: Inherited, on: boolean) =>
    select(
      (section) => (section.id !== row.section.id ? section : { ...section, included: section.included || on, leftOut: on ? section.leftOut.filter((id) => id !== row.item.id) : [...section.leftOut, row.item.id] }),
      () => ({ [row.key]: on, ...(on && !row.section.included ? { [row.section.id]: true } : {}) }),
    )

  const target = () => targetFor(props.worktreeId, props.sessions)
  const status = () => {
    const session = target()
    const ctx = context()
    return session && ctx ? syncStatus(session.id, sentSections(ctx)) : null
  }

  const send = async () => {
    const session = target()
    if (!session) return
    setSending(true)
    try {
      const current = await load()
      if (!current) return
      if (!current.block) return setError('Nothing selected.')
      props.onNotify(await sendContext(props.api, session.id))
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setSending(false)
    }
  }

  const shown = () => context()?.sections.filter((section) => section.items.length || section.absent) ?? []
  const own = () => (props.notes ? context()?.sections.find((section) => section.id === props.notes!.section) : undefined)
  const inherited = () =>
    (props.inherited ?? []).flatMap(({ section: id, from }): Inherited[] => {
      const section = context()?.sections.find((each) => each.id === id)
      return section?.items.map((item) => ({ section, item, from, key: itemKey(id, item.id) })) ?? []
    })
  const unset = () =>
    (props.inherited ?? []).flatMap(({ section: id, unset }) => (unset && !context()?.sections.find((each) => each.id === id)?.items.length ? [unset] : []))
  const sources = () => shown().filter((section) => section.id !== props.notes?.section && !props.inherited?.some((each) => each.section === section.id))
  const pickedInherited = () => inherited().find((row) => row.key === props.source)
  const picked = () => (pickedInherited() ? undefined : (sources().find((section) => section.id === props.source) ?? (props.notes ? undefined : sources()[0])))
  const toggle = (key: string) => {
    const next = new Set(closed())
    if (!next.delete(key)) next.add(key)
    setClosed(next)
  }

  const ItemRow = (row: { section: ContextSectionState; item: ContextItem }) => {
    const key = () => `${row.section.id}:${row.item.id}`
    const expandable = () => !!row.item.body || !!row.item.details?.length
    const open = () => expandable() && !closed().has(key())
    return (
      <div class="context-item">
        <div class="context-item-head">
          <button type="button" class="context-item-toggle" aria-expanded={open()} disabled={!expandable()} onClick={() => toggle(key())}>
            <Icon name={open() ? 'chevron-down' : 'chevron-right'} size={11} stroke={2.5} />
            <span class="context-item-label">{row.item.label}</span>
            <Badge>{row.item.kind}</Badge>
            <Show when={row.item.origin?.author}>{(author) => <Badge>{author()}</Badge>}</Show>
          </button>
          <Show when={row.item.jump}>{(jump) => <IconButton icon="square-pen" size={13} title={jump().label} onClick={() => props.onJump(jump())} />}</Show>
        </div>
        <Show when={open()}>
          <div class="context-item-body">
            <Show when={row.item.body}>{(body) => <pre class="context-text">{body()}</pre>}</Show>
            <For each={row.item.details}>{(detail) => <div class="context-detail">{detail}</div>}</For>
          </div>
        </Show>
      </div>
    )
  }

  /** A section's weight, its budget when `full`, and whether it's included. */
  const SectionMeta = (meta: { section: ContextSectionState; full?: boolean }) => {
    const bytes = () => bytesOf(meta.section.compact)
    return (
      <span class="context-meta" onClick={(e) => e.stopPropagation()}>
        <Show when={meta.full && meta.section.omitted}>{(omitted) => <span>+{omitted()} omitted</span>}</Show>
        <span>{formatSize(bytes())}</span>
        <Show when={meta.full && capOf(meta.section)}>{(cap) => <Meter label={`${meta.section.label} budget`} value={bytes() / cap()} warnAt={0.8} />}</Show>
        <label class="g-check" title={`Include ${meta.section.label} in Claude's context`}>
          <input
            type="checkbox"
            aria-label={`Include ${meta.section.label} in Claude's context`}
            checked={meta.section.included}
            onChange={(e) => void include(meta.section.id, e.currentTarget.checked)}
          />
        </label>
      </span>
    )
  }

  const SourceRow = (row: { section: ContextSectionState }) => (
    <div
      class="context-source"
      role="button"
      tabindex="0"
      classList={{ selected: picked()?.id === row.section.id }}
      onClick={() => props.onSource(row.section.id)}
      onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && e.currentTarget.click()}
    >
      <span class="context-source-label">{row.section.label}</span>
      <span class="context-count">{row.section.items.length}</span>
      <Show when={row.section.absent}><Badge tone="warn">incomplete</Badge></Show>
      <SectionMeta section={row.section} />
    </div>
  )

  const KeepBox = (box: { row: Inherited }) => {
    const label = () => `Include ${box.row.item.label} from ${box.row.from} in Claude's context`
    return (
      <label class="g-check" title={label()} onClick={(e) => e.stopPropagation()}>
        <input type="checkbox" aria-label={label()} checked={kept(box.row)} onChange={(e) => void keep(box.row, e.currentTarget.checked)} />
      </label>
    )
  }

  const InheritedRow = (row: { row: Inherited }) => (
    <div
      class="context-source"
      role="button"
      tabindex="0"
      classList={{ selected: props.source === row.row.key }}
      onClick={() => props.onSource(row.row.key)}
      onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && e.currentTarget.click()}
    >
      <span class="context-source-label">{row.row.item.label}</span>
      <span class="context-from">{row.row.from}</span>
      <KeepBox row={row.row} />
    </div>
  )

  const UnsetRow = (row: { label: string; jump: ContextJump }) => (
    <div
      class="context-source"
      role="button"
      tabindex="0"
      title={row.jump.label}
      onClick={() => props.onJump(row.jump)}
      onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && e.currentTarget.click()}
    >
      <span class="context-source-label">{row.label}</span>
      <span class="context-from">Not set</span>
    </div>
  )

  const InheritedDetail = (detail: { row: Inherited }) => (
    <section class="context-detail-pane" aria-label={detail.row.item.label}>
      <div class="context-detail-head">
        <span class="context-detail-title">{detail.row.item.label}</span>
        <span class="context-meta">
          <span>From {detail.row.from}</span>
          <span>{formatSize(bytesOf(detail.row.item.body ?? ''))}</span>
          <Show when={detail.row.item.jump}>{(jump) => <IconButton icon="square-pen" size={13} title={jump().label} onClick={() => props.onJump(jump())} />}</Show>
          <KeepBox row={detail.row} />
        </span>
      </div>
      <div class="context-detail-items">
        <Show when={detail.row.item.body}>{(body) => <pre class="context-text">{body()}</pre>}</Show>
        <For each={detail.row.item.details}>{(line) => <div class="context-detail">{line}</div>}</For>
      </div>
    </section>
  )

  const SourceDetail = (detail: { section: ContextSectionState }) => (
    <section class="context-detail-pane" aria-label={detail.section.label}>
      <div class="context-detail-head">
        <span class="context-detail-title">{detail.section.label}</span>
        <SectionMeta section={detail.section} full />
      </div>
      <div class="context-detail-items">
        <Show when={detail.section.absent}>{(absent) => <Alert tone="warn">{absent().reason}</Alert>}</Show>
        <For each={detail.section.items}>{(item) => <ItemRow section={detail.section} item={item} />}</For>
      </div>
    </section>
  )

  return (
    <div class="context">
      <div class="context-head">
        <span class="context-title">Context</span>
        <Show when={context()}><span class="context-summary">{contextSummary(shown())}</span></Show>
        <IconButton icon="refresh" title="Refresh" onClick={() => void load()} />
      </div>
      <Show when={error()}>{(message) => <div class="context-error"><Alert>{message()}</Alert></div>}</Show>
      <div class="context-panes">
        <div class="context-list">
          <Show when={props.lede}>{(lede) => <p class="context-lede">{lede()}</p>}</Show>
          <Show when={props.notes}>
            {(notes) => (
              <section class="context-group" aria-label="Notes">
                <div class="context-group-head">
                  <Label>Notes</Label>
                  <Show when={own()}>{(section) => <SectionMeta section={section()} />}</Show>
                  {notes().actions()}
                </div>
                {notes().list()}
              </section>
            )}
          </Show>
          <Show when={props.inherited}>
            <section class="context-group" aria-label="Inherited">
              <div class="context-group-head"><Label>Inherited</Label></div>
              <Show when={context()}>
                <For each={inherited()}>{(row) => <InheritedRow row={row} />}</For>
                <For each={unset()}>{(row) => <UnsetRow {...row} />}</For>
                <Show when={!inherited().length && !unset().length}><p class="context-empty">Nothing inherited.</p></Show>
              </Show>
            </section>
          </Show>
          <section class="context-group" aria-label="Sources">
            <Show when={props.notes}>
              <div class="context-group-head"><Label>Also told to Claude</Label></div>
            </Show>
            <Show when={context()} fallback={<p class="context-empty">{error() ? '' : 'Loading…'}</p>}>
              <For each={sources()} fallback={<p class="context-empty">{props.notes ? 'Nothing else yet.' : 'Nothing to tell Claude about this worktree yet.'}</p>}>
                {(section) => <SourceRow section={section} />}
              </For>
            </Show>
          </section>
        </div>
        <PanelResize id="context-list" label="Resize the context list" min={200} />
        <div class="context-pane">
          <Show
            when={pickedInherited()}
            fallback={
              <Show when={picked()} fallback={props.notes?.editor() ?? <EmptyState icon="context" title="Nothing to show" body="Pick a source to see what it tells Claude." />}>
                {(section) => <SourceDetail section={section()} />}
              </Show>
            }
          >
            {(row) => <InheritedDetail row={row()} />}
          </Show>
        </div>
      </div>
      <Show when={context()}>
        {(ctx) => (
          <div class="context-foot">
            <Fold title="What Claude gets" defaultOpen={false} actions={<span class="context-meta">{formatSize(bytesOf(ctx().block))}</span>}>
              <pre class="context-text context-block">{ctx().block}</pre>
            </Fold>
            <div class="context-send">
              <Show when={target()} fallback={<span class="context-no-session">No session is running in this worktree.</span>}>
                {(session) => (
                  <select class="g-select" aria-label="Session" value={session().id} onChange={(e) => pickTarget(props.worktreeId, e.currentTarget.value)}>
                    <For each={props.sessions}>{(s) => <option value={s.id}>{s.title}</option>}</For>
                  </select>
                )}
              </Show>
              <Show when={status()}>{(sync) => <Badge tone={sync().kind === 'stale' ? 'warn' : 'neutral'}>{pillText(sync(), now())}</Badge>}</Show>
              <Button variant="filled" disabled={sending() || !target()} onClick={() => void send()}>Send context</Button>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
