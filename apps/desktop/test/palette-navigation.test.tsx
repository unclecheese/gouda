import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import { mountShell, project, worktree } from './editor-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const beta: Project = { ...project, id: 'p2', name: 'Beta', slug: 'beta', repoPath: '/code/beta', order: 1 }
const betaMain: Worktree = { ...worktree, id: 'w2', projectId: 'p2', name: 'beta-main', branch: 'main', path: '/code/beta' }

async function palette() {
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  return screen.findByRole('dialog', { name: 'Command palette' })
}

const input = () => screen.getByRole('combobox', { name: 'Command' })
const rows = () => within(screen.getByRole('listbox', { name: 'Commands' })).queryAllByRole('option')
const titles = () => rows().map((row) => row.querySelector('.g-palette-title')!.textContent)
const type = (text: string) => fireEvent.input(input(), { target: { value: text } })
const key = (name: string) => fireEvent.keyDown(input(), { key: name })
const closed = () => expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
const title = () => document.querySelector('.main-title')!.textContent

test('Switch project… lists the projects, and picking one switches to it', async () => {
  mountShell({ '/v1/projects': [project, beta], '/v1/worktrees': [worktree, betaMain] }, { app: true })
  await palette()
  type('switch project')
  key('Enter')
  expect(titles()).toEqual(['Alpha', 'Beta'])
  expect(rows().map((row) => row.querySelector('.g-kbd')?.textContent)).toEqual(['⌘1', '⌘2'])
  type('bet')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(title()).toBe('beta-main'))
})

test("Switch worktree… lists the project's live worktrees with their branch, and picking one switches to it", async () => {
  const spike: Worktree = { ...worktree, id: 'w3', name: 'spike', branch: 'feature/spike', path: '/code/alpha-spike', isPrimary: false, order: 1 }
  const old: Worktree = { ...spike, id: 'w4', name: 'old', branch: 'old', archivedAt: 1 }
  mountShell({ '/v1/projects': [project, beta], '/v1/worktrees': [worktree, spike, old, betaMain] }, { app: true })
  await palette()
  type('switch worktree')
  key('Enter')
  expect(titles()).toEqual(['checkout', 'spike'])
  expect(rows()[1]!.querySelector('.g-palette-hint')!.textContent).toBe('feature/spike')
  key('ArrowDown')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(title()).toBe('spike'))
})

const choices = { defaultBranch: 'main', branches: ['main'], freeWorktrees: [], freeBranches: [], projectFolder: { available: false, branch: 'main' } }

test("New worktree… opens the new-worktree dialog for the project", async () => {
  mountShell({ '/v1/projects/p1/worktree-choices': choices }, { app: true })
  await palette()
  type('new worktree')
  expect(titles()[0]).toBe('New worktree…')
  key('Enter')
  await waitFor(closed)
  const dialog = await screen.findByRole('dialog', { name: 'New worktree' })
  fireEvent.click(within(dialog).getByTitle('Close'))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New worktree' })).toBeNull())
})

test('the sidebar opens the same new-worktree dialog', async () => {
  mountShell({ '/v1/projects/p1/worktree-choices': choices })
  fireEvent.click(await screen.findByTitle('New worktree'))
  expect(await screen.findByRole('dialog', { name: 'New worktree' })).toBeTruthy()
})

test("Resume session… opens the resume dialog for the worktree, and isn't offered for an archived one", async () => {
  mountShell({ '/v1/worktrees/w1/claude-sessions': [] }, { app: true })
  await palette()
  type('resume')
  expect(titles()[0]).toBe('Resume session…')
  key('Enter')
  await waitFor(closed)
  const dialog = await screen.findByRole('dialog', { name: 'Resume session' })
  expect(await within(dialog).findByText('No Claude Code sessions in this folder yet.')).toBeTruthy()
  cleanup()
  mountShell({ '/v1/worktrees': [{ ...worktree, archivedAt: 1 }] }, { app: true })
  await palette()
  expect(titles()).not.toContain('Resume session…')
})

const session: Session = { id: 's1', worktreeId: 'w1', title: 'one', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }

test('Close session closes the selected session, and is hidden when there is none', async () => {
  const fake = mountShell({ '/v1/sessions': [session], '/v1/sessions/s1/events': [] }, { app: true })
  await palette()
  type('close session')
  expect(titles()[0]).toBe('Close session')
  expect(rows()[0]!.querySelector('.g-kbd')!.textContent).toBe('⌘W')
  key('Enter')
  await waitFor(closed)
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/sessions/s1/close', body: undefined })
  cleanup()
  mountShell({}, { app: true })
  await palette()
  expect(titles()).not.toContain('Close session')
})

test('Close session that fails keeps the palette open with the reason', async () => {
  mountShell({ '/v1/sessions': [session], '/v1/sessions/s1/events': [], 'POST /v1/sessions/s1/close': new Error('The session is busy.') }, { app: true })
  await palette()
  type('close session')
  key('Enter')
  expect((await screen.findByRole('alert')).textContent).toBe('The session is busy.')
})

test('Archive worktree archives the selected worktree, and isn’t offered once it is archived, or ever for Main', async () => {
  const spike: Worktree = { ...worktree, id: 'w3', name: 'spike', branch: 'feature/spike', path: '/code/alpha-spike', isPrimary: false, order: 1 }
  localStorage.setItem('gouda.ui', JSON.stringify({ worktreeByProject: { p1: 'w3' } }))
  const fake = mountShell({ '/v1/worktrees': [worktree, spike], '/v1/worktrees/w3/containers': [] }, { app: true })
  await palette()
  type('archive worktree')
  expect(titles()[0]).toBe('Archive worktree')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w3/archive', body: {} }))
  cleanup()
  mountShell({ '/v1/worktrees': [worktree, { ...spike, archivedAt: 1 }] }, { app: true })
  await palette()
  expect(titles()).not.toContain('Archive worktree')
})

test('⌘1 to ⌘9 go to the project at that place in the rail, and a number past the last one, or one with Shift, does nothing', async () => {
  mountShell({ '/v1/projects': [project, beta], '/v1/worktrees': [worktree, betaMain] }, { app: true })
  await waitFor(() => expect(title()).toBe('checkout'))
  fireEvent.keyDown(window, { key: '2', metaKey: true })
  await waitFor(() => expect(title()).toBe('beta-main'))
  fireEvent.keyDown(window, { key: '3', metaKey: true })
  fireEvent.keyDown(window, { key: '1', metaKey: true, shiftKey: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(title()).toBe('beta-main')
  fireEvent.keyDown(window, { key: '1', metaKey: true })
  await waitFor(() => expect(title()).toBe('checkout'))
})

test('⌘W runs Close session in the agent tool, and a failure shows as a toast', async () => {
  const fake = mountShell({ '/v1/sessions': [session], '/v1/sessions/s1/events': [], 'POST /v1/sessions/s1/close': new Error('The session is busy.') }, { app: true })
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'w', metaKey: true })
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/sessions/s1/close', body: undefined }))
  expect(await screen.findByText('The session is busy.')).toBeTruthy()
})

test("a shortcut whose palette entry is hidden does nothing: ⌘⇧R with no pull request", async () => {
  mountShell({}, { app: true })
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'r', metaKey: true, shiftKey: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(document.querySelector('.tool[aria-pressed="true"]')!.getAttribute('title')).toBe('Agent')
})
