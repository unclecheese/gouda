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
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const box = (name: string, extra: Partial<DockerContainerSummary> = {}): DockerContainerSummary => ({
  id: `${name}-id`, name, image: `${name}:latest`, state: 'running', status: 'Up 6 hours (healthy)', createdAt: null, ports: [],
  composeProject: null, composeService: null, composeWorkingDir: null, labels: {}, ...extra,
})

const INFO = { available: true, version: '29.1.0', context: 'orbstack' }

function mount(routes: Record<string, unknown>) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const openDocker = async () => {
  const button = (await screen.findAllByTitle('Docker')).find((el) => el.classList.contains('section-item'))!
  if (!button.hasAttribute('data-active')) fireEvent.click(button)
}
const rowNames = () => [...document.querySelectorAll('.docker-row .docker-row-name')].map((el) => el.textContent)

test('the section groups containers by compose project, active groups first, stopped ones last', async () => {
  mount({
    '/v1/docker/info': INFO,
    '/v1/docker/containers': [
      box('shop-web-1', { composeProject: 'shop', composeService: 'web' }),
      box('shop-db-1', { composeProject: 'shop', composeService: 'db', state: 'exited', status: 'Exited (0) 3 days ago' }),
      box('loose'),
      box('old-db-1', { composeProject: 'old', composeService: 'db', state: 'exited', status: 'Exited (137) 31 minutes ago' }),
    ],
  })
  await openDocker()
  await waitFor(() => expect(rowNames()).toEqual(['loose', 'shop', 'db', 'web', 'old', 'db']))
  expect(document.querySelector('.docker-count')!.textContent).toBe('2 running')
  expect(screen.getByText('1/2 running')).toBeTruthy()
  expect(screen.getByText('Stopped')).toBeTruthy()
  expect(screen.getByText('Up 6h', { selector: '.docker-row[data-depth="1"] *' })).toBeTruthy()
  expect(screen.getByText('Exited 31m ago')).toBeTruthy()
  const tones = [...document.querySelectorAll('.docker-row[data-depth="1"] .g-status-dot')].map((d) => d.getAttribute('data-tone'))
  expect(tones).toEqual(['danger', 'ok', 'danger'])
  expect([...document.querySelectorAll('.g-tab')].map((t) => t.textContent)).toEqual(['Containers', 'Images', 'Volumes', 'Networks'])
})

test('the filter matches name, image and compose project', async () => {
  mount({
    '/v1/docker/info': INFO,
    '/v1/docker/containers': [box('shop-web-1', { composeProject: 'shop', composeService: 'web' }), box('redis', { image: 'redis:7' })],
  })
  await openDocker()
  const filter = await screen.findByPlaceholderText('Filter name / image / project')
  fireEvent.input(filter, { target: { value: 'redis:7' } })
  await waitFor(() => expect(rowNames()).toEqual(['redis']))
  fireEvent.input(filter, { target: { value: 'SHOP' } })
  await waitFor(() => expect(rowNames()).toEqual(['shop', 'web']))
})

test('says why Docker is unavailable, and tries again', async () => {
  const fake = mount({ '/v1/docker/info': { available: false, reason: 'not_installed', detail: 'missing' } })
  await openDocker()
  expect(await screen.findByText("Docker isn't available")).toBeTruthy()
  expect(screen.getByText("Gouda can't find the docker command. Install Docker or OrbStack, then try again.")).toBeTruthy()
  fake.routes['/v1/docker/info'] = INFO
  fake.routes['/v1/docker/containers'] = [box('web')]
  fireEvent.click(screen.getByText('Try again'))
  await waitFor(() => expect(rowNames()).toEqual(['web']))
})

test('a daemon that is down says so', async () => {
  mount({ '/v1/docker/info': { available: false, reason: 'daemon_down', detail: 'down' } })
  await openDocker()
  expect(await screen.findByText("Docker isn't running. Start Docker or OrbStack, then try again.")).toBeTruthy()
})

test('the list reloads when containers change', async () => {
  const fake = mount({ '/v1/docker/info': INFO, '/v1/docker/containers': [box('web')] })
  await openDocker()
  await waitFor(() => expect(rowNames()).toEqual(['web']))
  fake.routes['/v1/docker/containers'] = [box('web'), box('worker')]
  fake.emit('docker:changed', { scopes: ['images'] })
  fake.emit('docker:changed', { scopes: ['containers'] })
  await waitFor(() => expect(rowNames()).toEqual(['web', 'worker']))
})
