import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import type { AgentsApi } from '@gouda/plugin-agents/client/api.ts'
import { AgentView } from '@gouda/plugin-agents/client/AgentView.tsx'
import { Composer } from '@gouda/plugin-agents/client/Composer.tsx'
import { createDrafts } from '@gouda/plugin-agents/client/drafts.ts'
import type { PeekControls } from '@gouda/plugin-agents/client/peek.ts'
import type { FileDrag, FileSource } from '@gouda/plugin-agents/client/promptFiles.ts'
import { Transcript } from '@gouda/plugin-agents/client/Transcript.tsx'
import { createTranscripts } from '@gouda/plugin-agents/client/transcripts.ts'
import type { Session } from '@gouda/protocol/domain.ts'

afterEach(cleanup)

const session = (id: string, closedAt: number | null = null): Session => ({
  id, worktreeId: 'w', title: id, harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt,
})

const chips = () => [...document.querySelectorAll('.composer-files .file-name')].map((e) => e.textContent)

const png = () => new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })

function composer(props: { pickFiles?(): Promise<string[] | null> } = {}) {
  const onSend = vi.fn().mockResolvedValue(true)
  render(() => <Composer placeholder="x" running={false} onSend={onSend} onInterrupt={() => {}} pickFiles={props.pickFiles} />)
  const input = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  return { input, onSend, send: screen.getByRole('button', { name: 'Send' }), attach: screen.getByRole('button', { name: /attach/ }) }
}

test('picked files show by name, can be taken off, and go with the prompt, which then lets them go', async () => {
  const { input, onSend, attach } = composer({ pickFiles: async () => ['/Users/me/shot.png', '/Users/me/notes/plan.md'] })
  fireEvent.click(attach)
  await waitFor(() => expect(chips()).toEqual(['shot.png', 'plan.md']))
  expect(document.querySelector('.composer-files img')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Remove plan.md' }))
  expect(chips()).toEqual(['shot.png'])

  fireEvent.input(input, { target: { value: 'what is this' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(chips()).toEqual([]))
  expect(onSend).toHaveBeenCalledWith('what is this', [{ key: '/Users/me/shot.png', name: 'shot.png', path: '/Users/me/shot.png' }])
})

test('files alone can be sent, and the picker backing out adds nothing', async () => {
  const pick = vi.fn<() => Promise<string[] | null>>().mockResolvedValueOnce(null).mockResolvedValueOnce(['/tmp/log.txt'])
  const { onSend, send, attach } = composer({ pickFiles: pick })
  fireEvent.click(attach)
  await Promise.resolve()
  expect(chips()).toEqual([])
  expect(send.getAttribute('aria-disabled')).toBe('true')

  fireEvent.click(attach)
  await waitFor(() => expect(chips()).toEqual(['log.txt']))
  expect(send.getAttribute('aria-disabled')).toBe('false')
  fireEvent.click(send)
  expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ path: '/tmp/log.txt' })])
})

test('a pasted image attaches with a thumbnail, while a paste with text in it pastes the text', async () => {
  const { input, onSend } = composer()
  fireEvent.paste(input, { clipboardData: { files: [png()], getData: () => '' } })
  await waitFor(() => expect(chips()).toEqual(['image.png']))
  expect(document.querySelector('.composer-files img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw==')

  fireEvent.paste(input, { clipboardData: { files: [png()], getData: () => 'A1\tB1' } })
  await Promise.resolve()
  expect(chips()).toEqual(['image.png'])

  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'image.png', mimeType: 'image/png', data: 'iVBORw==', size: 4 })])
})

test('without a picker of its own, attach opens the browser’s, whose files go as their bytes', async () => {
  const { attach } = composer()
  const picker = document.querySelector('input[type=file]') as HTMLInputElement
  const opened = vi.spyOn(picker, 'click')
  fireEvent.click(attach)
  expect(opened).toHaveBeenCalled()
  fireEvent.change(picker, { target: { files: [new File(['hello'], 'hello.txt', { type: 'text/plain' })] } })
  await waitFor(() => expect(chips()).toEqual(['hello.txt']))
})

function fakeApi() {
  const api = {
    get: vi.fn(async (): Promise<unknown> => []),
    blob: vi.fn(async () => new Blob()),
    post: vi.fn(async () => ({ queued: false })),
    put: vi.fn(async () => null),
    patch: vi.fn(async () => null),
    del: vi.fn(async () => null),
    on: () => () => {},
  }
  return api as unknown as AgentsApi & typeof api
}

const noPeek: PeekControls = {
  current: () => null, open: () => {}, close: () => {}, reload: () => {}, back: () => {}, forward: () => {},
  read: async () => { throw new Error('no peek') }, image: async () => new Blob(), openInEditor: () => {}, reveal: () => {}, width: () => null, setWidth: () => {},
}

function agentView(sessions: Session[], files?: FileSource) {
  const api = fakeApi()
  const drafts = createDrafts()
  const transcripts = createTranscripts(api)
  render(() => (
    <AgentView
      api={api} transcripts={transcripts} drafts={drafts} worktreeId="w" worktreeName="main" worktreePath="/w"
      sessions={sessions} activeId={sessions[0]!.id} onSelect={() => {}} onNew={() => {}} onClose={() => {}}
      onError={() => {}} peek={noPeek} onOpenUrl={() => {}} files={files}
    />
  ))
  const view = document.querySelector('.agent') as HTMLElement
  vi.spyOn(view, 'getBoundingClientRect').mockReturnValue({ left: 100, top: 0, right: 900, bottom: 600 } as DOMRect)
  return { api, drafts, view }
}

test('files dropped on the session attach by path and are posted with the prompt', async () => {
  let drag: (event: FileDrag) => void = () => {}
  const { api } = agentView([session('s1')], { pick: async () => null, onDrag: (handler) => ((drag = handler), () => {}) })

  drag({ type: 'over', x: 50, y: 50 })
  expect(screen.queryByText('Drop to attach')).toBeNull()
  drag({ type: 'over', x: 400, y: 300 })
  expect(screen.getByText('Drop to attach')).toBeTruthy()
  drag({ type: 'drop', x: 50, y: 50, paths: ['/elsewhere.txt'] })
  expect(screen.queryByText('Drop to attach')).toBeNull()
  drag({ type: 'drop', x: 400, y: 300, paths: ['/Users/me/spec.pdf', '/Users/me/designs'] })
  expect(chips()).toEqual(['spec.pdf', 'designs'])

  const input = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  fireEvent.input(input, { target: { value: 'read these' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(api.post).toHaveBeenCalledWith('/v1/sessions/s1/prompt', { text: 'read these', files: [{ path: '/Users/me/spec.pdf' }, { path: '/Users/me/designs' }] })
  await waitFor(() => expect(chips()).toEqual([]))
})

test('a closed session takes no drops', () => {
  let drag: (event: FileDrag) => void = () => {}
  agentView([session('s1', 1)], { pick: async () => null, onDrag: (handler) => ((drag = handler), () => {}) })
  drag({ type: 'over', x: 400, y: 300 })
  expect(screen.queryByText('Drop to attach')).toBeNull()
  drag({ type: 'drop', x: 400, y: 300, paths: ['/Users/me/spec.pdf'] })
  expect(chips()).toEqual([])
  expect((screen.getByRole('button', { name: /attach/ }) as HTMLButtonElement).disabled).toBe(true)
})

test('in a browser, files dropped on the session attach as their bytes', async () => {
  const { api, view } = agentView([session('s1')])
  const dataTransfer = { types: ['Files'], files: [png()] }
  fireEvent.dragOver(view, { dataTransfer })
  expect(screen.getByText('Drop to attach')).toBeTruthy()
  fireEvent.drop(view, { dataTransfer })
  await waitFor(() => expect(chips()).toEqual(['image.png']))
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(api.post).toHaveBeenCalledWith('/v1/sessions/s1/prompt', { text: '', files: [{ name: 'image.png', mimeType: 'image/png', data: 'iVBORw==' }] })
})

test('a prompt’s files show under it, images as thumbnails, and a queued prompt’s too', () => {
  const files = [
    { name: 'shot.png', size: 4, mimeType: 'image/png', path: '/Users/me/shot.png', image: { id: 'a'.repeat(64), mimeType: 'image/png' } },
    { name: 'spec.pdf', size: 9, path: '/Users/me/spec.pdf' },
    { name: 'designs', path: '/Users/me/designs', folder: true as const },
  ]
  render(() => (
    <Transcript
      api={{ blob: async () => new Blob() }}
      session={session('s1')}
      root="/w"
      records={[{ sessionId: 's1', seq: 1, at: 0, event: { type: 'user_message', text: '', files } }]}
      queued={[{ id: 'q1', text: 'and this', files: [{ name: 'later.txt', size: 3, mimeType: 'text/plain' }] }]}
      onAnswer={() => {}}
      onPeek={() => {}}
      onOpenUrl={() => {}}
    />
  ))
  const sent = document.querySelector('.turn:not([data-queued]) .sent-files') as HTMLElement
  expect(document.querySelector('.turn:not([data-queued]) .prompt-card')).toBeNull()
  expect([...sent.querySelectorAll('.file-name')].map((e) => e.textContent)).toEqual(['spec.pdf', 'designs'])
  expect(sent.querySelectorAll('.tool-image')).toHaveLength(1)
  const queued = screen.getByText('and this').closest('[data-queued]') as HTMLElement
  expect(within(queued).getByText('later.txt')).toBeTruthy()
})
