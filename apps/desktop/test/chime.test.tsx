import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider, useApp } from '../src/state/app.tsx'
import { playNeedsInputChime } from '../src/state/chime.ts'
import { fakeApi } from './fake-api.ts'

vi.mock('../src/state/chime.ts', () => ({ playNeedsInputChime: vi.fn() }))

beforeEach(() => vi.mocked(playNeedsInputChime).mockClear())
afterEach(cleanup)

const session = (state: Session['state'], id = 's1'): Session => ({
  id, worktreeId: 'w1', title: id, harness: 'claude', acpSessionId: null, state, order: 0, createdAt: 0, closedAt: null,
})

async function mount(options: { sessions: Session[]; sound?: boolean | null }) {
  const fake = fakeApi({
    '/v1/projects': [], '/v1/worktrees': [], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': options.sessions,
    '/v1/settings': { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, needsInputSound: options.sound ?? null },
  })
  let loaded = () => false
  const Probe = () => {
    const app = useApp()
    loaded = () => app.data.sessions.length === options.sessions.length && app.settings() != null
    return null
  }
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Probe /></AppProvider>
    </StaticServiceProvider>
  ))
  await waitFor(() => expect(loaded()).toBe(true))
  return fake
}

test('a session that starts waiting on you chimes once', async () => {
  const fake = await mount({ sessions: [session('running')] })
  fake.emit('agents:session', session('needs_input'))
  fake.emit('agents:session', session('needs_input'))
  expect(playNeedsInputChime).toHaveBeenCalledTimes(1)
})

test('sessions already waiting at launch, or seen for the first time, stay quiet', async () => {
  const fake = await mount({ sessions: [session('needs_input')] })
  fake.emit('agents:session', session('needs_input'))
  fake.emit('agents:session', session('needs_input', 's2'))
  expect(playNeedsInputChime).not.toHaveBeenCalled()
})

test('the chime follows the setting', async () => {
  const fake = await mount({ sessions: [session('running')], sound: false })
  fake.emit('agents:session', session('needs_input'))
  expect(playNeedsInputChime).not.toHaveBeenCalled()
  fake.emit('settings:changed', { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, needsInputSound: true })
  fake.emit('agents:session', session('running'))
  fake.emit('agents:session', session('needs_input'))
  expect(playNeedsInputChime).toHaveBeenCalledTimes(1)
})
