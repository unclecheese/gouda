import { createMemo, createSignal, For, onMount, Show, untrack, type JSX } from 'solid-js'
import { diffLines, type DiffLine } from '@gouda/core/diff-lines.ts'
import { Markdown } from '@gouda/plugin-agents/client/markdown.tsx'
import { DiffLines } from '@gouda/plugin-changes/client/DiffLines.tsx'
import { Badge, Button, Icon, Meter, PanelResize, type Tone } from '@gouda/ui/kit.tsx'
import {
  guidePath,
  hunkStart,
  openQuestions,
  OVERVIEW,
  stepPage,
  TONE_LABELS,
  wrapUpDone,
  type DiffItem,
  type Guide,
  type GuideProgress,
  type NoteTone,
  type PathNote,
  type PathStep,
  type ProgressMark,
} from '../../../guide/model.ts'

/** Shows a line of the change, or a file's first line, in the pull request's diff. */
export type ShowInDiff = (path: string, side: 'old' | 'new', line?: number) => void

const TONES: Record<NoteTone, { tone: Tone; counted: string }> = {
  explain: { tone: 'neutral', counted: 'explained' },
  attention: { tone: 'warn', counted: 'to look at closely' },
  risk: { tone: 'danger', counted: 'risk' },
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

const noteLine = (note: PathNote) => `${note.path}:${note.line}${note.side === 'old' ? ' (deleted)' : ''}`

/** Whether a diff row is the line a note sits on. */
const onRow = (note: PathNote, row: DiffLine) =>
  note.side === 'new' ? (row.kind === 'add' || row.kind === 'context') && row.new === note.line : row.kind === 'del' && row.old === note.line

// The page each guide had open, by worktree and when the guide was written, so leaving the tab and coming back keeps the reader's place.
const openPages = new Map<string, number>()
// A note the guide scrolls to the next time it's drawn, by the same key.
const focusNotes = new Map<string, string>()

/** Opens the guide named `place` on a note's page, with the note in view, the next time it's drawn. */
export function openGuideAt(place: string, page: number, note: string): void {
  openPages.set(place, page)
  focusNotes.set(place, note)
}

/** The guide as a path: an overview, one page per step and a wrap-up, with a rail of them beside the open page. Page 0 is the overview and the wrap-up is the last. */
export function GuidePath(props: {
  guide: Guide
  progress: GuideProgress
  /** Names this guide for the open page it keeps, such as its worktree and when it was written. */
  place: string
  /** Alerts drawn above the page. */
  notices?: JSX.Element
  /** What the turn cost, for the overview. */
  costUsd: number | null
  onShowInDiff: ShowInDiff
  onMark(mark: ProgressMark): void
  folded(key: string): boolean
  onFold(key: string, fold: boolean): void
}) {
  const path = createMemo(() => guidePath(props.guide))
  const last = () => path().length + 1
  const pageKey = (page: number) => (page === 0 ? OVERVIEW : stepPage(page))
  const isDone = (page: number) => (page === last() ? wrapUpDone(path(), props.progress) : props.progress.pages.includes(pageKey(page)))
  const pages = () => Array.from({ length: last() + 1 }, (_, page) => page)
  const doneCount = () => pages().filter(isDone).length
  const minutes = () => path().reduce((total, step) => total + step.minutes, 0)

  const [open, setOpen] = createSignal(
    untrack(() => {
      const remembered = openPages.get(props.place)
      if (remembered !== undefined && remembered <= last()) return remembered
      return pages().find((page) => !isDone(page)) ?? last()
    }),
  )
  let scroller: HTMLDivElement | undefined
  const go = (page: number) => {
    setOpen(page)
    openPages.set(props.place, page)
    scroller?.scrollTo?.({ top: 0 })
  }
  const markAndContinue = () => {
    props.onMark({ page: pageKey(open()), done: true })
    go(open() + 1)
  }

  const notes: NoteControls = {
    checked: (key) => props.progress.notes.includes(key),
    folded: (key) => props.folded(key),
    onCheck: (key, done) => props.onMark({ note: key, done }),
    onFold: (key, fold) => props.onFold(key, fold),
    onShowInDiff: props.onShowInDiff,
  }
  onMount(() => {
    const key = focusNotes.get(props.place)
    if (key == null) return
    focusNotes.delete(props.place)
    requestAnimationFrame(() => [...(scroller?.querySelectorAll<HTMLElement>('[data-note]') ?? [])].find((el) => el.dataset.note === key)?.scrollIntoView?.({ block: 'center' }))
  })

  return (
    <div class="guide-path">
      <nav class="guide-rail" aria-label="Review path">
        <div class="guide-rail-head">
          <span class="g-label">Review path</span>
          <span class="guide-progress">{`${doneCount()} of ${last() + 1} done · ~${minutes()} min`}</span>
          <Meter value={doneCount() / (last() + 1)} label="Review progress" />
        </div>
        <div class="guide-rail-rows">
          <RailRow page={0} open={open()} done={isDone(0)} title="Overview" onGo={go} />
          <For each={path()}>
            {(step) => (
              <RailRow
                page={step.number}
                open={open()}
                done={isDone(step.number)}
                title={step.title}
                meta={`${step.kind ?? 'left out'} · ${plural(step.items.length, 'hunk')} · ~${step.minutes} min`}
                notes={step.notes}
                onGo={go}
              />
            )}
          </For>
          <RailRow page={last()} open={open()} done={isDone(last())} title="Wrap-up" onGo={go} />
        </div>
      </nav>
      <PanelResize id="guide-rail" label="Resize the review path" min={200} />
      <div class="guide-page-scroll" ref={scroller}>
        <div class="guide-page">
          {props.notices}
          <Show when={open() === 0}>
            <Overview guide={props.guide} path={path()} minutes={minutes()} costUsd={props.costUsd} onGo={go} onStart={markAndContinue} />
          </Show>
          <For each={path()}>
            {(step) => (
              <Show when={open() === step.number}>
                <StepPage
                  step={step}
                  total={path().length}
                  next={path()[step.number]?.title ?? 'Wrap-up'}
                  done={isDone(step.number)}
                  notes={notes}
                  onBack={() => go(step.number - 1)}
                  onContinue={markAndContinue}
                  onUndo={() => props.onMark({ page: stepPage(step.number), done: false })}
                />
              </Show>
            )}
          </For>
          <Show when={open() === last()}>
            <WrapUp path={path()} progress={props.progress} notes={notes} onGo={go} />
          </Show>
        </div>
      </div>
    </div>
  )
}

function RailRow(props: { page: number; open: number; done: boolean; title: string; meta?: string; notes?: PathNote[]; onGo(page: number): void }) {
  return (
    <button type="button" class="guide-rail-row" data-open={props.open === props.page ? '' : undefined} data-done={props.done ? '' : undefined} onClick={() => props.onGo(props.page)}>
      <span class="guide-rail-mark">
        <Show when={props.done} fallback={props.meta ? props.page : <Icon name="circle" size={10} />}>
          <Icon name="check" size={11} stroke={2.4} />
        </Show>
      </span>
      <span class="guide-rail-text">
        <span class="guide-rail-title">{props.title}</span>
        <Show when={props.meta}>
          <span class="guide-rail-meta">
            {props.meta}
            <For each={props.notes}>{(note) => <span class="guide-dot" data-tone={note.tone} title={TONE_LABELS[note.tone]} />}</For>
          </span>
        </Show>
      </span>
    </button>
  )
}

function Overview(props: { guide: Guide; path: PathStep[]; minutes: number; costUsd: number | null; onGo(page: number): void; onStart(): void }) {
  const items = () => props.path.flatMap((step) => step.items)
  const files = () => new Set(items().map((item) => item.path)).size
  const added = () => props.path.reduce((total, step) => total + step.added, 0)
  const removed = () => props.path.reduce((total, step) => total + step.removed, 0)
  const tones = () => {
    const all = props.path.flatMap((step) => step.notes)
    return (['risk', 'attention', 'explain'] as const).flatMap((tone) => {
      const count = all.filter((note) => note.tone === tone).length
      return count ? [`${count} ${TONES[tone].counted}`] : []
    })
  }
  const coverage = () => [
    props.guide.uncovered.length ? `${plural(props.guide.uncovered.length, 'hunk')} ${props.guide.uncovered.length === 1 ? "wasn't" : "weren't"} covered by the guide` : null,
    props.guide.repeated ? `${plural(props.guide.repeated, 'hunk')} the guide repeated ${props.guide.repeated === 1 ? 'is' : 'are'} shown once` : null,
    props.guide.misplacedNotes ? `${plural(props.guide.misplacedNotes, 'note')} that didn't fit ${props.guide.misplacedNotes === 1 ? 'was' : 'were'} left out` : null,
  ].filter((line): line is string => !!line)
  return (
    <section class="guide-overview" aria-label="Overview">
      <h2 class="guide-title">Overview</h2>
      <Markdown class="guide-prose" text={props.guide.summary} />
      <p class="guide-facts">
        {[plural(props.guide.steps.length, 'step'), plural(items().length, 'hunk'), plural(files(), 'file')].join(' · ')}
        {' · '}<span class="add">+{added()}</span> <span class="del">−{removed()}</span>
        {` · ~${props.minutes} min`}
        <Show when={tones().length}>{` · ${tones().join(', ')}`}</Show>
        <Show when={props.costUsd}>{(cost) => ` · $${cost().toFixed(2)}`}</Show>
      </p>
      <For each={coverage()}>{(line) => <p class="guide-coverage"><Icon name="alert" size={12} />{line}</p>}</For>
      <ol class="guide-cards">
        <For each={props.path}>
          {(step) => (
            <li>
              <button type="button" class="guide-card" onClick={() => props.onGo(step.number)}>
                <span class="guide-card-number">{step.number}</span>
                <span class="guide-card-text">
                  <span class="guide-card-title">{step.title}</span>
                  <span class="guide-rail-meta">{`${step.kind ?? 'left out'} · ${plural(step.items.length, 'hunk')} · ~${step.minutes} min`}</span>
                </span>
              </button>
            </li>
          )}
        </For>
      </ol>
      <div class="guide-foot">
        <span />
        <Button variant="filled" onClick={() => props.onStart()}>Start the path</Button>
      </div>
    </section>
  )
}

/** What a note card shows and does: whether it's checked or folded, and where its links go. */
export type NoteControls = {
  checked(key: string): boolean
  folded(key: string): boolean
  onCheck(key: string, done: boolean): void
  onFold(key: string, fold: boolean): void
  onShowInDiff?: ShowInDiff
  onOpenInGuide?(note: PathNote): void
}

function StepPage(props: { step: PathStep; total: number; next: string; done: boolean; notes: NoteControls; onBack(): void; onContinue(): void; onUndo(): void }) {
  return (
    <section class="guide-step" aria-label={props.step.title}>
      <div class="guide-eyebrow">
        {props.step.kind ? `Step ${props.step.number} of ${props.total}` : 'Left out'}
        <Show when={props.step.kind}>{(kind) => <Badge tone={kind() === 'core' ? 'accent' : 'muted'}>{kind()}</Badge>}</Show>
        <span>{`~${props.step.minutes} min`}</span>
      </div>
      <h2 class="guide-title">{props.step.title}</h2>
      <Show when={props.step.why} fallback={<p class="guide-prose guide-muted">Claude didn't put these hunks in any step. Read them here so nothing goes unreviewed.</p>}>
        <Markdown class="guide-prose" text={props.step.why} />
      </Show>
      <For each={props.step.items}>{(item) => <Hunk item={item} notes={props.step.notes.filter((note) => note.hunk === item.id)} controls={props.notes} />}</For>
      <div class="guide-foot">
        <Button icon="chevron-left" onClick={() => props.onBack()}>Back</Button>
        <span class="guide-next">Next: {props.next}</span>
        <Show when={!props.done} fallback={<Button icon="check" onClick={() => props.onUndo()}>Reviewed</Button>}>
          <Button variant="filled" onClick={() => props.onContinue()}>Mark reviewed & continue</Button>
        </Show>
      </div>
    </section>
  )
}

function Hunk(props: { item: DiffItem; notes: PathNote[]; controls: NoteControls }) {
  const start = () => hunkStart(props.item.patch)
  const rows = createMemo(() => diffLines(props.item.patch))
  const show = () => props.controls.onShowInDiff?.(props.item.path, start()?.side ?? 'new', start()?.line)
  return (
    <div class="guide-hunk">
      <button type="button" class="guide-hunk-head" title="Show in the diff" onClick={show}>
        <span class="guide-hunk-path">{start()?.side === 'new' ? `${props.item.path}:${start()!.line}` : props.item.path}</span>
        <Show when={props.item.oldPath}>{(from) => <span class="guide-muted">from {from()}</span>}</Show>
        <Icon name="external-link" size={11} />
      </button>
      <Show when={props.item.patch} fallback={<div class="diff-empty">{props.item.note}</div>}>
        <div class="diff-body guide-diff">
          <DiffLines
            rows={rows()}
            path={props.item.path}
            below={(row) => (
              <For each={props.notes.filter((note) => onRow(note, row))}>{(note) => <NoteCard note={note} controls={props.controls} />}</For>
            )}
          />
        </div>
      </Show>
    </div>
  )
}

/** A guide note under its line: its tone, title and body, folded once it's checked or, for an Explains note, once it's been read. */
export function NoteCard(props: { note: PathNote; controls: NoteControls }) {
  const explains = () => props.note.tone === 'explain'
  const checked = () => (explains() ? props.controls.folded(props.note.key) : props.controls.checked(props.note.key))
  const toggle = () => (explains() ? props.controls.onFold(props.note.key, !checked()) : props.controls.onCheck(props.note.key, !checked()))
  return (
    <div class="guide-note" data-tone={props.note.tone} data-checked={checked() ? '' : undefined} data-note={props.note.key}>
      <div class="guide-note-head">
        <Badge tone={TONES[props.note.tone].tone}>{TONE_LABELS[props.note.tone]}</Badge>
        <span class="guide-note-title">{props.note.title}</span>
        <Show when={checked()}><Icon name="check" size={12} stroke={2.4} /></Show>
      </div>
      <Show when={!checked()}>
        <Markdown class="guide-note-body" text={props.note.body} />
        <div class="guide-note-actions">
          <Show when={props.controls.onOpenInGuide}>{(open) => <Button variant="quiet" onClick={() => open()(props.note)}>Open in guide</Button>}</Show>
          <Show when={props.controls.onShowInDiff}>{(show) => <Button variant="quiet" onClick={() => show()(props.note.path, props.note.side, props.note.line)}>Show in diff</Button>}</Show>
          <Button variant="outline" onClick={toggle}>{explains() ? 'Got it' : 'Mark checked'}</Button>
        </div>
      </Show>
      <Show when={checked()}>
        <button type="button" class="guide-note-reopen" onClick={toggle}>{explains() ? 'Show again' : 'Uncheck'}</button>
      </Show>
    </div>
  )
}

function WrapUp(props: { path: PathStep[]; progress: GuideProgress; notes: NoteControls; onGo(page: number): void }) {
  const questions = () => openQuestions(props.path)
  const open = () => questions().filter(({ note }) => !props.notes.checked(note.key)).length
  const unreviewed = () => props.path.filter((step) => !props.progress.pages.includes(stepPage(step.number)))
  return (
    <section class="guide-wrap" aria-label="Wrap-up">
      <h2 class="guide-title">Wrap-up</h2>
      <p class="guide-prose">
        {questions().length ? `${open()} of ${plural(questions().length, 'note')} still open.` : 'The guide flagged nothing to look at closely.'}
        <Show when={unreviewed().length}>{` ${plural(unreviewed().length, 'step')} not reviewed yet.`}</Show>
        {' '}The guide doesn't approve or comment on anything: leave your review on the pull request.
      </p>
      <ul class="guide-questions">
        <For each={questions()}>
          {({ note, step }) => (
            <li class="guide-question" data-checked={props.notes.checked(note.key) ? '' : undefined}>
              <label>
                <input type="checkbox" checked={props.notes.checked(note.key)} onChange={(e) => props.notes.onCheck(note.key, e.currentTarget.checked)} />
                <span class="guide-question-title">{note.title}</span>
              </label>
              <span class="guide-question-meta">
                <Badge tone={TONES[note.tone].tone}>{TONE_LABELS[note.tone]}</Badge>
                <button type="button" class="guide-link" onClick={() => props.notes.onShowInDiff?.(note.path, note.side, note.line)}>{noteLine(note)}</button>
                <button type="button" class="guide-link" onClick={() => props.onGo(step.number)}>Step {step.number}</button>
              </span>
            </li>
          )}
        </For>
      </ul>
      <Show when={unreviewed().length}>
        <div class="guide-foot">
          <span />
          <Button onClick={() => props.onGo(unreviewed()[0]!.number)}>Go to step {unreviewed()[0]!.number}</Button>
        </div>
      </Show>
    </section>
  )
}
