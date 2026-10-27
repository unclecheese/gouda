import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DockerContainerSummary } from '@gouda/plugin-docker/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import { FakeSocket } from './fake-socket.ts'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  FakeSocket.install()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree = (id: string, name: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const box = (name: string, extra: Partial<DockerContainerSummary> = {}): DockerContainerSummary => ({
  id: `${name}-id`, name, image: `${name}:latest`, state: 'running', status: 'Up 1 hour', createdAt: null, ports: [],
  composeProject: 'shop', composeService: name.replace(/^shop-|-1$/g, ''), composeWorkingDir: '/code/feature', labels: {}, ...extra,
})

function mount(containers: DockerContainerSummary[], summaries = [{ worktreeId: 'w1', running: 1, total: containers.length }]) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('w1', 'feature'), worktree('w2', 'other')],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/docker/summaries': summaries,
    '/v1/worktrees/w1/containers': containers,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const row = (name: string) => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === name)!

test('the footer counts containers and the sidebar marks running ones', async () => {
  const fake = mount([box('shop-db-1'), box('shop-web-1', { state: 'exited' })])
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  await waitFor(() => expect(document.querySelector('.docker-footer')?.textContent).toBe('1/2 containers'))
  expect(row('feature').querySelector('.wt-docker')!.getAttribute('title')).toBe('1 running container')
  expect(row('other').querySelector('.wt-docker')).toBeNull()
  fake.emit('docker:summaries', [{ worktreeId: 'w1', running: 0, total: 2 }])
  await waitFor(() => expect(row('feature').querySelector('.wt-docker')).toBeNull())
  expect(document.querySelector('.docker-footer')!.hasAttribute('data-idle')).toBe(true)
})
