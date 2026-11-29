import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Alert, Badge, EmptyState, Facts, IconButton, Kbd, SegmentedControl, Spinner, type Tone } from '@gouda/ui/kit.tsx'
import type { SendFailure, SendSuccess, TimelineEntry } from '../contract.ts'
import { formatSize } from '../model.ts'
import type { Entry } from './panel.ts'

export const statusTone = (status: number): Tone => (status < 300 ? 'ok' : status < 400 ? 'neutral' : status < 500 ? 'warn' : 'danger')

const bytesOf = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))

/** The body as text, laid out when it's JSON and `pretty`. */
export function bodyText(bytes: Uint8Array, contentType: string, pretty: boolean): string {
  const text = new TextDecoder().decode(bytes)
  if (!pretty || !/json/i.test(contentType)) return text
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

/** A file name whose extension picks the code editor's grammar for a content type. */
const pathFor = (contentType: string): string =>
  /json/i.test(contentType) ? 'response.json' : /html/i.test(contentType) ? 'response.html' : /xml/i.test(contentType) ? 'response.xml' : /javascript/i.test(contentType) ? 'response.js' : /css/i.test(contentType) ? 'response.css' : 'response.txt'

function CopyButton(props: { text: () => string; title: string }) {
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  return (
    <IconButton
      icon={copied() ? 'check' : 'copy'}
      size={13}
      title={copied() ? 'Copied' : props.title}
      onClick={() => {
        void navigator.clipboard?.writeText(props.text()).then(() => {
          setCopied(true)
          clearTimeout(timer)
          timer = setTimeout(() => setCopied(false), 1500)
        })
      }}
    />
  )
}

const GROUP_LABEL = { sent: 'Sent', received: 'Received' } as const

function Timeline(props: { entries: TimelineEntry[] }) {
  const runs = () =>
    props.entries.reduce<Array<{ group?: TimelineEntry['group']; entries: TimelineEntry[] }>>((out, entry) => {
      const last = out.at(-1)
      if (last && last.group === entry.group) last.entries.push(entry)
      else out.push({ group: entry.group, entries: [entry] })
      return out
    }, [])
  return (
    <div class="api-timeline">
      <For each={runs()}>
        {(run) => (
          <section>
            <Show when={run.group}>{(group) => <div class="g-label api-timeline-head">{GROUP_LABEL[group()]}</div>}</Show>
            <Facts grouping="rows" items={run.entries.map((e) => ({ label: e.label, value: e.detail, mono: true }))} />
          </section>
        )}
      </For>
    </div>
  )
}

type SuccessTab = 'body' | 'headers' | 'timeline'

// Kept across responses, so sending again stays on the tab and layout the reader chose.
const [tab, setTab] = createSignal<SuccessTab>('body')
const [pretty, setPretty] = createSignal<'pretty' | 'raw'>('pretty')
let responses = 0

function Success(props: { result: SendSuccess; sending: boolean }) {
  const contentType = () => props.result.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? ''
  const image = () => /^image\//i.test(contentType()) && !props.result.truncated
  const bytes = createMemo(() => bytesOf(props.result.bodyBase64))
  const text = createMemo(() => bodyText(bytes(), contentType(), pretty() === 'pretty'))
  const document = createMemo(() => new CodeDocument(`api-response:${++responses}`, { text: text(), path: pathFor(contentType()), save: async () => {} }))
  const json = () => /json/i.test(contentType())
  return (
    <>
      <div class="api-status" aria-label="Response status">
        <Show when={props.sending} fallback={<Badge tone={statusTone(props.result.status)}>{`${props.result.status} ${props.result.statusText}`.trim()}</Badge>}>
          <Spinner /> <span>Sending…</span>
        </Show>
        <span class="api-status-fact">{`${props.result.durationMs} ms`}</span>
        <span class="api-status-fact">{formatSize(props.result.size)}</span>
        <Show when={props.result.redirected}><Badge title={props.result.url}>Redirected</Badge></Show>
        <Show when={props.result.truncated}><Badge tone="warn">Cut off at 5 MB</Badge></Show>
      </div>
      <div class="g-tabs api-tabs" role="tablist" aria-label="Response">
        <For each={[{ id: 'body', label: 'Body' }, { id: 'headers', label: 'Headers', count: props.result.headers.length }, { id: 'timeline', label: 'Timeline' }] as Array<{ id: SuccessTab; label: string; count?: number }>}>
          {(t) => (
            <button type="button" role="tab" class="g-tab" aria-selected={tab() === t.id} data-active={tab() === t.id ? '' : undefined} onClick={() => setTab(t.id)}>
              {t.label}
              <Show when={t.count}><span class="api-tab-count">{t.count}</span></Show>
            </button>
          )}
        </For>
        <span class="spacer" />
        <Show when={tab() === 'body' && !image()}>
          <Show when={json()}>
            <div class="api-pretty"><SegmentedControl<'pretty' | 'raw'> options={[{ value: 'pretty', label: 'Pretty' }, { value: 'raw', label: 'Raw' }]} value={pretty()} onChange={setPretty} /></div>
          </Show>
          <CopyButton text={text} title="Copy the body" />
        </Show>
      </div>
      <div class="api-response-body" data-tab={tab()}>
        <Switch>
          <Match when={tab() === 'body' && !props.result.size}>
            <p class="api-note">The response has no body.</p>
          </Match>
          <Match when={tab() === 'body' && image()}>
            <div class="api-image"><img alt="The response body" src={`data:${contentType()};base64,${props.result.bodyBase64}`} /></div>
          </Match>
          <Match when={tab() === 'body'}>
            <CodeEditor document={document()} label="Response body" readOnly />
          </Match>
          <Match when={tab() === 'headers'}>
            <div class="api-facts"><Facts grouping="rows" items={props.result.headers.map(([label, value]) => ({ label, value, mono: true }))} /></div>
          </Match>
          <Match when={tab() === 'timeline'}>
            <Timeline entries={props.result.timeline} />
          </Match>
        </Switch>
      </div>
    </>
  )
}

function Failure(props: { result: SendFailure; sending: boolean }) {
  const [tab, setTab] = createSignal<'error' | 'timeline'>('error')
  const facts = () => [
    { label: 'URL', value: props.result.url, mono: true },
    ...(props.result.code ? [{ label: 'Code', value: props.result.code, mono: true }] : []),
    ...(props.result.detail && props.result.detail !== props.result.error ? [{ label: 'Detail', value: props.result.detail, mono: true }] : []),
  ]
  return (
    <>
      <div class="api-status" aria-label="Response status">
        <Show when={props.sending} fallback={<Badge tone="danger">No response</Badge>}>
          <Spinner /> <span>Sending…</span>
        </Show>
        <span class="api-status-fact">{`${props.result.durationMs} ms`}</span>
      </div>
      <div class="g-tabs api-tabs" role="tablist" aria-label="Response">
        <button type="button" role="tab" class="g-tab" aria-selected={tab() === 'error'} data-active={tab() === 'error' ? '' : undefined} onClick={() => setTab('error')}>Error</button>
        <button type="button" role="tab" class="g-tab" aria-selected={tab() === 'timeline'} data-active={tab() === 'timeline' ? '' : undefined} onClick={() => setTab('timeline')}>Timeline</button>
      </div>
      <div class="api-response-body">
        <Show when={tab() === 'error'} fallback={<Timeline entries={props.result.timeline} />}>
          <div class="api-facts">
            <Alert>{props.result.error}</Alert>
            <Facts grouping="rows" items={facts()} />
          </div>
        </Show>
      </div>
    </>
  )
}

/** What came back for the request on screen: its status, body, headers and timeline, or why nothing did. */
export function ResponseView(props: { entry: Entry }) {
  const result = () => props.entry.result()
  return (
    <div class="api-response" aria-label="Response">
      <Show when={props.entry.error()}>{(message) => <div class="api-response-alert"><Alert>{message()}</Alert></div>}</Show>
      <Switch
        fallback={
          <Show when={!props.entry.error()}>
            <EmptyState
              icon="send"
              title={props.entry.sending() ? 'Sending…' : 'No response yet'}
              body={props.entry.sending() ? undefined : <>Send the request with <Kbd>⌘↵</Kbd> to see what comes back.</>}
            />
          </Show>
        }
      >
        <Match when={result()?.ok && (result() as SendSuccess)} keyed>
          {(ok) => <Success result={ok} sending={props.entry.sending()} />}
        </Match>
        <Match when={result() && !result()!.ok && (result() as SendFailure)} keyed>
          {(failed) => <Failure result={failed} sending={props.entry.sending()} />}
        </Match>
      </Switch>
    </div>
  )
}
