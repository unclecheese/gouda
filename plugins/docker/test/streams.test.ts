import { afterEach, expect, test } from 'vitest'
import WebSocket from 'ws'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { DockerContainerDetail, DockerServerFrame } from '../src/contract.ts'
import { bootWithDocker, container, fakeDocker } from './support.ts'

let svc: TestService | undefined
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate()
  await svc?.close()
  svc = undefined
})

async function connect(service: TestService) {
  const ws = new WebSocket(`${service.url.replace('http', 'ws')}/v1/docker/socket?token=${service.token}`)
  sockets.push(ws)
  const frames: DockerServerFrame[] = []
  ws.on('message', (data) => frames.push(JSON.parse(String(data))))
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return {
    ws,
    frames,
    send: (frame: unknown) => ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
    logText: () => frames.flatMap((f) => (f.channel === 'docker:log' ? [f.data] : [])).join(''),
    ends: () => frames.filter((f) => f.channel === 'docker:stream-end'),
  }
}

test('inspect gives the container detail', async () => {
  const web = container({ name: 'web', project: 'shop', service: 'web', env: ['A=1', 'B=2'] })
  svc = await bootWithDocker(await fakeDocker({ containers: [web] }))
  const detail = (await svc.get('/v1/docker/containers/web/inspect')).body as DockerContainerDetail
  expect(detail).toMatchObject({
    id: web.id.slice(0, 12),
    name: 'web',
    command: 'docker-entrypoint.sh serve',
    finishedAt: null,
    startedAt: '2026-07-23T22:10:09Z',
    composeProject: 'shop',
    env: ['A=1', 'B=2'],
    networks: ['default'],
  })
  expect((await svc.get('/v1/docker/containers/ghost/inspect')).status).toBe(404)
  expect((await svc.get('/v1/docker/containers/-x/inspect')).status).toBe(400)
})

test('a late viewer of a log stream gets the recent text, and every viewer hears the end once', async () => {
  const web = container({ name: 'web' })
  const docker = await fakeDocker({ containers: [web] })
  docker.log(web.id, 'first line\n')
  svc = await bootWithDocker(docker)
  const a = await connect(svc)
  a.send({ channel: 'docker:logs:attach', id: 'web' })
  await waitFor(async () => a.logText() === 'first line\n')
  docker.log(web.id, 'second line\n')
  await waitFor(async () => a.logText() === 'first line\nsecond line\n')

  const b = await connect(svc)
  b.send({ channel: 'docker:logs:attach', id: 'web' })
  await waitFor(async () => b.logText() === 'first line\nsecond line\n')
  expect(b.frames.filter((f) => f.channel === 'docker:log')).toHaveLength(1)
  expect(docker.calls().filter((c) => c[0] === 'logs')).toEqual([['logs', '--tail', '300', '--follow', '--timestamps', 'web']])

  await svc.post('/v1/docker/containers/web/action', { action: 'stop' })
  await waitFor(async () => a.ends().length > 0 && b.ends().length > 0)
  await new Promise((r) => setTimeout(r, 200))
  expect(a.ends()).toEqual([{ channel: 'docker:stream-end', id: 'web', kind: 'logs' }])
  expect(b.ends()).toEqual([{ channel: 'docker:stream-end', id: 'web', kind: 'logs' }])
})

test('the producer stops when the last viewer leaves, and a new viewer starts a fresh one', async () => {
  const web = container({ name: 'web' })
  const docker = await fakeDocker({ containers: [web] })
  docker.log(web.id, 'hello\n')
  svc = await bootWithDocker(docker)
  const a = await connect(svc)
  const b = await connect(svc)
  a.send({ channel: 'docker:logs:attach', id: 'web' })
  await waitFor(async () => a.logText() === 'hello\n')
  b.send({ channel: 'docker:logs:attach', id: 'web' })
  await waitFor(async () => b.logText() === 'hello\n')
  a.send({ channel: 'docker:logs:detach', id: 'web' })
  b.ws.close()
  await new Promise((r) => setTimeout(r, 100))
  const c = await connect(svc)
  c.send({ channel: 'docker:logs:attach', id: 'web' })
  await waitFor(async () => c.logText() === 'hello\n')
  expect(docker.calls().filter((call) => call[0] === 'logs')).toHaveLength(2)
  expect(a.ends()).toEqual([])
})

test('malformed frames are ignored', async () => {
  const web = container({ name: 'web' })
  const docker = await fakeDocker({ containers: [web] })
  docker.log(web.id, 'still here\n')
  svc = await bootWithDocker(docker)
  const a = await connect(svc)
  a.send('not json')
  a.send({ channel: 'docker:logs:attach', id: '-rf' })
  a.send({ channel: 'docker:nope', id: 'web' })
  a.send({ channel: 'docker:exec:in', execId: 'x'.repeat(200), data: 'hi' })
  a.ws.send(Buffer.from('binary'), { binary: true })
  a.send({ channel: 'docker:logs:attach', id: 'web' })
  await waitFor(async () => a.logText() === 'still here\n')
  expect(docker.calls().filter((c) => c[0] === 'logs')).toHaveLength(1)
})
