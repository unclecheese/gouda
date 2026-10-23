import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project = (id: string, name: string): Project => ({
  id, name, slug: name.toLowerCase(), repoPath: `/code/${name}`, colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
})
const worktree = (id: string, projectId: string, name: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId, name, branch: name, path: `/code/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: Date.now(), ...extra,
})
const session = (id: string, worktreeId: string, state: Session['state']): Session => ({
  id, worktreeId, title: id, harness: 'claude', acpSessionId: null, state, order: 0, createdAt: Date.now(), closedAt: null,
})

function mount(sessions: Session[], routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    '/v1/projects': [project('p1', 'Alpha'), project('p2', 'Beta')],
    '/v1/worktrees': [
      worktree('main', 'p1', 'main', { isPrimary: true }),
      worktree('busy', 'p1', 'busy'),
      worktree('blocked', 'p1', 'blocked'),
      worktree('old', 'p1', 'old', { archivedAt: 1 }),
      worktree('b-main', 'p2', 'main', { isPrimary: true }),
      worktree('b-wait', 'p2', 'waiting'),
    ],
    '/v1/git/status': {},
    '/v1/github/prs': {},
    '/v1/sessions': sessions,
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const tile = (name: string) => within(screen.getByRole('navigation', { name: 'Projects' })).getByRole('button', { name })
const row = (name: string) => screen.getAllByRole('button').find((b) => b.classList.contains('wt-row') && b.querySelector('.wt-name')?.textContent === name)!

test('rows group by lifecycle, leave out archived ones, and show their session state', async () => {
  mount([session('s1', 'busy', 'running'), session('s2', 'blocked', 'needs_input'), session('s3', 'blocked', 'running')])
  await waitFor(() => expect(row('busy')).toBeTruthy())
  expect([...document.querySelectorAll('.group-title')].map((g) => g.firstChild!.textContent)).toEqual(['In progress'])
  expect(row('busy').querySelector('.g-tag')!.textContent).toBe('Running')
  expect(row('blocked').querySelector('.g-tag')!.textContent).toBe('Needs input')
  expect(row('blocked').hasAttribute('data-attention')).toBe(true)
  expect(row('old')).toBeUndefined()
})

test('the project tile and bell flag needs-input anywhere, and update live', async () => {
  const fake = mount([])
  await waitFor(() => expect(tile('Beta')).toBeTruthy())
  expect(tile('Beta').querySelector('.badge')).toBeNull()
  fake.emit('agents:session', session('s9', 'b-wait', 'needs_input'))
  await waitFor(() => expect(tile('Beta').querySelector('.badge')).not.toBeNull())
  expect(document.querySelector('.bell-badge')!.textContent).toBe('1')
})

test('another project’s tile circles while one of its agents works, and stops when it’s the open project or done', async () => {
  const fake = mount([session('s1', 'busy', 'running'), session('s2', 'busy', 'idle')], { '/v1/sessions/s8/events': [], '/v1/sessions/s8/commands': [], '/v1/sessions/s8/queue': [] })
  await waitFor(() => expect(tile('Beta')).toBeTruthy())
  expect(tile('Alpha').querySelector('.g-orbit')).toBeNull()
  expect(tile('Beta').querySelector('.g-orbit')).toBeNull()

  fake.emit('agents:session', session('s9', 'b-wait', 'running'))
  fake.emit('agents:session', session('s8', 'b-main', 'needs_input'))
  await waitFor(() => expect(tile('Beta').querySelector('.g-orbit')).not.toBeNull())

  fireEvent.click(tile('Beta'))
  await waitFor(() => expect(tile('Beta').querySelector('.g-orbit')).toBeNull())
  expect(tile('Alpha').querySelector('.g-orbit')).not.toBeNull()

  fake.emit('agents:session', session('s1', 'busy', 'idle'))
  await waitFor(() => expect(tile('Alpha').querySelector('.g-orbit')).toBeNull())
})

test('another project’s tile has a dot while one of its sessions has a turn you haven’t seen, and needs input outranks it', async () => {
  const fake = mount([])
  await waitFor(() => expect(tile('Beta')).toBeTruthy())
  fake.emit('agents:session', { ...session('s9', 'b-wait', 'idle'), unread: true })
  fake.emit('agents:session', { ...session('s1', 'busy', 'idle'), unread: true })
  await waitFor(() => expect(tile('Beta').querySelector('.badge[data-unread]')).not.toBeNull())
  expect(tile('Alpha').querySelector('.badge')).toBeNull()

  fake.emit('agents:session', session('s8', 'b-main', 'needs_input'))
  await waitFor(() => expect(tile('Beta').querySelector('.badge[data-unread]')).toBeNull())
  expect(tile('Beta').querySelector('.badge')).not.toBeNull()
})

test('each project tile’s tip names it with the ⌘ number that goes to it, for the first nine', async () => {
  mount([], { '/v1/projects': Array.from({ length: 10 }, (_, i) => project(`p${i + 1}`, `Project ${i + 1}`)) })
  await waitFor(() => expect(tile('Project 10')).toBeTruthy())
  const tip = (name: string) => tile(name).querySelector('.project-tip')!
  expect(tip('Project 1').querySelector('.project-tip-name')!.textContent).toBe('Project 1')
  expect([...tip('Project 1').querySelectorAll('kbd')].map((key) => key.textContent)).toEqual(['⌘', '1'])
  expect([...tip('Project 9').querySelectorAll('kbd')].map((key) => key.textContent)).toEqual(['⌘', '9'])
  expect(tip('Project 10').querySelector('kbd')).toBeNull()
  expect(tile('Project 2').getAttribute('aria-keyshortcuts')).toBe('Meta+2')
  expect(tile('Project 10').hasAttribute('aria-keyshortcuts')).toBe(false)
})

test('collapsing the rail moves the project into the sections rail with a hover menu', async () => {
  mount([])
  await waitFor(() => expect(screen.getByLabelText('Projects')).toBeTruthy())
  fireEvent.click(screen.getByLabelText('Hide projects rail'))
  expect(screen.queryByLabelText('Projects')).toBeNull()
  const pinned = document.querySelector('.collapsed-project')!
  fireEvent.mouseEnter(pinned)
  const items = [...document.querySelectorAll('.project-menu .g-menu-item')].map((i) => i.textContent)
  expect(items).toEqual(['Alpha✓', 'Beta', 'Add project'])
  fireEvent.click([...document.querySelectorAll('.project-menu .g-menu-item')][1]!)
  await waitFor(() => expect(document.querySelector('.sidebar-title .name')!.textContent).toBe('Beta'))
})

test('placeholder tools show a coming-soon state', async () => {
  mount([])
  await waitFor(() => expect(row('main')).toBeTruthy())
  fireEvent.click(screen.getByTitle('API (coming soon)'))
  expect(screen.getByText('Coming soon.')).toBeTruthy()
})

test('the tools rail sits under the worktree’s header, beside the tool, and leaves with it for a section', async () => {
  mount([])
  const rail = await screen.findByRole('navigation', { name: 'Tools' })
  const header = document.querySelector('.main-header')!
  expect(header.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(header.contains(rail)).toBe(false)
  expect(rail.parentElement!.classList.contains('main-work')).toBe(true)
  expect(rail.previousElementSibling!.classList.contains('main-tool')).toBe(true)

  localStorage.setItem('gouda.ui', JSON.stringify({ section: 'archive' }))
  cleanup()
  mount([])
  await waitFor(() => expect(row('main')).toBeTruthy())
  expect(screen.queryByRole('navigation', { name: 'Tools' })).toBeNull()
})

test('each worktree keeps the tool it last showed, and one that hasn’t shown one opens on the tool last picked', async () => {
  mount([])
  await waitFor(() => expect(row('main')).toBeTruthy())
  const pressed = () => within(screen.getByRole('navigation', { name: 'Tools' })).getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.title)

  fireEvent.click(screen.getByTitle('Changes'))
  fireEvent.click(row('busy'))
  expect(pressed()).toEqual(['Changes'])
  fireEvent.click(screen.getByTitle('Context'))

  fireEvent.click(row('main'))
  expect(pressed()).toEqual(['Changes'])
  fireEvent.click(row('busy'))
  expect(pressed()).toEqual(['Context'])
  fireEvent.click(row('blocked'))
  expect(pressed()).toEqual(['Context'])

  cleanup()
  mount([])
  await waitFor(() => expect(row('main')).toBeTruthy())
  fireEvent.click(row('main'))
  expect(pressed()).toEqual(['Changes'])
})
