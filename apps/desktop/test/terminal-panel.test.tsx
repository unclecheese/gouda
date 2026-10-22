import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import { TerminalView } from '@gouda/plugin-terminal/client/TerminalView.tsx'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

vi.mock('@gouda/plugin-terminal/client/XtermPane.tsx', () => ({
  XtermPane: (props: { url: string }) => <div data-testid="xterm">{props.url}</div>,
}))

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const terminal = (id: string) => ({ id, worktreeId: 'w1', title: 'zsh', exited: false, createdAt: 0 })

test('a terminal view that starts one opens it when the worktree has none, and says when the last one closes', async () => {
  const fake = fakeApi({ '/v1/terminals?worktreeId=w1': [], 'POST /v1/worktrees/w1/terminals': terminal('t1') })
  const onEmpty = vi.fn()
  render(() => <TerminalView api={fake.api} worktreeId="w1" autoStart onEmpty={onEmpty} onError={(e) => { throw e }} />)
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t1/stream')

  fireEvent.click(screen.getByTitle('Close terminal'))
  expect(onEmpty).toHaveBeenCalledOnce()
  fake.emit('terminals:changed', { worktreeId: 'w1' })
  await waitFor(() => expect(screen.queryByTestId('xterm')).toBeNull())
  expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
})

test('while its first terminal starts, a terminal view shows it starting rather than offering a new one', async () => {
  let started!: (terminal: unknown) => void
  const fake = fakeApi({ '/v1/terminals?worktreeId=w1': [], 'POST /v1/worktrees/w1/terminals': () => new Promise((resolve) => (started = resolve)) })
  render(() => <TerminalView api={fake.api} worktreeId="w1" autoStart onError={(e) => { throw e }} />)
  await waitFor(() => expect(document.querySelector('.terminal-starting')).toBeTruthy())
  expect(screen.queryByText('new terminal')).toBeNull()

  started(terminal('t1'))
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t1/stream')
  expect(document.querySelector('.terminal-starting')).toBeNull()
})

test('a terminal that fails to start offers to open one', async () => {
  const fake = fakeApi({ '/v1/terminals?worktreeId=w1': [], 'POST /v1/worktrees/w1/terminals': new Error('no shell') })
  const onError = vi.fn()
  render(() => <TerminalView api={fake.api} worktreeId="w1" autoStart onError={onError} />)
  expect(await screen.findByText('new terminal')).toBeTruthy()
  expect(onError).toHaveBeenCalledOnce()
})

test('a terminal view switches to the terminal it is asked to show', async () => {
  const fake = fakeApi({ '/v1/terminals?worktreeId=w1': [terminal('t1'), terminal('t2')] })
  const [show, setShow] = createSignal<string | null>(null)
  render(() => <TerminalView api={fake.api} worktreeId="w1" showId={show()} onError={(e) => { throw e }} />)
  expect((await screen.findByTestId('xterm')).textContent).toContain('/t1/')
  setShow('t2')
  await waitFor(() => expect(screen.getByTestId('xterm').textContent).toContain('/t2/'))
})

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = { id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0 }
const session: Session = { id: 's1', worktreeId: 'w1', title: 'Work', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }

function mountShell(ui: Record<string, unknown> = {}) {
  localStorage.setItem('gouda.ui', JSON.stringify({ projectId: 'p1', worktreeByProject: { p1: 'w1' }, ...ui }))
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree],
    '/v1/git/status': {},
    '/v1/github/prs': {},
    '/v1/sessions': [session],
    '/v1/sessions/s1/events': [],
    '/v1/sessions/s1/commands': [],
    '/v1/sessions/s1/queue': [],
    '/v1/worktrees/w1/files': [],
    '/v1/terminals?worktreeId=w1': [],
    'POST /v1/worktrees/w1/terminals': terminal('t1'),
  })
  render(() => <StaticServiceProvider client={fake.api}><AppProvider api={fake.api}><Shell /></AppProvider></StaticServiceProvider>)
  return fake
}

const railButton = (title: string) => document.querySelector<HTMLButtonElement>(`.tools .tool[title="${title}"]`)!

test('the Terminal tool opens a panel under the agent, starting a terminal, and closes it again', async () => {
  mountShell()
  await screen.findByLabelText('Prompt')
  fireEvent.click(railButton('Terminal'))
  const panel = await screen.findByRole('region', { name: 'Terminal' })
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t1/stream')
  expect(screen.getByLabelText('Prompt')).toBeTruthy()
  expect(railButton('Terminal').getAttribute('aria-pressed')).toBe('true')
  expect(railButton('Agent').getAttribute('aria-pressed')).toBe('true')
  expect(panel.style.height).toBe('280px')

  fireEvent.click(railButton('Terminal'))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Terminal' })).toBeNull())
})

test('Hide terminal and closing the last terminal both put the panel away', async () => {
  mountShell({ terminalOpen: true })
  await screen.findByTestId('xterm')
  fireEvent.click(screen.getByTitle('Hide terminal'))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Terminal' })).toBeNull())

  fireEvent.click(railButton('Terminal'))
  fireEvent.click(await screen.findByTitle('Close terminal'))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Terminal' })).toBeNull())
})

test('the panel grows from its top edge by keyboard too, and keeps its height', async () => {
  mountShell({ terminalOpen: true })
  const handle = await screen.findByRole('separator', { name: 'Resize terminal' })
  fireEvent.keyDown(handle, { key: 'ArrowUp' })
  expect(screen.getByRole('region', { name: 'Terminal' }).style.height).toBe('304px')
  expect(JSON.parse(localStorage.getItem('gouda.ui')!).terminalHeight).toBe(304)
})

test('a terminal remembered as the open tool comes back as the agent with the panel open', async () => {
  mountShell({ tool: 'terminal' })
  await screen.findByLabelText('Prompt')
  expect(await screen.findByRole('region', { name: 'Terminal' })).toBeTruthy()
})
