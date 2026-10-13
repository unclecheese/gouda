import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { NewWorktreeDialog } from '../src/views/NewWorktreeDialog.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const folder: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

type FreeBranch = { branch: string; remote: string | null; updatedAt: number }

function mount(options: { folderAvailable: boolean; worktrees?: Worktree[]; freeWorktrees?: Array<{ path: string; branch: string }>; freeBranches?: FreeBranch[] }) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': options.worktrees ?? [],
    '/v1/git/status': {},
    '/v1/github/prs': {},
    '/v1/sessions': [],
    '/v1/projects/p1/worktree-choices': {
      defaultBranch: 'main',
      branches: ['main'],
      freeWorktrees: options.freeWorktrees ?? [{ path: '/code/alpha-spike', branch: 'spike' }],
      freeBranches: options.freeBranches ?? [
        { branch: 'feature/search', remote: null, updatedAt: Date.now() - 3_600_000 },
        { branch: 'colleague/fix', remote: 'origin', updatedAt: Date.now() - 2 * 86_400_000 },
      ],
      projectFolder: { available: options.folderAvailable, branch: 'main' },
    },
    'POST /v1/projects/p1/worktrees': { ...folder, id: 'new' },
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><NewWorktreeDialog project={project} onClose={() => {}} /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const create = () => screen.getByText('create').closest('button')!

const search = () => screen.getByPlaceholderText('Search worktrees and branches')
const rows = () => [...document.querySelectorAll('.pick-row .pick-name')].map((e) => e.textContent)

test('existing lists free worktrees, then branches with no worktree, its search focused', async () => {
  mount({ folderAvailable: true })
  fireEvent.click(screen.getByText('existing'))
  await waitFor(() => expect(rows()).toEqual(['spike', 'feature/search', 'colleague/fix']))
  await waitFor(() => expect(document.activeElement).toBe(search()))
  expect(document.querySelectorAll('.pick-row .pick-meta')[2]!.textContent).toBe('origin · 2d')
  fireEvent.input(search(), { target: { value: 'fix col' } })
  expect(rows()).toEqual(['colleague/fix'])
  fireEvent.input(search(), { target: { value: 'nothing-like-this' } })
  expect(await screen.findByText(/No worktree or branch matches/)).toBeTruthy()
})

test('an existing worktree is adopted by path', async () => {
  const fake = mount({ folderAvailable: true })
  fireEvent.click(screen.getByText('existing'))
  fireEvent.input(await screen.findByPlaceholderText('Search worktrees and branches'), { target: { value: 'spi' } })
  fireEvent.click(screen.getByText('spike'))
  expect(screen.getByText('/code/alpha-spike')).toBeTruthy()
  await waitFor(() => expect(create().disabled).toBe(false))
  fireEvent.click(create())
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/worktrees', body: { kind: 'existing', path: '/code/alpha-spike', name: '' } }))
})

test('a branch with no worktree gets one, picked from the keyboard', async () => {
  const fake = mount({ folderAvailable: true })
  fireEvent.click(screen.getByText('existing'))
  const input = await screen.findByPlaceholderText('Search worktrees and branches')
  fireEvent.input(input, { target: { value: 'col' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(create().disabled).toBe(false)
  fireEvent.click(create())
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/worktrees', body: { kind: 'branch', branch: 'colleague/fix', name: '' } }))
})

test('arrow keys move through the matches', async () => {
  mount({ folderAvailable: true })
  fireEvent.click(screen.getByText('existing'))
  const input = await screen.findByPlaceholderText('Search worktrees and branches')
  await waitFor(() => expect(rows()).toHaveLength(3))
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'ArrowUp' })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(document.querySelector('.pick-picked .pick-name')!.textContent).toBe('feature/search')
})

test('the project folder can be used when free', async () => {
  const fake = mount({ folderAvailable: true })
  fireEvent.click(screen.getByText('project folder'))
  expect(await screen.findByText(/No new branch or folder/)).toBeTruthy()
  fireEvent.click(create())
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/worktrees', body: { kind: 'folder', name: '' } }))
})

test('the project folder option says who is using it', async () => {
  mount({ folderAvailable: false, worktrees: [folder] })
  fireEvent.click(screen.getByText('project folder'))
  expect(await screen.findByText(/main is using the project folder/)).toBeTruthy()
  expect(create().disabled).toBe(true)
})

test('a failed load is reported and the tabs keep working', async () => {
  const fake = fakeApi({ '/v1/projects': [project], '/v1/worktrees': [], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [] })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><NewWorktreeDialog project={project} onClose={() => {}} /></AppProvider>
    </StaticServiceProvider>
  ))
  expect(await screen.findByText(/Couldn't load branches and worktrees/)).toBeTruthy()
  fireEvent.click(screen.getByText('existing'))
  expect(screen.getByText(/Couldn't load branches and worktrees/)).toBeTruthy()
  expect(screen.queryByText(/Every branch already has a worktree/)).toBeNull()
})
