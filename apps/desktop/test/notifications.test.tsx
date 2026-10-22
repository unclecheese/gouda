import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Settings, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider, useApp, type App } from '../src/state/app.tsx'
import { createNotifier, noticeKind, type Notice } from '../src/state/notifications.ts'
import type { WorkflowNotifyNotice } from '@gouda/plugin-workflows/contract.ts'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const HOLD = 20
const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree = (id: string, name: string): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/alpha.worktrees/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
})
const session = (id: string, state: Session['state'], more: Partial<Session> = {}): Session => ({
  id, worktreeId: 'w1', title: `Session ${id}`, harness: 'claude', acpSessionId: null, state, order: 0, createdAt: 0, closedAt: null, ...more,
})

async function mount(options: { sessions: Session[]; settings?: Partial<Settings>; focused?: boolean }) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree('w1', 'header'), worktree('w2', 'footer')], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': options.sessions,
    '/v1/settings': { claudePath: null, ...options.settings },
  })
  const shown: Notice[] = []
  const badges: Array<number | null> = []
  let activate: (tag: string) => void = () => {}
  let focused = options.focused ?? true
  let app!: App
  const Probe = () => {
    app = useApp()
    createNotifier(app, {
      show: (notice) => shown.push(notice),
      setBadge: (count) => badges.push(count),
      focused: () => focused,
      onActivated: (handler) => {
        activate = handler
        return () => {}
      },
    }, { holdMs: HOLD })
    return null
  }
  const { unmount } = render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Probe /></AppProvider>
    </StaticServiceProvider>
  ))
  await waitFor(() => expect(app.data.sessions.length === options.sessions.length && app.settings() != null && app.data.worktrees.length === 2).toBe(true))
  return { fake, shown, badges, app, unmount, activate: (tag: string) => activate(tag), blur: () => (focused = false) }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, HOLD * 3))

test('a change is news only for a person’s open session that has been seen before', () => {
  expect(noticeKind('running', session('s1', 'needs_input'))).toBe('needs-input')
  expect(noticeKind('idle', session('s1', 'error'))).toBe('error')
  expect(noticeKind('running', session('s1', 'idle'))).toBe('finished')
  expect(noticeKind('error', session('s1', 'idle'))).toBeNull()
  expect(noticeKind('needs_input', session('s1', 'running'))).toBeNull()
  expect(noticeKind('idle', session('s1', 'running'))).toBeNull()
  expect(noticeKind(undefined, session('s1', 'needs_input'))).toBeNull()
  expect(noticeKind('needs_input', session('s1', 'needs_input'))).toBeNull()
  expect(noticeKind('running', session('s1', 'idle', { closedAt: 1 }))).toBeNull()
  expect(noticeKind('running', session('s1', 'needs_input', { origin: { kind: 'workflow', runId: 'r', stepId: 's' } }))).toBeNull()
})

test("a session you aren't looking at says it needs you, finished or failed, with where it is, once the hold is up", async () => {
  const { fake, shown, app } = await mount({ sessions: [session('s1', 'running'), session('s2', 'running', { worktreeId: 'w2' }), session('s3', 'idle', { worktreeId: 'w2' })] })
  app.setUi('worktreeByProject', 'p1', 'w1')
  app.setUi('sessionByWorktree', 'w1', 's1')
  fake.emit('agents:session', session('s2', 'needs_input', { worktreeId: 'w2' }))
  expect(shown).toEqual([])
  await waitFor(() => expect(shown).toEqual([{ title: 'Session s2 needs you', body: 'alpha / footer', tag: 's2' }]))
  fake.emit('agents:session', session('s2', 'idle', { worktreeId: 'w2' }))
  fake.emit('agents:session', session('s3', 'error', { worktreeId: 'w2' }))
  await settle()
  expect(shown.map((n) => n.title)).toEqual(['Session s2 needs you', 'Session s3 failed'])
  fake.emit('agents:session', session('s2', 'running', { worktreeId: 'w2' }))
  fake.emit('agents:session', session('s2', 'idle', { worktreeId: 'w2' }))
  await waitFor(() => expect(shown.at(-1)?.title).toBe('Session s2 finished'))
})

test('the session on screen in a focused window stays quiet, until you look away from it', async () => {
  const { fake, shown, app, blur } = await mount({ sessions: [session('s1', 'running')] })
  app.setUi('worktreeByProject', 'p1', 'w1')
  app.setUi({ tool: 'agent', section: null })
  fake.emit('agents:session', session('s1', 'needs_input'))
  await settle()
  expect(shown).toEqual([])

  app.setUi('tool', 'changes')
  fake.emit('agents:session', session('s1', 'running'))
  fake.emit('agents:session', session('s1', 'idle'))
  await waitFor(() => expect(shown.map((n) => n.title)).toEqual(['Session s1 finished']))

  app.setUi('tool', 'agent')
  blur()
  fake.emit('agents:session', session('s1', 'error'))
  await waitFor(() => expect(shown.map((n) => n.title)).toEqual(['Session s1 finished', 'Session s1 failed']))
})

test('a change that passes within the hold, or a session closing, raises nothing', async () => {
  const { fake, shown } = await mount({ sessions: [session('s1', 'running', { worktreeId: 'w2' })] })
  fake.emit('agents:session', session('s1', 'needs_input', { worktreeId: 'w2' }))
  fake.emit('agents:session', session('s1', 'running', { worktreeId: 'w2' }))
  fake.emit('agents:session', session('s1', 'idle', { worktreeId: 'w2', closedAt: 1 }))
  fake.emit('agents:session', session('s9', 'needs_input', { worktreeId: 'w2' }))
  await settle()
  expect(shown).toEqual([])
})

test('each kind of banner follows its own setting', async () => {
  const { fake, shown } = await mount({
    sessions: [session('s1', 'running', { worktreeId: 'w2' }), session('s2', 'running', { worktreeId: 'w2' })],
    settings: { notifyNeedsInput: false, notifyFinished: false, notifyError: true },
  })
  fake.emit('agents:session', session('s1', 'needs_input', { worktreeId: 'w2' }))
  fake.emit('agents:session', session('s2', 'idle', { worktreeId: 'w2' }))
  await settle()
  expect(shown).toEqual([])
  fake.emit('agents:session', session('s2', 'error', { worktreeId: 'w2' }))
  await waitFor(() => expect(shown.map((n) => n.title)).toEqual(['Session s2 failed']))
})

test('clicking a banner takes you to its session', async () => {
  const { app, activate } = await mount({ sessions: [session('s1', 'idle'), session('s2', 'idle', { worktreeId: 'w2' }), session('s3', 'idle', { worktreeId: 'w2', order: 1 })] })
  app.setUi({ tool: 'changes', section: 'archive' })
  app.setUi('worktreeByProject', 'p1', 'w1')
  activate('s2')
  expect(app.worktree()?.id).toBe('w2')
  expect(app.session()?.id).toBe('s2')
  expect(app.ui).toMatchObject({ tool: 'agent', section: null, projectId: 'p1' })
  activate('gone')
  expect(app.session()?.id).toBe('s2')
})

const notice = (worktreeId: string, title: string, message = ''): WorkflowNotifyNotice => ({ worktreeId, runId: 'r1', stepId: 'tell', kind: 'notify', title, message })

test('a workflow’s Notify step raises a banner only while Gouda isn’t focused, saying where when it has no body', async () => {
  const { fake, shown, app, blur } = await mount({ sessions: [] })
  fake.emit('workflows:notice', notice('w2', 'Review ready', 'All checks passed'))
  await waitFor(() => expect(app.toasts().map((toast) => toast.message)).toContain('Review ready: All checks passed'))
  expect(shown).toEqual([])

  blur()
  fake.emit('workflows:notice', notice('w2', 'Review ready', 'All checks passed'))
  fake.emit('workflows:notice', notice('w1', 'Deployed'))
  fake.emit('workflows:notice', { worktreeId: 'w1', runId: 'r1', kind: 'run-done', message: 'Ping finished' })
  expect(shown).toEqual([
    { title: 'Review ready', body: 'All checks passed', tag: 'worktree:w2' },
    { title: 'Deployed', body: 'alpha / header', tag: 'worktree:w1' },
  ])
})

test('clicking a Notify banner takes you to its worktree', async () => {
  const { app, activate } = await mount({ sessions: [] })
  app.setUi({ tool: 'changes', section: 'archive' })
  app.setUi('worktreeByProject', 'p1', 'w1')
  activate('worktree:w2')
  expect(app.worktree()?.id).toBe('w2')
  expect(app.ui).toMatchObject({ tool: 'changes', section: null, projectId: 'p1' })
})

test('the Dock badge counts the worktrees waiting on you, as the setting allows, and clears when it stops', async () => {
  const { fake, badges, unmount } = await mount({ sessions: [session('s1', 'needs_input'), session('s2', 'running', { worktreeId: 'w2' })] })
  expect(badges.at(-1)).toBe(1)
  fake.emit('agents:session', session('s2', 'needs_input', { worktreeId: 'w2' }))
  expect(badges.at(-1)).toBe(2)
  fake.emit('settings:changed', { claudePath: null, dockBadge: false })
  expect(badges.at(-1)).toBeNull()
  fake.emit('settings:changed', { claudePath: null, dockBadge: true })
  expect(badges.at(-1)).toBe(2)
  unmount()
  expect(badges.at(-1)).toBeNull()
})
