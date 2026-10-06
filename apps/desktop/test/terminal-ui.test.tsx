import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { TerminalView } from '@gouda/plugin-terminal/client/TerminalView.tsx'
import { fakeApi } from './fake-api.ts'

vi.mock('@gouda/plugin-terminal/client/XtermPane.tsx', () => ({
  XtermPane: (props: { url: string }) => <div data-testid="xterm">{props.url}</div>,
}))

afterEach(cleanup)

const terminal = (id: string) => ({ id, worktreeId: 'w1', title: 'zsh', exited: false, createdAt: 0 })

test('the empty state opens a terminal and streams it', async () => {
  const fake = fakeApi({ '/v1/terminals?worktreeId=w1': [], 'POST /v1/worktrees/w1/terminals': terminal('t1') })
  render(() => <TerminalView api={fake.api} worktreeId="w1" onError={(e) => { throw e }} />)
  fireEvent.click(await screen.findByText('new terminal'))
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t1/stream')
  expect(screen.getByText('zsh 1')).toBeTruthy()
})

test('closing the active terminal moves to its neighbour', async () => {
  const fake = fakeApi({ '/v1/terminals?worktreeId=w1': [terminal('t1'), terminal('t2')] })
  render(() => <TerminalView api={fake.api} worktreeId="w1" onError={(e) => { throw e }} />)
  expect((await screen.findByTestId('xterm')).textContent).toContain('/t1/')
  fireEvent.click(screen.getAllByTitle('Close terminal')[0]!)
  await waitFor(() => expect(screen.getByTestId('xterm').textContent).toContain('/t2/'))
  expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/terminals/t1' })
})
