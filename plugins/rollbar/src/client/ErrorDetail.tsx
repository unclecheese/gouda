import { createResource, createSignal, For, onCleanup, Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { Alert, Badge, Button, EmptyState, Facts, Spinner, Tabs, type Fact } from '@gouda/ui/kit.tsx'
import type { SourceDetail } from '@gouda/plugin-sources/contract.ts'
import type { SourceDetailProps } from '@gouda/plugin-sources/client/view.ts'
import type { RollbarItemDetail, RollbarOccurrence } from '../contract.ts'
import { capitalised, errorText, levelTone, occurrenceTitle } from './details.ts'

type Tab = 'overview' | 'occurrences'

const NO_OCCURRENCES = 'Rollbar has no recent occurrences for this error.'

const seen = (at: number | null) => (at == null ? 'Not reported' : relativeAge(at))

/** A Rollbar error's level, environment and status, in the detail's header. */
export function RollbarStatus(props: { item: SourceDetail }) {
  const error = () => props.item.detail as RollbarItemDetail
  return (
    <span class="rb-status">
      <Show when={error().level}>{(level) => <Badge tone={levelTone(level())}>{capitalised(level())}</Badge>}</Show>
      <Show when={error().environment}>{(environment) => <Badge tone="muted">{environment()}</Badge>}</Show>
      <Show when={error().status}>{(status) => <Badge tone={status() === 'resolved' ? 'ok' : 'neutral'}>{capitalised(status())}</Badge>}</Show>
    </span>
  )
}

/** A Rollbar error read in full: Overview and Occurrences. */
export function RollbarDetail(props: SourceDetailProps) {
  const error = () => props.item.detail as RollbarItemDetail
  const [tab, setTab] = createSignal<Tab>('overview')
  return (
    <div class="rb-detail">
      <Tabs
        label="Error sections"
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'occurrences', label: error().occurrences.length ? `Occurrences (${error().occurrences.length})` : 'Occurrences' },
        ]}
        active={tab()}
        onChange={setTab}
      />
      <div class="rb-panel" role="tabpanel" aria-label={tab()}>
        <Show when={tab() === 'overview'}><Overview {...props} error={error()} /></Show>
        <Show when={tab() === 'occurrences'}><Occurrences {...props} error={error()} /></Show>
      </div>
    </div>
  )
}

function Overview(props: SourceDetailProps & { error: RollbarItemDetail }) {
  const facts = (): Fact[] => [
    { label: 'Occurrences', value: props.error.totalOccurrences?.toLocaleString() ?? 'Not reported' },
    { label: 'First seen', value: seen(props.error.firstOccurrenceAt) },
    { label: 'Last seen', value: seen(props.error.lastOccurrenceAt) },
    { label: 'Framework', value: props.error.framework ?? 'Not reported' },
    { label: 'Assigned to', value: props.error.assignedTo ?? 'No one' },
    { label: 'Resolved in', value: props.error.resolvedInVersion ?? 'Not resolved', mono: !!props.error.resolvedInVersion },
  ]
  return (
    <div class="rb-overview">
      <Facts items={facts()} />
      <CopyDetails text={() => errorText(props.error, props.item.url, props.error.newest)} />
      <Show when={props.error.newest} fallback={<p class="rb-muted">{NO_OCCURRENCES}</p>}>
        {(newest) => (
          <section class="rb-group" aria-label="Newest occurrence">
            <h3 class="g-label">Newest occurrence</h3>
            <p class="rb-message">{occurrenceTitle(newest())}</p>
            <Trace occurrence={newest()} />
          </section>
        )}
      </Show>
    </div>
  )
}

function Occurrences(props: SourceDetailProps & { error: RollbarItemDetail }) {
  const [chosen, setChosen] = createSignal<string | null>(null)
  // The newest occurrence is kept with the error; any other is read when it's chosen.
  const [occurrence] = createResource(chosen, (id) => (id === props.error.newest?.id ? props.error.newest : props.readPart<RollbarOccurrence>(id)))
  return (
    <Show when={props.error.occurrences.length} fallback={<p class="rb-muted">{NO_OCCURRENCES}</p>}>
      <div class="rb-occurrences">
        <ol class="rb-occurrence-list" aria-label="Occurrences">
          <For each={props.error.occurrences}>
            {(entry) => (
              <li>
                <button type="button" class="rb-occurrence" data-selected={chosen() === entry.id ? '' : undefined} aria-pressed={chosen() === entry.id} onClick={() => setChosen(entry.id)}>
                  <span class="rb-occurrence-when">{entry.occurredAt == null ? 'Not reported' : relativeAge(entry.occurredAt)}</span>
                  <span class="rb-muted">{[entry.environment, entry.codeVersion, entry.person].filter(Boolean).join(' · ')}</span>
                </button>
              </li>
            )}
          </For>
        </ol>
        <div class="rb-occurrence-detail">
          <Show when={chosen()} fallback={<EmptyState icon="alert" title="Choose an occurrence" body="Its stack trace shows here." />}>
            <Show
              when={!occurrence.loading && !occurrence.error && occurrence()}
              keyed
              fallback={
                <Show when={occurrence.error} fallback={<div class="rb-loading"><Spinner /></div>}>
                  {(failure) => <Alert tone="warn" title="Couldn't load this occurrence.">{messageOf(failure())}</Alert>}
                </Show>
              }
            >
              {(shown) => <OccurrenceDetail error={props.error} url={props.item.url} occurrence={shown} />}
            </Show>
          </Show>
        </div>
      </div>
    </Show>
  )
}

function OccurrenceDetail(props: { error: RollbarItemDetail; url: string; occurrence: RollbarOccurrence }) {
  const facts = (): Fact[] => {
    const { request, context, server, person } = props.occurrence
    return [
      request?.url ? { label: 'Request', value: [request.method, request.url].filter(Boolean).join(' '), wide: true } : null,
      context ? { label: 'Context', value: context } : null,
      server?.host ? { label: 'Server', value: server.host, mono: true } : null,
      person ? { label: 'Person', value: person } : null,
    ].filter((fact) => fact !== null)
  }
  return (
    <article class="rb-overview" aria-label={occurrenceTitle(props.occurrence)}>
      <div class="rb-group">
        <p class="rb-message">{occurrenceTitle(props.occurrence)}</p>
        <span class="rb-muted">
          {[props.occurrence.occurredAt == null ? null : relativeAge(props.occurrence.occurredAt), props.occurrence.environment, props.occurrence.codeVersion].filter(Boolean).join(' · ')}
        </span>
      </div>
      <CopyDetails text={() => errorText(props.error, props.url, props.occurrence)} />
      <Show when={facts().length}><Facts items={facts()} /></Show>
      <Trace occurrence={props.occurrence} />
    </article>
  )
}

/** Copies the error, its stack and its request as text, and says so for a moment. */
function CopyDetails(props: { text(): string }) {
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  const copy = async () => {
    await navigator.clipboard?.writeText(props.text())
    setCopied(true)
    clearTimeout(timer)
    timer = setTimeout(() => setCopied(false), 2000)
  }
  return (
    <div class="rb-copy">
      <Button icon="copy" title="Copies the error, stack, and request as text for an agent or a ticket." onClick={() => void copy()}>Copy error details</Button>
      <Show when={copied()}><span class="rb-muted" role="status">Copied the error details</span></Show>
    </div>
  )
}

/** The stack, oldest call first, with the code around each frame and the line that threw marked. */
function Trace(props: { occurrence: RollbarOccurrence }) {
  return (
    <ol class="rb-trace" aria-label="Stack trace">
      <For each={props.occurrence.frames} fallback={<li class="rb-muted">No stack trace.</li>}>
        {(frame) => (
          <li class="rb-frame" data-library={frame.inProject === false ? '' : undefined}>
            <span class="rb-frame-where">
              {frame.filename}{frame.line == null ? '' : `:${frame.line}`}
              <Show when={frame.method}>{(method) => <span class="rb-muted"> · {method()}</span>}</Show>
            </span>
            <Show when={frame.code.length}>
              <pre class="rb-code">{frame.code.map((line) => `${line.line === frame.line ? '›' : ' '} ${String(line.line).padStart(4)}  ${line.text}`).join('\n')}</pre>
            </Show>
          </li>
        )}
      </For>
      <Show when={props.occurrence.truncated}><li class="rb-muted">Gouda cut some of this occurrence to fit.</li></Show>
    </ol>
  )
}
