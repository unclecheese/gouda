import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { EmptyState, Icon } from '@gouda/ui/kit.tsx'
import type { AgentCommand, AgentEventRecord, PromptFileInput, RequestResolution } from '../contract/events.ts'
import { answerRequest, type AgentsApi } from './api.ts'
import { Composer } from './Composer.tsx'
import type { Drafts } from './drafts.ts'
import { FilePeek } from './FilePeek.tsx'
import type { PeekControls } from './peek.ts'
import { fromBlob, fromPath, toInput, type DraftFile, type FileSource } from './promptFiles.ts'
import type { SettingKey } from './SessionSettings.tsx'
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
  /** Starts a session for the first message written while none is open, and resolves with its id. */
  onStart?(): Promise<string>
  onClose(id: string): void
  /** Starts a session carrying on from this one's conversation. */
  onFork?(id: string): void
  /** Starts a session's queued prompt now, in a new session carrying on from its conversation. */
  onBranch?(sessionId: string, promptId: string): void
  /** Starts what's written, or nothing yet, in a new session carrying on from a session's conversation, and shows it. */
  onBranchPrompt?(sessionId: string, text: string, files: PromptFileInput[]): Promise<void>
  onOpenOrigin?(session: Session): void
  onError(error: unknown): void
  /** The worktree's File peek. */
  peek: PeekControls
  onOpenUrl(url: string): void
  /** Picks files and hears files dropped on the window, by their paths. Absent uses the browser's picker and drops. */
  files?: FileSource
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

  const send = async (text: string, files: DraftFile[], now = false) => {
    const session = active()
    if (!session) return false
    try {
      await props.api.post(`/v1/sessions/${session.id}/prompt`, { text, ...(files.length ? { files: files.map(toInput) } : {}), ...(now ? { now } : {}) })
      return true
    } catch (error) {
      props.onError(error)
      return false
    }
  }
  // With no session open, the first message starts one. Its draft is the worktree's until then.
  const firstDraft = () => `new:${props.worktreeId}`
  const sendFirst = async (text: string, files: DraftFile[]) => {
    let id: string | null = null
    try {
      id = await props.onStart!()
      await props.api.post(`/v1/sessions/${id}/prompt`, files.length ? { text, files: files.map(toInput) } : { text })
      return true
    } catch (error) {
      if (id) {
        props.drafts.set(id, text)
        props.drafts.setFiles(id, files)
      }
      props.onError(error)
      return false
    }
  }

  const unqueue = (promptId: string) => {
    const session = active()
    if (session) props.api.del(`/v1/sessions/${session.id}/queue/${promptId}`).catch(props.onError)
  }
  const sendNow = (promptId: string) => {
    const session = active()
    if (session) props.api.post(`/v1/sessions/${session.id}/queue/${promptId}/now`).catch(props.onError)
  }
  const interrupt = () => {
    const session = active()
    if (session) props.api.post(`/v1/sessions/${session.id}/cancel`).catch(props.onError)
  }
  const answer = (requestId: string, resolution: RequestResolution) => {
    const session = active()
    if (session) answerRequest(props.api, session.id, requestId, resolution).catch(props.onError)
  }

  const setSetting = (id: string, key: SettingKey, value: string): Promise<boolean> =>
    props.api.put(`/v1/sessions/${id}/${key}`, { [key]: value }).then(() => true, (error) => {
      props.onError(error)
      return false
    })

  const branchPrompt = async (text: string, files: DraftFile[]) => {
    const session = active()
    if (!session || !props.onBranchPrompt) return false
    try {
      await props.onBranchPrompt(session.id, text, files.map(toInput))
      return true
    } catch (error) {
      props.onError(error)
      return false
    }
  }
  /** Whether the session has a conversation to branch from. */
  const conversed = (sessionId: string) => props.transcripts.records(sessionId).some((record) => record.event.type === 'user_message')

  const setRemote = (id: string, enabled: boolean): Promise<void> =>
    props.api.put(`/v1/sessions/${id}/remote`, { enabled }).then(() => undefined, props.onError)

  const pickFiles = () => props.files && (() => props.files!.pick().catch((error) => {
    props.onError(error)
    return null
  }))

  let view: HTMLDivElement | undefined
  const [dropping, setDropping] = createSignal(false)
  const dropTo = () => {
    const session = active()
    if (!session) return props.onStart ? firstDraft() : null
    return session.closedAt == null ? session.id : null
  }
  const within = (x: number, y: number) => {
    const box = view?.getBoundingClientRect()
    return !!box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
  }
  if (props.files) {
    onCleanup(props.files.onDrag((drag) => {
      if (drag.type === 'leave') return setDropping(false)
      const inside = within(drag.x, drag.y) && dropTo() != null
      setDropping(drag.type === 'over' && inside)
      if (drag.type === 'drop' && inside) props.drafts.attach(dropTo()!, drag.paths.map(fromPath))
    }))
  }
  const browserDrag = (event: DragEvent) => {
    if (props.files || !event.dataTransfer?.types.includes('Files') || !dropTo()) return false
    event.preventDefault()
    return true
  }
  const browserDrop = async (event: DragEvent) => {
    if (!browserDrag(event)) return
    setDropping(false)
    const id = dropTo()!
    const added = await Promise.all([...(event.dataTransfer?.files ?? [])].map(fromBlob)).catch((error) => {
      props.onError(error)
      return []
    })
    props.drafts.attach(id, added)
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
    <div
      class="agent"
      ref={view}
      onDragOver={(e) => browserDrag(e) && setDropping(true)}
      onDragLeave={(e) => !view?.contains(e.relatedTarget as Node | null) && setDropping(false)}
      onDrop={(e) => void browserDrop(e)}
    >
      <Show when={dropping()}>
        <div class="drop-target"><Icon name="paperclip" size={14} stroke={2.2} />Drop to attach</div>
      </Show>
      <SessionTabs sessions={props.sessions} activeId={active()?.id ?? null} onSelect={props.onSelect} onNew={props.onNew} onClose={props.onClose} onRename={rename} onFork={props.onFork} onOpenOrigin={props.onOpenOrigin} />
      <Show
        when={active()}
        keyed
        fallback={
          <Show when={props.onStart} fallback={<EmptyState icon="agent" title="No sessions" body={`Start a Claude session in ${props.worktreeName}.`} />}>
            <div class="agent-body agent-first">
              <span class="agent-first-hint">Claude starts when you send.</span>
            </div>
            <Composer
              autofocus
              placeholder={`Tell Claude what to do in ${props.worktreeName}`}
              running={false}
              draft={props.drafts.get(firstDraft())}
              onDraft={(text) => props.drafts.set(firstDraft(), text)}
              files={props.drafts.files(firstDraft())}
              onFiles={(list) => props.drafts.setFiles(firstDraft(), list)}
              pickFiles={pickFiles()}
              onSend={sendFirst}
              onInterrupt={() => {}}
            />
          </Show>
        }
      >
        {(session) => (
          <>
            <div class="agent-body">
              <Transcript
                api={props.api}
                session={session}
                root={props.worktreePath}
                files={props.worktreeFiles}
                records={props.transcripts.records(session.id)}
                queued={props.transcripts.queued(session.id)}
                onAnswer={answer}
                onUnqueue={unqueue}
                onSendNow={sendNow}
                onBranch={props.onBranch && ((promptId) => props.onBranch!(session.id, promptId))}
                onPeek={props.peek.open}
                onOpenUrl={props.onOpenUrl}
              />
              <Show when={props.peek.current()}>
                {(peek) => <FilePeek peek={peek()} controls={props.peek} worktreeId={props.worktreeId} written={written()} />}
              </Show>
            </div>
            <Composer
              autofocus
              placeholder={`Tell Claude what to do in ${props.worktreeName}`}
              running={session.state === 'running'}
              commands={commands()[session.id]}
              draft={props.drafts.get(session.id)}
              onDraft={(text) => props.drafts.set(session.id, text)}
              files={props.drafts.files(session.id)}
              onFiles={(list) => props.drafts.setFiles(session.id, list)}
              pickFiles={pickFiles()}
              closed={session.closedAt != null}
              mode={session.mode}
              modes={session.modes}
              model={session.model}
              models={session.models}
              effort={session.effort}
              efforts={session.efforts}
              onSetting={session.origin ? undefined : (key, value) => setSetting(session.id, key, value)}
              remote={session.remote}
              onRemote={session.origin ? undefined : (enabled) => setRemote(session.id, enabled)}
              onOpenRemote={props.onOpenUrl}
              onBranch={props.onBranchPrompt && !session.origin && conversed(session.id) ? branchPrompt : undefined}
              onSend={send}
              onSendNow={(text, files) => send(text, files, true)}
              onInterrupt={interrupt}
            />
          </>
        )}
      </Show>
    </div>
  )
}
