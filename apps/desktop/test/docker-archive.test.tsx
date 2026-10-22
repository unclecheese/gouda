import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DockerContainerSummary } from '@gouda/plugin-docker/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const feature: Worktree = {
  id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/feature', isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const box = (name: string, state = 'running'): DockerContainerSummary => ({
  id: `${name}-id`, name, image: 'x', state, status: '', createdAt: null, ports: [], composeProject: 'f', composeService: name, composeWorkingDir: '/code/feature', labels: {},
})

function mount(containers: DockerContainerSummary[]) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [feature], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/worktrees/w1/containers': containers,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

async function archive() {
  const row = () => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.textContent?.includes('feature'))
  await waitFor(() => expect(row()).toBeTruthy())
  fireEvent.contextMenu(row()!)
  fireEvent.click(await screen.findByText('Archive', { selector: '.g-menu-item' }))
}

const archives = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.path === '/v1/worktrees/w1/archive')

test('archiving a worktree with running containers offers to stop them, ticked by default', async () => {
  const fake = mount(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => box(n)).concat(box('done', 'exited')))
  await archive()
  expect(await screen.findByText('6 running containers are associated with this worktree')).toBeTruthy()
  expect([...document.querySelectorAll('.archive-details li')].map((li) => li.textContent)).toEqual(['a', 'b', 'c', 'd', 'e', 'and 1 more'])
  const stop = screen.getByLabelText('Also stop its containers') as HTMLInputElement
  expect(stop.checked).toBe(true)
  fireEvent.click(screen.getByText('archive', { selector: 'button' }))
  await waitFor(() => expect(archives(fake)).toEqual([{ method: 'POST', path: '/v1/worktrees/w1/archive', body: { stopContainers: true } }]))
  await waitFor(() => expect(screen.queryByText('Also stop its containers')).toBeNull())
})

test('unticking archives without touching the containers', async () => {
  const fake = mount([box('web')])
  await archive()
  expect(await screen.findByText('1 running container is associated with this worktree')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Also stop its containers'))
  fireEvent.click(screen.getByText('archive', { selector: 'button' }))
  await waitFor(() => expect(archives(fake)).toEqual([{ method: 'POST', path: '/v1/worktrees/w1/archive', body: { stopContainers: false } }]))
})

test('cancelling archives nothing', async () => {
  const fake = mount([box('web')])
  await archive()
  fireEvent.click(await screen.findByText('cancel'))
  await waitFor(() => expect(screen.queryByText('Also stop its containers')).toBeNull())
  expect(archives(fake)).toEqual([])
})

test('a worktree with nothing running archives straight away', async () => {
  const fake = mount([box('done', 'exited')])
  await archive()
  await waitFor(() => expect(archives(fake)).toEqual([{ method: 'POST', path: '/v1/worktrees/w1/archive', body: {} }]))
  expect(screen.queryByText('Also stop its containers')).toBeNull()
})
