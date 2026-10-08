import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { Button, EmptyState } from '@gouda/ui/kit.tsx'
import type { AgentCommand, AgentEventRecord, RequestResolution } from '../contract/events.ts'
import { answerRequest, type AgentsApi } from './api.ts'
import { Composer } from './Composer.tsx'
import type { Drafts } from './drafts.ts'
import { FilePeek } from './FilePeek.tsx'
import type { Peek, PeekTarget } from './peek.ts'
import { SessionTabs } from './SessionTabs.tsx'
import { Transcript } from './Transcript.tsx'
import type { Transcripts } from './transcripts.ts'
import './agent.css'

export function AgentView(props: {
  api: AgentsApi
  transcripts: Transcripts
  drafts: Drafts
  worktreeId: string
  worktreeName: string
  worktreePath: string
  /** The worktree's files, relative to its folder, for linking relative paths. */
  worktreeFiles?: ReadonlySet<string>
  sessions: Session[]
  activeId: string | null
  onSelect(id: string): void
  onNew(): void
  onClose(id: string): void
  onOpenOrigin?(session: Session): void
  onError(error: unknown): void
  /** The file the worktree's File peek shows, if it's open. */
  peek: Peek | null
  onPeek(target: PeekTarget): void
  onClosePeek(): void
  onReloadPeek(): void
  onPeekBack(): void
  onPeekForward(): void
  /** Reads a file for the peek by absolute or `~/` path. */
  readFile(path: string): Promise<LocalFile>
  /** Opens a file in the worktree, by its relative path, in the Editor. */
  onOpenInEditor(path: string, line?: number): void
  onReveal(path: string): void
  /** The peek's width in pixels on this device, or null for the default. */
  peekWidth: number | null
  onPeekWidth(width: number): void
  onOpenUrl(url: string): void
}) {
  const active = createMemo(() => props.sessions.find((s) => s.id === props.activeId) ?? props.sessions[0] ?? null)

  const [commands, setCommands] = createSignal<Record<string, AgentCommand[]>>({})
  createEffect(() => {
    const id = active()?.id
    if (!id || commands()[id]) return
    props.api.get<AgentCommand[]>(`/v1/sessions/${id}/commands`)
      .then((list) => setCommands((all) => (all[id] ? all : { ...all, [id]: list })))
      .catch(() => undefined)
  })
  onCleanup(props.api.on('agents:commands', (payload: { sessionId: string; commands: AgentCommand[] }) => {
    setCommands((all) => ({ ...all, [payload.sessionId]: payload.commands }))
  }))

  const [written, setWritten] = createSignal<{ path: string } | null>(null)
  onCleanup(props.api.on('agents:event', ({ event }: AgentEventRecord) => {
    if (event.type === 'tool' && event.tool.kind === 'edit' && event.tool.status === 'completed' && event.tool.filePath) setWritten({ path: event.tool.filePath })
  }))

  const send = async (text: string) => {
    const session = active()
    if (!session) return false
    try {
      await props.api.post(`/v1/sessions/${session.id}/prompt`, { text })
      return true
    } catch (error) {
      props.onError(error)
      return false
    }
  }
  const interrupt = () => {
    const session = active()
    if (session) props.api.post(`/v1/sessions/${session.id}/cancel`).catch(props.onError)
  }
  const answer = (requestId: string, resolution: RequestResolution) => {
    const session = active()
    if (session) answerRequest(props.api, session.id, requestId, resolution).catch(props.onError)
  }

  const rename = (id: string, title: string) => {
    props.api.patch(`/v1/sessions/${id}`, { title }).catch(props.onError)
  }

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || active()?.state !== 'running') return
    if (document.querySelector('.g-overlay')) return
    event.preventDefault()
    interrupt()
  }
  onMount(() => window.addEventListener('keydown', onKey))
  onCleanup(() => window.removeEventListener('keydown', onKey))

  return (
    <div class="agent">
      <SessionTabs sessions={props.sessions} activeId={active()?.id ?? null} onSelect={props.onSelect} onNew={props.onNew} onClose={props.onClose} onRename={rename} onOpenOrigin={props.onOpenOrigin} />
      <Show
        when={active()}
        keyed
        fallback={<EmptyState icon="agent" title="No sessions" body={`Start a Claude session in ${props.worktreeName}.`} action={<Button variant="filled" icon="plus" onClick={() => props.onNew()}>new</Button>} />}
      >
        {(session) => (
          <>
            <div class="agent-body">
              <Transcript
                session={session}
                root={props.worktreePath}
                files={props.worktreeFiles}
                records={props.transcripts.records(session.id)}
                onAnswer={answer}
                onPeek={props.onPeek}
                onOpenUrl={props.onOpenUrl}
              />
              <Show when={props.peek}>
                {(peek) => (
                  <FilePeek
                    peek={peek()}
                    worktreeId={props.worktreeId}
                    read={props.readFile}
                    onOpenInEditor={props.onOpenInEditor}
                    onClose={props.onClosePeek}
                    onReload={props.onReloadPeek}
                    onBack={props.onPeekBack}
                    onForward={props.onPeekForward}
                    onReveal={props.onReveal}
                    written={written()}
                    width={props.peekWidth}
                    onResize={props.onPeekWidth}
                  />
                )}
              </Show>
            </div>
            <Composer
              placeholder={`Tell Claude what to do in ${props.worktreeName}`}
              running={session.state === 'running'}
              commands={commands()[session.id]}
              draft={props.drafts.get(session.id)}
              onDraft={(text) => props.drafts.set(session.id, text)}
              disabled={session.closedAt != null}
              onSend={send}
              onInterrupt={interrupt}
            />
          </>
        )}
      </Show>
    </div>
  )
}
