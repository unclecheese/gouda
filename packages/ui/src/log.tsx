import { onCleanup, onMount, Show, type JSX } from 'solid-js'
import { StatusDot, type Tone } from './kit.tsx'
import './log.css'

// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]/g

/** Text a command put out, as a log shows it: without its colour codes, and each line as its last carriage return left it. */
export const logText = (text: string): string => text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/^[^\n]*\r/gm, '')

/** A log's heading: what it's the log of, how it's going, and anything to do about it. */
export function LogHead(props: { tone: Tone; title: string; meta: string; children?: JSX.Element }) {
  return (
    <div class="g-log-head">
      <StatusDot tone={props.tone} />
      <span class="g-log-title">{props.title}</span>
      <span class="g-log-meta">{props.meta}</span>
      <span class="g-log-actions">{props.children}</span>
    </div>
  )
}

/** A part of a log, such as a workflow step, with its heading and what it put out. */
export function LogPart(props: { tone: Tone; title: string; meta: string; text?: string; error?: string | null }) {
  return (
    <section class="g-log-part" aria-label={props.title}>
      <div class="g-log-part-head">
        <StatusDot tone={props.tone} />
        <span class="g-log-part-title">{props.title}</span>
        <span class="g-log-meta">{props.meta}</span>
      </div>
      <Show when={props.text}>{(text) => <pre class="g-log-text">{logText(text())}</pre>}</Show>
      <Show when={props.error}>{(error) => <pre class="g-log-text g-log-error">{error()}</pre>}</Show>
    </section>
  )
}

/** A log's scrolling body, which follows what's added while it's scrolled to the end, and stays put while it isn't. */
export function LogScroll(props: { label: string; children: JSX.Element }) {
  let box!: HTMLDivElement
  let following = true
  onMount(() => {
    box.scrollTop = box.scrollHeight
    const observer = new MutationObserver(() => {
      if (following) box.scrollTop = box.scrollHeight
    })
    observer.observe(box, { childList: true, subtree: true, characterData: true })
    onCleanup(() => observer.disconnect())
  })
  return (
    <div ref={box} class="g-log" role="log" aria-label={props.label} onScroll={() => (following = box.scrollHeight - box.scrollTop - box.clientHeight < 24)}>
      {props.children}
    </div>
  )
}
