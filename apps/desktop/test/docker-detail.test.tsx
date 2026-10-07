import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { DockerContainerDetail } from '@gouda/plugin-docker/contract.ts'
import { ContainerDetail } from '@gouda/plugin-docker/client/ContainerDetail.tsx'
import { fakeApi } from './fake-api.ts'
import { FakeSocket } from './fake-socket.ts'

vi.mock('@gouda/plugin-docker/client/ExecTerminal.tsx', () => ({
  ExecTerminal: (props: { container: string }) => <div data-testid="exec">{props.container}</div>,
}))

beforeEach(() => FakeSocket.install())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const detail = (name: string, extra: Partial<DockerContainerDetail> = {}): DockerContainerDetail => ({
  id: `${name}-id`, name, image: 'postgres:16', state: 'running', status: 'Up 6 hours (healthy)', createdAt: null,
  ports: [{ hostIp: '127.0.0.1', hostPort: 5535, containerPort: 5432, protocol: 'tcp' }, { hostIp: null, hostPort: null, containerPort: 9000, protocol: 'tcp' }],
  composeProject: 'shop', composeService: 'db', composeWorkingDir: '/code/shop', labels: {},
  command: 'docker-entrypoint.sh postgres', startedAt: '2026-07-23T22:10:09Z', finishedAt: null, exitCode: 0, restartCount: 2,
  health: 'healthy', env: ['POSTGRES_USER=postgres', 'POSTGRES_DB=shop'], mounts: [{ type: 'volume', source: 'pg', destination: '/var/lib/postgresql/data', rw: true }],
  networks: ['shop_default'], imageId: 'sha256:abc', ...extra,
})

function mount(target: string, routes: Record<string, unknown>, extra: { worktreeId?: string; onOpenShell?: (command: string, title: string) => void } = {}) {
  const fake = fakeApi(routes)
  const onNotify = vi.fn()
  const onRemoved = vi.fn()
  const view = render(() => <ContainerDetail api={fake.api} target={target} worktreeId={extra.worktreeId} onOpenShell={extra.onOpenShell} onNotify={onNotify} onRemoved={onRemoved} />)
  return { ...fake, onNotify, onRemoved, view }
}

const fact = (label: string) => [...document.querySelectorAll('.g-facts dt')].find((dt) => dt.textContent === label)?.nextElementSibling?.textContent

test('Info lists what the container is and how it runs', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const { onNotify } = mount('db1', { '/v1/docker/containers/db1/inspect': detail('db1') })
  expect(await screen.findByText('db1')).toBeTruthy()
  expect(screen.getByText('postgres:16 · Up 6 hours (healthy) · healthy')).toBeTruthy()
  expect(fact('ID')).toBe('db1-id')
  expect(fact('Command')).toBe('docker-entrypoint.sh postgres')
  expect(fact('State')).toBe('running')
  expect(fact('Restarts')).toBe('2')
  expect(fact('Compose')).toBe('shop / db')
  expect(fact('Working dir')).toBe('/code/shop')
  expect(fact('Mounts')).toBe('volume: /var/lib/postgresql/data')
  expect(fact('Networks')).toBe('shop_default')
  fireEvent.click(screen.getByText('5535 → 5432/tcp'))
  expect(writeText).toHaveBeenCalledWith('http://localhost:5535')
  expect(onNotify).toHaveBeenCalledWith('Copied http://localhost:5535')
  expect(screen.getByText('9000/tcp').closest('button')!.disabled).toBe(true)
  fireEvent.click(screen.getByText('Show 2 variables'))
  expect(screen.getByText('POSTGRES_DB=shop')).toBeTruthy()
})

test('an exited container shows its exit code and offers Start', async () => {
  const { calls } = mount('db2', { '/v1/docker/containers/db2/inspect': detail('db2', { state: 'exited', exitCode: 137, status: 'Exited (137) 1 hour ago', health: null }) })
  await screen.findByText('db2')
  expect(fact('State')).toBe('exited (exit 137)')
  expect(screen.queryByText('Stop')).toBeNull()
  fireEvent.click(screen.getByText('Start'))
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/db2/action', body: { action: 'start' } }))
})

test('a running container stops, restarts, and is force-removed after confirming', async () => {
  const { calls, onRemoved } = mount('db3', { '/v1/docker/containers/db3/inspect': detail('db3') })
  await screen.findByText('db3')
  fireEvent.click(screen.getByText('Stop'))
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/db3/action', body: { action: 'stop' } }))
  await waitFor(() => expect((screen.getByText('Restart') as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByText('Restart'))
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/db3/action', body: { action: 'restart' } }))
  await waitFor(() => expect((screen.getByText('Remove') as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByText('Remove'))
  fireEvent.click(screen.getByText('Remove container?'))
  await waitFor(() => expect(onRemoved).toHaveBeenCalled())
  expect(calls).toContainEqual({ method: 'POST', path: '/v1/docker/containers/db3/remove', body: { force: true } })
})

test('a container that is gone says so', async () => {
  mount('ghost', {})
  expect(await screen.findByText('Container not found.')).toBeTruthy()
})

test('Logs tail the container, find through them, and say when the stream ends', async () => {
  mount('db4', { '/v1/docker/containers/db4/inspect': detail('db4') })
  await screen.findByText('db4')
  fireEvent.click(screen.getByText('Logs'))
  await waitFor(() => expect(FakeSocket.last().sent).toEqual([{ channel: 'docker:logs:attach', id: 'db4' }]))
  expect(FakeSocket.last().url).toBe('ws://fake/v1/docker/socket')
  FakeSocket.last().receive({ channel: 'docker:log', id: 'db4', data: 'boot ok\nERROR one\n' })
  FakeSocket.last().receive({ channel: 'docker:log', id: 'db4', data: 'fine\nerror two\n' })
  await waitFor(() => expect(screen.getByRole('log').textContent).toContain('error two'))
  expect(screen.getByText('Live')).toBeTruthy()
  const find = screen.getByPlaceholderText('Find in logs')
  fireEvent.input(find, { target: { value: 'error' } })
  expect(screen.getByText('1/2')).toBeTruthy()
  const followBox = () => screen.getByLabelText('Follow') as HTMLInputElement
  expect(followBox().checked).toBe(true)
  fireEvent.keyDown(find, { key: 'Enter' })
  expect(screen.getByText('2/2')).toBeTruthy()
  expect(followBox().checked).toBe(false)
  fireEvent.keyDown(find, { key: 'Enter', shiftKey: true })
  expect(screen.getByText('1/2')).toBeTruthy()
  expect(document.querySelectorAll('.docker-log-line[data-match]')).toHaveLength(2)
  fireEvent.click(screen.getByText('Clear'))
  await waitFor(() => expect(screen.getByRole('log').textContent).not.toContain('boot ok'))
  FakeSocket.last().receive({ channel: 'docker:stream-end', id: 'db4', kind: 'logs' })
  expect(await screen.findByText('Log stream ended')).toBeTruthy()
})

test('a reconnect replays the log tail in place of what was shown', async () => {
  mount('relog', { '/v1/docker/containers/relog/inspect': detail('relog') })
  await screen.findByText('relog')
  fireEvent.click(screen.getByText('Logs'))
  await waitFor(() => expect(FakeSocket.last().sent).toEqual([{ channel: 'docker:logs:attach', id: 'relog' }]))
  const first = FakeSocket.last()
  first.receive({ channel: 'docker:log', id: 'relog', data: 'boot ok\n' })
  await waitFor(() => expect(screen.getByRole('log').textContent).toContain('boot ok'))
  first.close()
  await waitFor(() => expect(FakeSocket.last()).not.toBe(first), { timeout: 2_000 })
  await waitFor(() => expect(FakeSocket.last().sent).toEqual([{ channel: 'docker:logs:attach', id: 'relog' }]))
  FakeSocket.last().receive({ channel: 'docker:log', id: 'relog', data: 'boot ok\nready\n' })
  await waitFor(() => expect(screen.getByRole('log').textContent).toContain('ready'))
  expect(screen.getByRole('log').textContent!.match(/boot ok/g)).toHaveLength(1)
})

test('each container remembers its tab, Follow and find', async () => {
  const routes = { '/v1/docker/containers/db5/inspect': detail('db5'), '/v1/docker/containers/db6/inspect': detail('db6') }
  const first = mount('db5', routes, { worktreeId: 'w1' })
  await screen.findByText('db5')
  fireEvent.click(screen.getByText('Logs'))
  fireEvent.input(await screen.findByPlaceholderText('Find in logs'), { target: { value: 'needle' } })
  fireEvent.click(screen.getByLabelText('Follow'))
  first.view.unmount()

  const second = mount('db6', routes, { worktreeId: 'w1' })
  await screen.findByText('db6')
  expect(screen.getByText('ID')).toBeTruthy()
  second.view.unmount()

  mount('db5', routes, { worktreeId: 'w1' })
  await screen.findByText('db5')
  expect((screen.getByPlaceholderText('Find in logs') as HTMLInputElement).value).toBe('needle')
  expect((screen.getByLabelText('Follow') as HTMLInputElement).checked).toBe(false)
})

test('Stats show live CPU, memory, I/O and PIDs', async () => {
  mount('db7', { '/v1/docker/containers/db7/inspect': detail('db7') })
  await screen.findByText('db7')
  fireEvent.click(screen.getByText('Stats'))
  expect(screen.getByText('Reading stats…')).toBeTruthy()
  await waitFor(() => expect(FakeSocket.last().sent).toEqual([{ channel: 'docker:stats:attach', id: 'db7' }]))
  FakeSocket.last().receive({ channel: 'docker:stats', id: 'db7', sample: { cpuPercent: 42.25, memPercent: 12.5, memUsage: '24.5MiB / 7.751GiB', netIO: '1.2kB / 800B', blockIO: '0B / 0B', pids: 9 } })
  expect(await screen.findByText('42.3%')).toBeTruthy()
  expect(fact('Memory')).toBe('24.5MiB / 7.751GiB (12.5%)')
  expect(fact('Network I/O')).toBe('1.2kB / 800B')
  expect(fact('Block I/O')).toBe('0B / 0B')
  expect(fact('PIDs')).toBe('9')
  expect(screen.getByRole('meter', { name: 'CPU' }).getAttribute('aria-valuenow')).toBe('0.4225')
  FakeSocket.last().receive({ channel: 'docker:stream-end', id: 'db7', kind: 'stats' })
  fireEvent.click(screen.getByText('Info'))
  fireEvent.click(screen.getByText('Stats'))
  await waitFor(() => expect(FakeSocket.last().sent.at(-1)).toEqual({ channel: 'docker:stats:attach', id: 'db7' }))
})

test('Stats say when the container is not running, or the stream stopped', async () => {
  mount('db8', { '/v1/docker/containers/db8/inspect': detail('db8', { state: 'exited' }) })
  await screen.findByText('db8')
  fireEvent.click(screen.getByText('Stats'))
  expect(screen.getByText("The container isn't running.")).toBeTruthy()
  await waitFor(() => expect(FakeSocket.last().sent.length).toBe(1))
  FakeSocket.last().receive({ channel: 'docker:stream-end', id: 'db8', kind: 'stats' })
  expect(await screen.findByText('Stats stopped. The container may have stopped.')).toBeTruthy()
})

test('the Terminal tab is offered only while running', async () => {
  mount('db9', { '/v1/docker/containers/db9/inspect': detail('db9') })
  await screen.findByText('db9')
  fireEvent.click(screen.getByText('Terminal', { selector: '.g-tab' }))
  expect((await screen.findByTestId('exec')).textContent).toBe('db9-id')
  cleanup()
  mount('db10', { '/v1/docker/containers/db10/inspect': detail('db10', { state: 'exited' }) })
  await screen.findByText('db10')
  expect(screen.queryByText('Terminal', { selector: '.g-tab' })).toBeNull()
})

test('outside a worktree the shell command is copied; inside one it opens a terminal', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const first = mount('db11', { '/v1/docker/containers/db11/inspect': detail('db11') })
  await screen.findByText('db11')
  fireEvent.click(screen.getByTitle('Copy shell command'))
  expect(writeText).toHaveBeenCalledWith("docker exec -it db11 sh -c 'command -v bash >/dev/null && exec bash || exec sh'")
  expect(first.onNotify).toHaveBeenCalledWith('Copied the shell command')
  cleanup()
  const onOpenShell = vi.fn()
  mount('db12', { '/v1/docker/containers/db12/inspect': detail('db12') }, { worktreeId: 'w1', onOpenShell })
  await screen.findByText('db12')
  fireEvent.click(screen.getByTitle('Open shell'))
  expect(onOpenShell).toHaveBeenCalledWith("docker exec -it db12 sh -c 'command -v bash >/dev/null && exec bash || exec sh'", 'docker: db12')
})
