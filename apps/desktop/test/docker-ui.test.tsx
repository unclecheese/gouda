import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DockerContainerSummary } from '@gouda/plugin-docker/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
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
    '/v1/sessions': [],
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

const rowFor = (name: string) => [...document.querySelectorAll<HTMLElement>('.docker-row')].find((r) => r.querySelector('.docker-row-name')?.textContent === name)!
const SETTINGS = { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, needsInputSound: null, dockerConfirmDestructive: null, dockerShowStopped: null }

test('container rows start, stop and remove, arming before a remove', async () => {
  const fake = mount({
    '/v1/docker/info': INFO,
    '/v1/docker/containers': [box('web'), box('idle', { state: 'exited', status: 'Exited (0) 1 hour ago' })],
  })
  await openDocker()
  await waitFor(() => expect(rowFor('web')).toBeTruthy())
  fireEvent.click(within(rowFor('web')).getByTitle('Stop'))
  fireEvent.click(within(rowFor('idle')).getByTitle('Start'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/idle-id/action', body: { action: 'start' } }))
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/web-id/action', body: { action: 'stop' } })
  const remove = within(rowFor('web')).getByTitle('Remove container')
  fireEvent.click(remove)
  expect(remove.textContent).toBe('Remove container?')
  expect(fake.calls.some((c) => c.path.endsWith('/remove'))).toBe(false)
  fireEvent.click(remove)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/web-id/remove', body: { force: true } }))
  fireEvent.click(within(rowFor('idle')).getByTitle('Remove container'))
  fireEvent.click(within(rowFor('idle')).getByTitle('Remove container'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/idle-id/remove', body: { force: false } }))
})

test('with asking twice switched off, destructive actions act on the first press', async () => {
  const fake = mount({ '/v1/settings': { ...SETTINGS, dockerConfirmDestructive: false }, '/v1/docker/info': INFO, '/v1/docker/containers': [box('web')] })
  await openDocker()
  await waitFor(() => expect(rowFor('web')).toBeTruthy())
  fireEvent.click(within(rowFor('web')).getByTitle('Remove container'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/web-id/remove', body: { force: true } }))
})

test('project rows stop, start and remove the whole project', async () => {
  const fake = mount({
    '/v1/docker/info': INFO,
    '/v1/docker/containers': [
      box('shop-web-1', { composeProject: 'shop', composeService: 'web' }),
      box('old-db-1', { composeProject: 'old', composeService: 'db', state: 'exited', status: 'Exited (0) 1 day ago' }),
    ],
  })
  await openDocker()
  await waitFor(() => expect(rowFor('shop')).toBeTruthy())
  fireEvent.click(within(rowFor('shop')).getByTitle('Stop project'))
  fireEvent.click(within(rowFor('old')).getByTitle('Start project'))
  const remove = within(rowFor('shop')).getByTitle('Remove this project. Its containers and networks go. Volumes stay.')
  fireEvent.click(remove)
  expect(remove.textContent).toBe('Remove project?')
  fireEvent.click(remove)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/compose/action', body: { project: 'shop', action: 'down' } }))
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/compose/action', body: { project: 'shop', action: 'stop' } })
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/compose/action', body: { project: 'old', action: 'start' } })
})

test('projects whose worktree is gone are left over, and can all be removed', async () => {
  const fake = mount({
    '/v1/docker/info': INFO,
    '/v1/docker/containers': [
      box('a-web-1', { composeProject: 'a', composeService: 'web', workingDirMissing: true }),
      box('b-web-1', { composeProject: 'b', composeService: 'web', workingDirMissing: true, state: 'exited' }),
      box('c-web-1', { composeProject: 'c', composeService: 'web', workingDirMissing: false }),
    ],
  })
  await openDocker()
  await waitFor(() => expect(rowFor('a')).toBeTruthy())
  expect(within(rowFor('a')).getByText('Left over').title).toBe('Its worktree was deleted')
  expect(within(rowFor('c')).queryByText('Left over')).toBeNull()
  expect(screen.getByText('2 projects left over from deleted worktrees')).toBeTruthy()
  fireEvent.click(screen.getByText('Remove them'))
  fireEvent.click(screen.getByText('Remove stale projects?'))
  await waitFor(() => expect(fake.calls.filter((c) => c.path === '/v1/docker/compose/action').map((c) => c.body)).toEqual([
    { project: 'a', action: 'down' },
    { project: 'b', action: 'down' },
  ]))
})

test('stopped containers can be left out', async () => {
  mount({
    '/v1/settings': { ...SETTINGS, dockerShowStopped: false },
    '/v1/docker/info': INFO,
    '/v1/docker/containers': [box('web'), box('idle', { state: 'exited' })],
  })
  await openDocker()
  await waitFor(() => expect(rowNames()).toEqual(['web']))
  expect(screen.queryByText('Stopped')).toBeNull()
})

test('Settings has the Docker switches and the engine status', async () => {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/github/account': { connected: false }, '/v1/docker/info': INFO,
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Settings pages' })).getByRole('button', { name: 'Docker' }))
  expect(await screen.findByText('Docker engine: Running, version 29.1.0 (orbstack)')).toBeTruthy()
  const ask = screen.getByLabelText('Ask twice before destructive actions') as HTMLInputElement
  expect(ask.checked).toBe(true)
  fireEvent.click(ask)
  fireEvent.click(screen.getByLabelText('Show stopped containers in the Docker list'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { dockerShowStopped: false } }))
  expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { dockerConfirmDestructive: false } })
})

test('selecting a container shows its detail beside the list', async () => {
  mount({
    '/v1/docker/info': INFO,
    '/v1/docker/containers': [box('web')],
    '/v1/docker/containers/web-id/inspect': { ...box('web'), command: 'serve', startedAt: null, finishedAt: null, exitCode: null, restartCount: 0, health: null, env: [], mounts: [], networks: [], imageId: '' },
  })
  await openDocker()
  expect(await screen.findByText('Choose a container')).toBeTruthy()
  await waitFor(() => expect(rowFor('web')).toBeTruthy())
  fireEvent.click(rowFor('web'))
  expect(await screen.findByText('web:latest · Up 6 hours (healthy)')).toBeTruthy()
  expect(rowFor('web').hasAttribute('data-selected')).toBe(true)
})

const OBJECTS = {
  '/v1/docker/info': INFO,
  '/v1/docker/containers': [],
  '/v1/docker/images/unused': { count: 1 },
  '/v1/docker/volumes/unused': { count: 1 },
  '/v1/docker/networks/unused': { count: 1 },
  '/v1/docker/images': [
    { id: 'img1', repository: 'postgres', tag: '16', size: '432MB', createdAt: null, containers: 2 },
    { id: 'img2', repository: 'redis', tag: '7', size: '40MB', createdAt: null, containers: null },
  ],
  '/v1/docker/volumes': [
    { name: 'shop_pgdata', driver: 'local', mountpoint: '/var/lib/docker/volumes/shop_pgdata/_data', composeProject: 'shop', anonymous: false },
    { name: 'abcdef1234567890abcdef', driver: 'local', mountpoint: '/m', composeProject: null, anonymous: true },
  ],
  '/v1/docker/networks': [
    { id: 'n1', name: 'bridge', driver: 'bridge', scope: 'local', internal: false },
    { id: 'n2', name: 'shop_default', driver: 'bridge', scope: 'local', internal: true },
  ],
  'POST /v1/docker/prune': { reclaimed: '1.21GB' },
}

const openTab = async (label: string) => {
  await openDocker()
  fireEvent.click(await screen.findByText(label, { selector: '.g-tab' }))
}

test('Images list repo, tag, size and use; they load when the tab opens', async () => {
  const fake = mount(OBJECTS)
  await openDocker()
  await screen.findByText('No containers.')
  expect(fake.calls.some((c) => c.path === '/v1/docker/images')).toBe(false)
  fireEvent.click(screen.getByText('Images', { selector: '.g-tab' }))
  await waitFor(() => expect(rowFor('postgres:16')).toBeTruthy())
  expect(within(rowFor('postgres:16')).getByText('432MB · in use (2)')).toBeTruthy()
  expect(within(rowFor('redis:7')).getByText('40MB')).toBeTruthy()
  expect(screen.getByText('2 images')).toBeTruthy()
  expect(screen.queryByText('Choose a container')).toBeNull()
  const remove = within(rowFor('postgres:16')).getByTitle('Remove image')
  fireEvent.click(remove)
  fireEvent.click(remove)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/images/img1/remove', body: { force: false } }))
})

test('Remove unused prunes after confirming and says what it freed', async () => {
  const fake = mount(OBJECTS)
  await openTab('Volumes')
  const prune = await screen.findByTitle('Runs docker volume prune')
  fireEvent.click(prune)
  expect(prune.textContent).toBe('Remove unused volumes?')
  fireEvent.click(prune)
  expect(await screen.findByText('Freed 1.21GB')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/prune', body: { kind: 'volumes' } })
})

test('Remove unused is disabled while there is nothing to remove, and re-checks after changes', async () => {
  const fake = mount({ ...OBJECTS, '/v1/docker/volumes/unused': { count: 0 } })
  await openTab('Volumes')
  const prune = await screen.findByText('Remove unused')
  await waitFor(() => expect((prune as HTMLButtonElement).disabled).toBe(true))
  expect(prune.getAttribute('title')).toBe('Nothing unused to remove')
  fake.routes['/v1/docker/volumes/unused'] = { count: 2 }
  fake.emit('docker:changed', { scopes: ['volumes'] })
  await waitFor(() => expect((prune as HTMLButtonElement).disabled).toBe(false))
  expect(prune.getAttribute('title')).toBe('Runs docker volume prune')
})

test('Volumes show their project or driver, and anonymous ones by a short id', async () => {
  const fake = mount(OBJECTS)
  await openTab('Volumes')
  await waitFor(() => expect(rowFor('shop_pgdata')).toBeTruthy())
  expect(rowFor('shop_pgdata').title).toBe('/var/lib/docker/volumes/shop_pgdata/_data')
  expect(within(rowFor('shop_pgdata')).getByText('shop')).toBeTruthy()
  expect(within(rowFor('abcdef123456… (anonymous)')).getByText('local')).toBeTruthy()
  const remove = within(rowFor('shop_pgdata')).getByTitle('Remove volume (deletes its data)')
  fireEvent.click(remove)
  expect(remove.textContent).toBe('Remove volume?')
  fireEvent.click(remove)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/volumes/shop_pgdata/remove', body: { force: false } }))
})

test('Networks show their driver, and the built-in ones have no remove', async () => {
  const fake = mount(OBJECTS)
  await openTab('Networks')
  await waitFor(() => expect(rowFor('shop_default')).toBeTruthy())
  expect(within(rowFor('shop_default')).getByText('bridge · internal')).toBeTruthy()
  expect(within(rowFor('bridge')).queryByTitle('Remove network')).toBeNull()
  fireEvent.click(within(rowFor('shop_default')).getByTitle('Remove network'))
  fireEvent.click(within(rowFor('shop_default')).getByTitle('Remove network'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/docker/networks/n2/remove', body: {} }))
})

test('an object list reloads on its own scope', async () => {
  const fake = mount(OBJECTS)
  await openTab('Images')
  await waitFor(() => expect(rowFor('postgres:16')).toBeTruthy())
  fake.routes['/v1/docker/images'] = []
  fake.emit('docker:changed', { scopes: ['volumes'] })
  await new Promise((r) => setTimeout(r, 50))
  expect(rowFor('postgres:16')).toBeTruthy()
  fake.emit('docker:changed', { scopes: ['images'] })
  expect(await screen.findByText('No images.')).toBeTruthy()
})
