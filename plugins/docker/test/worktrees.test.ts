import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import type { DockerContainerSummary, DockerWorktreeSummary } from '../src/contract.ts'
import { bootWithDocker, container, fakeDocker, type FakeDocker } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

async function setup(docker: FakeDocker | null, make: (paths: { main: string; feature: string }) => Parameters<FakeDocker['update']>[0]) {
  svc = await bootWithDocker(docker)
  const project = await addProject(svc, await initRepo())
  const main = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const feature = await createWorktree(svc, project, { name: 'feature' })
  docker?.update(make({ main: main.path, feature: feature.path }))
  return { main, feature }
}

test("a worktree's containers are the ones whose compose working dir is its folder or inside it", async () => {
  const docker = await fakeDocker()
  const { main, feature } = await setup(docker, ({ main, feature }) => (state) => {
    state.containers = [
      container({ name: 'equal', project: 'f', workingDir: feature }),
      container({ name: 'inside', project: 'f', workingDir: join(feature, 'services', 'api') }),
      container({ name: 'sibling', project: 's', workingDir: `${feature}-other` }),
      container({ name: 'relative', project: 'r', workingDir: 'feature' }),
      container({ name: 'unlabelled' }),
      container({ name: 'main', project: 'm', workingDir: main, state: 'exited' }),
    ]
  })
  const linked = (await svc!.get(`/v1/worktrees/${feature.id}/containers`)).body as DockerContainerSummary[]
  expect(linked.map((c) => c.name)).toEqual(['equal', 'inside'])
  expect(((await svc!.get(`/v1/worktrees/${main.id}/containers`)).body as DockerContainerSummary[]).map((c) => c.name)).toEqual(['main'])
  expect((await svc!.get('/v1/worktrees/nope/containers')).status).toBe(404)
})

test('summaries count each worktree’s running and total containers', async () => {
  const docker = await fakeDocker()
  const { main, feature } = await setup(docker, ({ main, feature }) => (state) => {
    state.containers = [
      container({ name: 'web', project: 'f', workingDir: feature }),
      container({ name: 'db', project: 'f', workingDir: feature, state: 'paused' }),
      container({ name: 'job', project: 'f', workingDir: feature, state: 'exited' }),
      container({ name: 'main', project: 'm', workingDir: main, state: 'exited' }),
      container({ name: 'stray' }),
    ]
  })
  const summaries = (await svc!.get('/v1/docker/summaries')).body as DockerWorktreeSummary[]
  expect(summaries.sort((a, b) => a.total - b.total)).toEqual([
    { worktreeId: main.id, running: 0, total: 1 },
    { worktreeId: feature.id, running: 2, total: 3 },
  ])
})

test('summaries are pushed when containers change, and only when they differ', async () => {
  const docker = await fakeDocker()
  const { feature } = await setup(docker, ({ feature }) => (state) => {
    state.containers = [container({ name: 'web', project: 'f', workingDir: feature, state: 'exited' })]
  })
  const events = await svc!.events()
  expect((await svc!.get('/v1/docker/summaries')).body).toEqual([{ worktreeId: feature.id, running: 0, total: 1 }])
  await svc!.post('/v1/docker/containers/web/action', { action: 'start' })
  const pushed = await events.next((m) => m.channel === 'docker:summaries')
  expect(pushed.payload).toEqual([{ worktreeId: feature.id, running: 1, total: 1 }])
  docker.emit('container', 'health_status: healthy')
  await events.next((m) => m.channel === 'docker:changed')
  await new Promise((r) => setTimeout(r, 300))
  expect(events.received.filter((m) => m.channel === 'docker:summaries')).toEqual([])
  events.close()
})

test('summaries empty out when the daemon goes away', async () => {
  const docker = await fakeDocker()
  const { feature } = await setup(docker, ({ feature }) => (state) => {
    state.containers = [container({ name: 'web', project: 'f', workingDir: feature })]
  })
  const events = await svc!.events()
  expect((await svc!.get('/v1/docker/info')).body).toMatchObject({ available: true })
  expect((await svc!.get('/v1/docker/summaries')).body).toEqual([{ worktreeId: feature.id, running: 1, total: 1 }])
  docker.update((state) => {
    state.down = true
  })
  docker.stopEvents()
  expect((await events.next((m) => m.channel === 'docker:summaries')).payload).toEqual([])
  events.close()
})

test('summaries are empty when Docker is unavailable', async () => {
  await setup(null, () => () => {})
  expect((await svc!.get('/v1/docker/summaries')).body).toEqual([])
})
