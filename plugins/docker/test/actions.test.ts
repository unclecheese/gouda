import { afterEach, expect, test } from 'vitest'
import type { TestService } from '@gouda/server/testkit'
import type { DockerContainerSummary } from '../src/contract.ts'
import { bootWithDocker, container, fakeDocker } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const list = async () => (await svc!.get('/v1/docker/containers')).body as DockerContainerSummary[]

test('container actions run the matching docker command and refresh the list', async () => {
  const web = container({ name: 'web', state: 'exited', status: 'Exited (0) 1 hour ago' })
  const docker = await fakeDocker({ containers: [web] })
  svc = await bootWithDocker(docker)
  expect((await list())[0]!.state).toBe('exited')
  const res = await svc.post(`/v1/docker/containers/${web.id.slice(0, 12)}/action`, { action: 'start' })
  expect(res).toEqual({ status: 200, body: { ok: true } })
  expect(docker.actions()).toEqual([['start', web.id.slice(0, 12)]])
  expect((await list())[0]!.state).toBe('running')
  for (const action of ['stop', 'restart', 'kill', 'pause', 'unpause']) {
    expect((await svc.post(`/v1/docker/containers/web/action`, { action })).status).toBe(200)
  }
  expect(docker.actions().slice(1)).toEqual([['stop', 'web'], ['restart', 'web'], ['kill', 'web'], ['pause', 'web'], ['unpause', 'web']])
})

test('removing a running container needs force', async () => {
  const docker = await fakeDocker({ containers: [container({ name: 'web' })] })
  svc = await bootWithDocker(docker)
  const refused = await svc.post('/v1/docker/containers/web/remove', {})
  expect(refused.status).toBe(409)
  expect(refused.body.message).toContain('container is running')
  expect((await svc.post('/v1/docker/containers/web/remove', { force: true })).status).toBe(200)
  expect(docker.actions()).toEqual([['rm', 'web'], ['rm', '-f', 'web']])
  expect(await list()).toEqual([])
})

test('compose actions act on the project by name', async () => {
  const docker = await fakeDocker({ containers: [container({ name: 'shop-web-1', project: 'shop' }), container({ name: 'shop-db-1', project: 'shop' })] })
  svc = await bootWithDocker(docker)
  expect((await svc.post('/v1/docker/compose/action', { project: 'shop', action: 'stop' })).status).toBe(200)
  expect((await list()).map((c) => c.state)).toEqual(['exited', 'exited'])
  expect((await svc.post('/v1/docker/compose/action', { project: 'shop', action: 'down' })).status).toBe(200)
  expect(docker.actions()).toEqual([['compose', '-p', 'shop', 'stop'], ['compose', '-p', 'shop', 'down']])
  expect(await list()).toEqual([])
})

test('refs and actions are validated before they reach the CLI', async () => {
  const docker = await fakeDocker({ containers: [container({ name: 'web' })] })
  svc = await bootWithDocker(docker)
  expect((await svc.post('/v1/docker/containers/-rf/action', { action: 'stop' })).status).toBe(400)
  expect((await svc.post('/v1/docker/containers/web/action', { action: 'up' })).status).toBe(400)
  expect((await svc.post('/v1/docker/containers/--force/remove', {})).status).toBe(400)
  expect((await svc.post('/v1/docker/compose/action', { project: '-p', action: 'down' })).status).toBe(400)
  expect((await svc.post('/v1/docker/compose/action', { project: 'shop', action: 'up' })).status).toBe(400)
  expect(docker.actions()).toEqual([])
})

test('failures map to not found, conflict, or the stderr tail', async () => {
  const docker = await fakeDocker({
    containers: [container({ name: 'web' })],
    failures: { 'restart web': 'line 1\nline 2\nline 3\nline 4\nError: the engine caught fire' },
  })
  svc = await bootWithDocker(docker)
  const missing = await svc.post('/v1/docker/containers/ghost/action', { action: 'start' })
  expect(missing.status).toBe(404)
  expect(missing.body.error).toBe('docker_not_found')
  const failed = await svc.post('/v1/docker/containers/web/action', { action: 'restart' })
  expect(failed.status).toBe(422)
  expect(failed.body).toEqual({ error: 'docker_failed', message: 'line 2\nline 3\nline 4\nError: the engine caught fire' })
})

test('actions refuse when Docker is unavailable', async () => {
  svc = await bootWithDocker(await fakeDocker({ down: true }))
  const res = await svc.post('/v1/docker/containers/web/action', { action: 'start' })
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('docker_unavailable')
})
