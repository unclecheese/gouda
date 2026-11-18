import { createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, onMount, Show, Switch } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import { UsageLine } from '@gouda/ui/usage.tsx'
import type { AgentEventRecord, AgentToolCall, PromptFile, QueuedPrompt, RequestResolution } from '../contract/events.ts'
import type { AgentsApi } from './api.ts'
import { Markdown } from './markdown.tsx'
import { isAbsolute } from './paths.ts'
import type { PeekTarget } from './peek.ts'
import { isImage } from './promptFiles.ts'
import { currentActivity, formatDuration, lastPromptAt, pendingRequest, reuseBlocks, toBlocks, toolSubject, toolVerb, type AgentItem, type Block } from './model.ts'
import { RequestCard, resolutionLabel } from './RequestCard.tsx'
import { followScroll, type ScrollFollow } from './scrollFollow.ts'
import { ToolImages } from './ToolImages.tsx'

type UserBlock = Extract<Block, { kind: 'user' }>

const agentBlock = (block: Block) => (block.kind === 'agent' ? block : null)

const clock = (at: number) => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function Transcript(props: {
  api: Pick<AgentsApi, 'blob'>
  session: Session
  root: string
  records: AgentEventRecord[]
  /** Prompts waiting for the session's next turn. */
  queued?: QueuedPrompt[]
  /** The worktree's files, relative to `root`; a relative path in Claude's text is linked when it's one of them. */
  files?: ReadonlySet<string>
  onAnswer(requestId: string, resolution: RequestResolution): void
  onUnqueue?(promptId: string): void
  /** Sends a queued prompt into the turn under way, for Claude to read at its next step. Absent leaves the button out. */
  onSendNow?(promptId: string): void
  /** Starts a queued prompt now, in a new session carrying on from this one. Absent leaves the button out. */
  onBranch?(promptId: string): void
  /** A file link was clicked. */
  onPeek(target: PeekTarget): void
  /** A web link was clicked. */
  onOpenUrl(url: string): void
}) {
  let scroller: HTMLDivElement | undefined
  let inner: HTMLDivElement | undefined
  let scroll: ScrollFollow | undefined
  // Each event redraws only the turns and items it changed: unchanged ones keep their objects, and turns and
  // items are drawn by position, so a long session costs no more to update than a short one.
  const blocks = createMemo<Block[]>((previous) => reuseBlocks(previous, toBlocks(props.records)), [])
  const live = createMemo(() => pendingRequest(props.records))
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(tick))

  onMount(() => {
    scroll = followScroll(scroller!, inner!)
    onCleanup(() => scroll!.dispose())
  })
  createEffect(on(() => [props.records.length, props.records.at(-1), props.session.state, props.queued?.length], () => {
    queueMicrotask(() => scroll?.follow())
  }))
  createEffect(on(() => props.session.id, () => scroll?.pin(), { defer: true }))

  // Links never navigate the app: file links open the peek and web links open outside it.
  const onClick = (event: MouseEvent) => {
    const link = (event.target as Element).closest('a')
    if (!link) return
    event.preventDefault()
    const { path, line, endLine } = link.dataset
    if (path) props.onPeek({ path, ...(line && { line: Number(line) }), ...(endLine && { endLine: Number(endLine) }) })
    else if (/^https?:/i.test(link.getAttribute('href') ?? '')) props.onOpenUrl(link.getAttribute('href')!)
  }

  const resolve = (relative: string) => (props.files?.has(relative) ? `${props.root}/${relative}` : undefined)

  const lastAgentEnd = () => {
    const last = blocks().at(-1)
    return last?.kind === 'agent' && last.endedAt ? last : null
  }

  return (
    <div class="transcript" ref={scroller} onClick={onClick}>
      <div class="transcript-inner" ref={inner}>
        <div class="session-line">session · {props.session.title} · started {clock(props.session.createdAt)}</div>
        <Index each={blocks()}>
          {(block) => (
            <div class="turn">
              <span class="turn-time">{clock(block().at)}</span>
              <div class="turn-body" style={block().kind === 'user' ? { gap: '6px' } : undefined}>
                <Show
                  when={agentBlock(block())}
                  fallback={
                    <>
                      <span class="speaker">you</span>
                      <Show when={(block() as UserBlock).text}><div class="prompt-card"><span class="glyph">›</span><span class="text">{(block() as UserBlock).text}</span></div></Show>
                      <Show when={(block() as UserBlock).files}>{(files) => <SentFiles api={props.api} files={files()} />}</Show>
                    </>
                  }
                >
                  {(agent) => (
                    <>
                      <span class="speaker" data-agent>claude</span>
                      <Index each={agent().items}>
                        {(item) => <Item api={props.api} item={item()} root={props.root} resolve={resolve} live={live()?.requestId} onAnswer={props.onAnswer} />}
                      </Index>
                      <UsageLine class="turn-usage" usage={agent().usage} />
                    </>
                  )}
                </Show>
              </div>
            </div>
          )}
        </Index>
        <Switch>
          <Match when={props.session.state === 'running'}>
            <div class="status-line">
              <span class="working-dot" />
              <span class="working">working</span>
              <span>{[currentActivity(props.records), lastPromptAt(props.records) ? formatDuration(now() - lastPromptAt(props.records)!) : null].filter(Boolean).join(' · ')}</span>
              <span class="g-kbd" style={{ 'margin-left': '6px' }}>esc</span>
              <span class="hint">interrupt</span>
            </div>
          </Match>
          <Match when={props.session.state === 'idle' && lastAgentEnd()}>
            {(block) => {
              const started = lastPromptAt(props.records)
              return (
                <div class="status-line">
                  <span class="idle-dot" />
                  idle{started ? ` · finished in ${formatDuration(block().endedAt! - started)}` : ''}
                </div>
              )
            }}
          </Match>
        </Switch>
        <For each={props.queued}>
          {(queued) => (
            <div class="turn" data-queued>
              <span class="turn-time" />
              <div class="turn-body" style={{ gap: '6px' }}>
                <span class="speaker">{queued.sent ? 'you · sent, Claude reads it at its next step' : 'you · queued'}</span>
                <div class="prompt-card">
                  <span class="glyph">›</span>
                  <span class="text">{queued.text}</span>
                  <Show when={!queued.sent}>
                    <Show when={props.onSendNow}>
                      {(onSendNow) => (
                        <button type="button" class="unqueue" aria-label="Send now" title="Send now. Claude reads it at its next step" onClick={() => onSendNow()(queued.id)}>
                          <Icon name="send" size={11} stroke={2.2} />
                        </button>
                      )}
                    </Show>
                    <Show when={props.onBranch}>
                      {(onBranch) => (
                        <button type="button" class="unqueue" data-branch title="Start now in a new session" onClick={() => onBranch()(queued.id)}>
                          <Icon name="git-branch" size={11} stroke={2.2} />
                        </button>
                      )}
                    </Show>
                    <button type="button" class="unqueue" title="Remove from queue" onClick={() => props.onUnqueue?.(queued.id)}>
                      <Icon name="x" size={10} stroke={2.4} />
                    </button>
                  </Show>
                </div>
                <Show when={queued.files}>{(files) => <SentFiles api={props.api} files={files()} />}</Show>
              </div>
            </div>
          )}
        </For>
      </div>
    </div>
  )
}

/** The files a prompt went with: images Claude saw as thumbnails, anything else by name. */
function SentFiles(props: { api: Pick<AgentsApi, 'blob'>; files: PromptFile[] }) {
  const images = () => props.files.flatMap((f) => (f.image ? [f.image] : []))
  const others = () => props.files.filter((f) => !f.image)
  return (
    <div class="sent-files">
      <Show when={images().length}><ToolImages api={props.api} images={images()} title="Attached image" /></Show>
      <Show when={others().length}>
        <div class="file-chips">
          <For each={others()}>
            {(file) => (
              <span class="file-chip" title={file.path ?? file.name}>
                <Icon name={file.folder ? 'folder' : isImage(file) ? 'image' : 'file'} size={12} />
                <span class="file-name">{file.name}</span>
              </span>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

function Item(props: {
  api: Pick<AgentsApi, 'blob'>
  item: AgentItem
  root: string
  resolve(relative: string): string | undefined
  live: string | undefined
  onAnswer(requestId: string, resolution: RequestResolution): void
}) {
  return (
    <Switch>
      <Match when={props.item.kind === 'text' && props.item}>{(item) => <Markdown class="agent-text" text={item().text} files resolve={props.resolve} />}</Match>
      <Match when={props.item.kind === 'reasoning' && props.item}>
        {(item) => (
          <details class="reasoning">
            <summary>thinking</summary>
            <Markdown text={item().text} files resolve={props.resolve} />
          </details>
        )}
      </Match>
      <Match when={props.item.kind === 'tools' && props.item}>
        {(item) => (
          <div class="tool-list">
            <For each={item().tools}>{(tool) => <ToolRow api={props.api} tool={tool} root={props.root} />}</For>
          </div>
        )}
      </Match>
      <Match when={props.item.kind === 'plan' && props.item}>
        {(item) => {
          const done = () => item().entries.filter((e) => e.status === 'completed').length
          return (
            <div class="plan-card">
              <span class="g-label">todo · {done()}/{item().entries.length}</span>
              <For each={item().entries}>
                {(entry) => (
                  <div class="plan-entry" data-status={entry.status}>
                    <span class="box">{entry.status === 'completed' ? '[x]' : entry.status === 'in_progress' ? '[~]' : '[ ]'}</span>
                    <span class="text">{entry.text}</span>
                  </div>
                )}
              </For>
            </div>
          )
        }}
      </Match>
      <Match when={props.item.kind === 'request' && props.item}>
        {(item) => (
          <Show
            when={item().request.resolution === undefined}
            fallback={
              <div class="resolved-request">
                <Icon name="check" size={12} style={{ color: 'var(--good)' }} />
                <span class="what">{item().request.title}</span>
                <span>→ {resolutionLabel(item().request)}</span>
              </div>
            }
          >
            <div style={{ 'margin-left': '-70px' }}>
              <RequestCard
                request={item().request}
                live={props.live === item().request.requestId}
                onAnswer={(resolution) => props.onAnswer(item().request.requestId, resolution)}
              />
            </div>
          </Show>
        )}
      </Match>
      <Match when={props.item.kind === 'error' && props.item}>
        {(item) => <div class="error-card"><Icon name="alert" size={14} />{item().message}</div>}
      </Match>
      <Match when={props.item.kind === 'notice' && props.item}>{(item) => <div class="notice">{item().message}</div>}</Match>
    </Switch>
  )
}

function ToolRow(props: { api: Pick<AgentsApi, 'blob'>; tool: AgentToolCall; root: string }) {
  const [open, setOpen] = createSignal(false)
  const detail = () => props.tool.output ?? props.tool.input
  const file = () => {
    const path = props.tool.filePath
    return path && (isAbsolute(path) ? path : `${props.root}/${path}`)
  }
  const toggle = (event: MouseEvent) => {
    if (!(event.target as Element).closest('a') && detail()) setOpen(!open())
  }
  return (
    <>
      <div
        class="tool-row"
        data-status={props.tool.status ?? 'completed'}
        data-expandable={detail() ? '' : undefined}
        title={props.tool.title}
        onClick={toggle}
      >
        <span class="dot">●</span>
        <span class="verb">{toolVerb(props.tool)}</span>
        <span class="subject">
          <Show when={file()} fallback={toolSubject(props.tool, props.root)}>
            {(path) => (
              <a class="file-link" href="#" data-path={path()} data-line={props.tool.line}>{toolSubject(props.tool, props.root)}</a>
            )}
          </Show>
        </span>
        <span class="meta">
          <Show when={props.tool.additions != null}>
            <span class="add">+{props.tool.additions}</span>
            <Show when={props.tool.deletions}><span class="del">−{props.tool.deletions}</span></Show>
          </Show>
          <Show when={props.tool.status === 'failed'}><span class="del">failed</span></Show>
        </span>
      </div>
      <Show when={open() && detail()}>{(text) => <pre class="tool-detail">{text()}</pre>}</Show>
      <Show when={props.tool.images?.length ? props.tool.images : null}>{(images) => <ToolImages api={props.api} images={images()} title={props.tool.title} />}</Show>
    </>
  )
}
