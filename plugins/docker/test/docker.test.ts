import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { DockerContainerSummary } from '../src/contract.ts'
import { bootWithDocker, container, fakeDocker } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

test('without the docker command, Docker reports not installed and lists refuse', async () => {
  svc = await bootWithDocker(null)
  expect((await svc.get('/v1/docker/info')).body).toMatchObject({ available: false, reason: 'not_installed' })
  const res = await svc.get('/v1/docker/containers')
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('docker_unavailable')
})

test('a daemon that is not running reports daemon down', async () => {
  const docker = await fakeDocker({ down: true })
  svc = await bootWithDocker(docker)
  expect((await svc.get('/v1/docker/info')).body).toMatchObject({ available: false, reason: 'daemon_down' })
  expect((await svc.get('/v1/docker/containers')).status).toBe(409)
})

test('info reports the engine version and context', async () => {
  svc = await bootWithDocker(await fakeDocker())
  expect((await svc.get('/v1/docker/info')).body).toEqual({ available: true, version: '29.1.0', context: 'fake' })
})

test('containers carry their compose project, service and working dir, and whether the dir is gone', async () => {
  const here = await mkdtemp(join(tmpdir(), 'gouda-stack-'))
  const docker = await fakeDocker({
    containers: [
      container({ name: 'web-1', project: 'shop', service: 'web', workingDir: here, ports: '127.0.0.1:3000->3000/tcp, :::3000->3000/tcp' }),
      container({ name: 'db-1', project: 'old', service: 'db', workingDir: join(here, 'gone'), state: 'exited', status: 'Exited (0) 3 days ago' }),
      container({ name: 'loose' }),
    ],
  })
  svc = await bootWithDocker(docker)
  const list = (await svc.get('/v1/docker/containers')).body as DockerContainerSummary[]
  expect(list.map((c) => [c.name, c.composeProject, c.composeService, c.workingDirMissing])).toEqual([
    ['web-1', 'shop', 'web', false],
    ['db-1', 'old', 'db', true],
    ['loose', null, null, undefined],
  ])
  expect(list[0]!.id).toHaveLength(12)
  expect(list[0]!.ports).toEqual([{ hostIp: '127.0.0.1', hostPort: 3000, containerPort: 3000, protocol: 'tcp' }])
  expect(docker.calls()).toContainEqual(['ps', '-a', '--format', '{{json .}}'])
})

test('info and lists are cached', async () => {
  const docker = await fakeDocker({ containers: [container()] })
  svc = await bootWithDocker(docker)
  await svc.get('/v1/docker/info')
  await svc.get('/v1/docker/info')
  await svc.get('/v1/docker/containers')
  await svc.get('/v1/docker/containers')
  expect(docker.calls().filter((c) => c[0] === 'version')).toHaveLength(1)
  expect(docker.calls().filter((c) => c[0] === 'ps')).toHaveLength(1)
})

test('docker events invalidate the list and announce one debounced change', async () => {
  const docker = await fakeDocker({ containers: [container()] })
  svc = await bootWithDocker(docker)
  const events = await svc.events()
  await svc.get('/v1/docker/containers')
  await waitFor(async () => docker.calls().some((c) => c[0] === 'events'))
  await new Promise((r) => setTimeout(r, 200))
  docker.emit('container', 'exec_create: pg_isready')
  docker.emit('container', 'start')
  docker.emit('container', 'die')
  docker.emit('network', 'connect')
  const changed = await events.next((m) => m.channel === 'docker:changed')
  expect((changed.payload as { scopes: string[] }).scopes.sort()).toEqual(['containers', 'networks'])
  await new Promise((r) => setTimeout(r, 500))
  expect(events.received.filter((m) => m.channel === 'docker:changed')).toEqual([])
  events.close()
  await svc.get('/v1/docker/containers')
  expect(docker.calls().filter((c) => c[0] === 'ps')).toHaveLength(2)
})

test('the events watcher restarts when it exits', async () => {
  const docker = await fakeDocker()
  svc = await bootWithDocker(docker)
  await svc.get('/v1/docker/info')
  await waitFor(async () => docker.calls().some((c) => c[0] === 'events'))
  docker.stopEvents()
  await waitFor(async () => docker.calls().filter((c) => c[0] === 'events').length === 2, 5_000)
})
