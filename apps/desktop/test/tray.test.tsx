import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowsSummary } from '@gouda/plugin-workflows/contract.ts'
import { AppProvider } from '../src/state/app.tsx'
import { nextLine, statusLine, throttle, TraySync } from '../src/state/tray.ts'
import { fakeApi } from './fake-api.ts'

const tauri = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (channel: string, handler: (event: { payload: unknown }) => void) => {
    tauri.listeners.set(channel, handler)
    return () => tauri.listeners.delete(channel)
  },
}))

beforeEach(() => {
  tauri.listeners.clear()
  tauri.invoke.mockReset().mockResolvedValue(undefined)
})
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree = (id: string, name: string): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
})
const session = (id: string, worktreeId: string, state: Session['state'], extra: Partial<Session> = {}): Session => ({
  id, worktreeId, title: id, harness: 'claude', acpSessionId: null, state, order: 0, createdAt: 0, closedAt: null, ...extra,
})
const idle: WorkflowsSummary = { runs: [], next: null, upcoming: [], paused: 'none' }

function mount(sessions: Session[], summary: WorkflowsSummary = idle) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('w1', 'api-fix'), worktree('w2', 'web')],
    '/v1/git/status': {},
    '/v1/github/prs': {},
    '/v1/sessions': sessions,
    '/v1/workflow-runs/worktrees': [],
    '/v1/workflows/summary': summary,
  })
  render(() => <AppProvider api={fake.api}><TraySync /></AppProvider>)
  return fake
}

const pushes = () => tauri.invoke.mock.calls.filter(([command]) => command === 'set_tray_status').map(([, args]) => args.status)
const lastPush = () => pushes().at(-1)

test('the status line says what Claude and the runs are doing', () => {
  expect(statusLine([], 0)).toBe('Nothing running')
  expect(statusLine(['api-fix'], 0)).toBe('Claude is working in api-fix')
  expect(statusLine(['api-fix', 'web', 'api-fix'], 0)).toBe('Claude is working in 2 worktrees')
  expect(statusLine([], 1)).toBe('1 run working')
  expect(statusLine(['api-fix'], 2)).toBe('Claude is working in api-fix · 2 runs working')
})

test('the next line names the workflow and its time, with the weekday when it isn’t today', () => {
  const now = new Date(2026, 9, 12, 8, 0).getTime()
  expect(nextLine(null, now)).toBeNull()
  expect(nextLine({ workflow: 'Nightly', at: new Date(2026, 9, 12, 21, 30).getTime() }, now)).toBe('Next: Nightly at 21:30')
  expect(nextLine({ workflow: 'Nightly', at: new Date(2026, 9, 13, 9, 0).getTime() }, now)).toBe('Next: Nightly on Tue at 09:00')
})

test('the renderer pushes the menu-bar status, leaving out Claude turns a workflow run started', async () => {
  mount(
    [session('s1', 'w1', 'running'), session('s2', 'w2', 'idle'), session('s3', 'w2', 'running', { origin: { kind: 'workflow', runId: 'r1', stepId: 'a' } })],
    { runs: [{ id: 'r1', name: 'Nightly', worktreeId: 'w2' }], next: { workflow: 'Nightly', at: Date.now() + 60_000 }, upcoming: [], paused: 'some' },
  )

  await waitFor(() => expect(lastPush()).toMatchObject({ status: 'Claude is working in api-fix · 1 run working', paused: 'some' }))
  expect(lastPush().next).toMatch(/^Next: Nightly at \d\d:\d\d$/)
})

test('changes push again at most about once a second, ending on the latest', async () => {
  const fake = mount([session('s1', 'w1', 'idle')])
  await waitFor(() => expect(lastPush()).toEqual({ status: 'Nothing running', next: null, paused: 'none' }))
  const before = pushes().length

  for (const state of ['running', 'idle', 'running'] as const) fake.emit('agents:session', session('s1', 'w1', state))
  fake.routes['/v1/workflows/summary'] = { ...idle, runs: [{ id: 'r1', name: 'Nightly', worktreeId: 'w2' }] }
  fake.emit('workflows:run-changed', { worktreeId: 'w2', runId: 'r1', rootRunId: 'r1', status: 'running' })

  await waitFor(() => expect(lastPush()).toMatchObject({ status: 'Claude is working in api-fix · 1 run working' }), { timeout: 3_000 })
  expect(pushes().length - before).toBeLessThanOrEqual(2)
})

test('a throttle cancelled with a call waiting still runs later calls', () => {
  vi.useFakeTimers()
  try {
    const fn = vi.fn()
    const throttled = throttle(fn, 1000)
    throttled()
    throttled.cancel()
    vi.advanceTimersByTime(2000)
    expect(fn).not.toHaveBeenCalled()
    throttled()
    vi.advanceTimersByTime(2000)
    expect(fn).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

test('Pause schedules in the menu pauses every project, and the menu follows', async () => {
  const fake = mount([])
  fake.routes['POST /v1/workflow-triggers/pause'] = (body: { paused: boolean }) => (fake.routes['/v1/workflows/summary'] = { ...idle, paused: body.paused ? 'all' : 'none' })
  await waitFor(() => expect(tauri.listeners.has('tray-pause')).toBe(true))

  tauri.listeners.get('tray-pause')!({ payload: true })

  await waitFor(() => expect(lastPush()).toMatchObject({ paused: 'all' }), { timeout: 3_000 })
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/workflow-triggers/pause', body: { paused: true } })
})
