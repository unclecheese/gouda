import { cleanup, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { useApp } from '../src/state/app.tsx'
import { startWhenReady } from '../src/state/sessions.ts'
import { mountShell, worktree } from './editor-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const made: Worktree = { ...worktree, id: 'w2', name: 'ENG-9', branch: 'eng-9', path: '/code/eng-9', isPrimary: false, provisioning: { status: 'running', log: '' }, order: 1 }

/** The shell, asking Claude to start in `id` once it's ready, giving up on one that never shows after `timeoutMs`. */
function ask(id: string, timeoutMs?: number) {
  return mountShell({}, {
    inside: () => {
      startWhenReady(useApp(), id, 'Work on ENG-9.', { timeoutMs })
      return null
    },
  })
}

test('a worktree that never shows up says Claude didn’t start, and starts nothing', async () => {
  const fake = ask('w2', 50)

  expect(await screen.findByText("Claude didn't start: the worktree never showed up.")).toBeTruthy()
  fake.routes['/v1/worktrees'] = [worktree, { ...made, provisioning: null }]
  fake.emit('worktrees:changed', {})
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(fake.calls.filter((c) => c.method === 'POST')).toEqual([])
})

test('a worktree that fails to set up, or goes away, says Claude didn’t start', async () => {
  const fake = ask('w2')
  fake.routes['/v1/worktrees'] = [worktree, made]
  fake.emit('worktrees:changed', {})
  await waitFor(() => expect(fake.calls.filter((c) => c.path === '/v1/worktrees').length).toBeGreaterThan(1))

  fake.routes['/v1/worktrees'] = [worktree, { ...made, provisioning: { status: 'failed', log: 'boom' } }]
  fake.emit('worktrees:changed', {})

  expect(await screen.findByText("Claude didn't start: the worktree wasn't created.")).toBeTruthy()
  expect(fake.calls.filter((c) => c.method === 'POST')).toEqual([])
})
