import { afterEach, expect, test } from 'vitest'
import type { TestService } from '@gouda/server/testkit'
import { bootWithDocker, fakeDocker } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const objects = () => fakeDocker({
  images: [
    { ID: 'img111', Repository: 'postgres', Tag: '16', Size: '432MB', Containers: '2' },
    { ID: 'img222', Repository: '<none>', Tag: '<none>', Size: '1.1GB', Containers: 'N/A' },
  ],
  volumes: [
    { Name: 'shop_pgdata', Driver: 'local', Mountpoint: '/var/lib/docker/volumes/shop_pgdata/_data', Labels: 'com.docker.compose.project=shop' },
    { Name: 'a'.repeat(64), Driver: 'local', Mountpoint: '/m', Labels: 'com.docker.volume.anonymous=' },
  ],
  networks: [
    { ID: 'net-bridge', Name: 'bridge', Driver: 'bridge', Scope: 'local', Internal: 'false' },
    { ID: 'net-shop', Name: 'shop_default', Driver: 'bridge', Scope: 'local', Internal: 'true' },
  ],
})

test('images, volumes and networks are listed', async () => {
  svc = await bootWithDocker(await objects())
  expect((await svc.get('/v1/docker/images')).body).toEqual([
    { id: 'img111', repository: 'postgres', tag: '16', size: '432MB', createdAt: null, containers: 2 },
    { id: 'img222', repository: '<none>', tag: '<none>', size: '1.1GB', createdAt: null, containers: null },
  ])
  expect((await svc.get('/v1/docker/volumes')).body).toEqual([
    { name: 'shop_pgdata', driver: 'local', mountpoint: '/var/lib/docker/volumes/shop_pgdata/_data', composeProject: 'shop', anonymous: false },
    { name: 'a'.repeat(64), driver: 'local', mountpoint: '/m', composeProject: null, anonymous: true },
  ])
  expect((await svc.get('/v1/docker/networks')).body).toEqual([
    { id: 'net-bridge', name: 'bridge', driver: 'bridge', scope: 'local', internal: false },
    { id: 'net-shop', name: 'shop_default', driver: 'bridge', scope: 'local', internal: true },
  ])
})

test('unused counts what Remove unused would remove', async () => {
  const docker = await objects()
  svc = await bootWithDocker(docker)
  const unused = async (kind: string) => (await svc!.get(`/v1/docker/${kind}/unused`)).body
  expect([await unused('images'), await unused('volumes'), await unused('networks')]).toEqual([{ count: 1 }, { count: 1 }, { count: 1 }])
  docker.update((state) => {
    state.images = state.images.filter((i) => i.Repository !== '<none>')
    state.volumes = state.volumes.map((v) => ({ ...v, InUse: v.Labels.includes('anonymous') }))
    state.networks = state.networks.map((n) => ({ ...n, InUse: n.Name !== 'bridge' }))
  })
  expect([await unused('images'), await unused('volumes'), await unused('networks')]).toEqual([{ count: 0 }, { count: 0 }, { count: 0 }])
})

test('each kind can be removed', async () => {
  const docker = await objects()
  svc = await bootWithDocker(docker)
  expect((await svc.post('/v1/docker/images/img111/remove', {})).status).toBe(200)
  expect((await svc.post('/v1/docker/volumes/shop_pgdata/remove', {})).status).toBe(200)
  expect((await svc.post('/v1/docker/networks/net-shop/remove', {})).status).toBe(200)
  expect(docker.actions()).toEqual([['rmi', 'img111'], ['volume', 'rm', 'shop_pgdata'], ['network', 'rm', 'net-shop']])
  expect((await svc.get('/v1/docker/images')).body.map((i: { id: string }) => i.id)).toEqual(['img222'])
  expect((await svc.get('/v1/docker/volumes')).body).toHaveLength(1)
  expect((await svc.get('/v1/docker/networks')).body.map((n: { name: string }) => n.name)).toEqual(['bridge'])
})

test("Docker's built-in networks can't be removed", async () => {
  const docker = await objects()
  svc = await bootWithDocker(docker)
  for (const ref of ['bridge', 'net-bridge', 'net-br', 'host', 'none']) {
    const res = await svc.post(`/v1/docker/networks/${ref}/remove`, {})
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('builtin_network')
  }
  expect(docker.actions()).toEqual([])
})

test('prune reports the space it freed', async () => {
  const docker = await objects()
  svc = await bootWithDocker(docker)
  for (const kind of ['containers', 'images', 'volumes', 'networks', 'builder']) {
    expect((await svc.post('/v1/docker/prune', { kind })).body).toEqual({ reclaimed: '1.21GB' })
  }
  expect(docker.actions()).toEqual([
    ['container', 'prune', '-f'],
    ['image', 'prune', '-f'],
    ['volume', 'prune', '-f'],
    ['network', 'prune', '-f'],
    ['builder', 'prune', '-f'],
  ])
  expect((await svc.post('/v1/docker/prune', { kind: 'system' })).status).toBe(400)
})

test('object refs are validated', async () => {
  const docker = await objects()
  svc = await bootWithDocker(docker)
  expect((await svc.post('/v1/docker/images/-f/remove', {})).status).toBe(400)
  expect((await svc.post('/v1/docker/volumes/--all/remove', {})).status).toBe(400)
  expect((await svc.post('/v1/docker/images/ghost/remove', {})).status).toBe(404)
  expect(docker.actions()).toEqual([['rmi', 'ghost']])
})
