import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DockerContainerDetail, DockerContainerSummary } from '@gouda/plugin-docker/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { forgetWorktree } from '@gouda/plugin-docker/client/view-state.ts'
import { fakeApi } from './fake-api.ts'
import { FakeSocket } from './fake-socket.ts'

vi.mock('@gouda/plugin-terminal/client/XtermPane.tsx', () => ({
  XtermPane: (props: { url: string }) => <div data-testid="xterm">{props.url}</div>,
  xtermOptions: () => ({}),
}))

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetWorktree('w1')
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
const detail = (c: DockerContainerSummary): DockerContainerDetail => ({
  ...c, command: 'serve', startedAt: null, finishedAt: null, exitCode: null, restartCount: 0, health: null, env: [], mounts: [], networks: [], imageId: '',
})

function mount(containers: DockerContainerSummary[], summaries = [{ worktreeId: 'w1', running: 1, total: containers.length }]) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('w1', 'feature'), worktree('w2', 'other')],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/docker/summaries': summaries,
    '/v1/worktrees/w1/containers': containers,
    ...Object.fromEntries(containers.map((c) => [`/v1/docker/containers/${c.id}/inspect`, detail(c)])),
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const tool = () => document.querySelector<HTMLButtonElement>('.tool[title="Docker"]')
const row = (name: string) => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === name)!
const chips = () => [...document.querySelectorAll('.docker-tool-chips .g-chip')].map((c) => [c.textContent, c.querySelector('.g-status-dot')!.getAttribute('data-tone'), c.hasAttribute('data-selected')])

test('the Docker tool shows only for a worktree with linked containers, after Changes', async () => {
  const fake = mount([box('shop-web-1')], [])
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  expect(tool()).toBeNull()
  fake.emit('docker:summaries', [{ worktreeId: 'w1', running: 0, total: 1 }])
  await waitFor(() => expect(tool()).not.toBeNull())
  const titles = [...document.querySelectorAll('.tool')].map((t) => t.getAttribute('title'))
  expect(titles.indexOf('Docker')).toBe(titles.findIndex((t) => t?.startsWith('Changes')) + 1)
  fireEvent.click(row('other'))
  await waitFor(() => expect(tool()).toBeNull())
})

test('an open Docker tool gives way to the agent while the worktree has no containers', async () => {
  const fake = mount([box('shop-web-1')], [{ worktreeId: 'w1', running: 1, total: 1 }])
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  await waitFor(() => expect(tool()).not.toBeNull())
  fireEvent.click(tool()!)
  await waitFor(() => expect(tool()!.getAttribute('aria-pressed')).toBe('true'))
  fake.emit('docker:summaries', [])
  await waitFor(() => expect(tool()).toBeNull())
  expect(document.querySelector('.tool[title="Agent"]')!.getAttribute('aria-pressed')).toBe('true')
  fake.emit('docker:summaries', [{ worktreeId: 'w1', running: 1, total: 1 }])
  await waitFor(() => expect(tool()?.getAttribute('aria-pressed')).toBe('true'))
})

test('chips switch between linked containers, and the first is selected', async () => {
  mount([box('shop-db-1', { state: 'exited' }), box('shop-web-1')])
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  fireEvent.click(await waitFor(() => tool()!))
  await waitFor(() => expect(chips()).toEqual([['db', 'danger', true], ['web', 'ok', false]]))
  expect(await screen.findByText('shop-db-1:latest · Up 1 hour')).toBeTruthy()
  fireEvent.click(screen.getByText('web', { selector: '.g-chip-text' }))
  expect(await screen.findByText('shop-web-1:latest · Up 1 hour')).toBeTruthy()
  expect(chips().map((c) => c[2])).toEqual([false, true])
})

test('the chosen container is remembered per worktree, and heals to the first when it goes', async () => {
  const fake = mount([box('shop-db-1'), box('shop-web-1')])
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  fireEvent.click(await waitFor(() => tool()!))
  fireEvent.click(await screen.findByText('web', { selector: '.g-chip-text' }))
  await waitFor(() => expect(chips().map((c) => c[2])).toEqual([false, true]))
  fireEvent.click(screen.getByTitle('Agent'))
  fireEvent.click(tool()!)
  await waitFor(() => expect(chips().map((c) => c[2])).toEqual([false, true]))
  fake.routes['/v1/worktrees/w1/containers'] = [box('shop-db-1')]
  fake.emit('docker:changed', { scopes: ['containers'] })
  await waitFor(() => expect(chips()).toEqual([['db', 'ok', true]]))
})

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

test('Terminal opens a Gouda terminal running docker exec, and switches to it', async () => {
  const fake = mount([box('shop-web-1')])
  fake.routes['POST /v1/worktrees/w1/terminals'] = { id: 't9', worktreeId: 'w1', title: 'docker: shop-web-1', exited: false, createdAt: 0 }
  fake.routes['/v1/terminals?worktreeId=w1'] = [
    { id: 't1', worktreeId: 'w1', title: 'zsh', exited: false, createdAt: 0 },
    { id: 't9', worktreeId: 'w1', title: 'docker: shop-web-1', exited: false, createdAt: 0 },
  ]
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  fireEvent.click(await waitFor(() => tool()!))
  fireEvent.click(await screen.findByTitle('Open shell'))
  await waitFor(() => expect(fake.calls).toContainEqual({
    method: 'POST',
    path: '/v1/worktrees/w1/terminals',
    body: { command: "docker exec -it shop-web-1 sh -c 'command -v bash >/dev/null && exec bash || exec sh'", title: 'docker: shop-web-1' },
  }))
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t9/stream')
})
