import { existsSync } from 'node:fs'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithDocker, container, fakeDocker, type FakeDocker } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

async function setup(docker: FakeDocker) {
  svc = await bootWithDocker(docker)
  const project = await addProject(svc, await initRepo())
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const web = container({ name: 'web', project: 'f', workingDir: feature.path })
  const db = container({ name: 'db', project: 'f', workingDir: feature.path, state: 'paused', status: 'Up 1 hour (Paused)' })
  const job = container({ name: 'job', project: 'f', workingDir: feature.path, state: 'exited', status: 'Exited (0) 1 hour ago' })
  const loose = container({ name: 'loose', workingDir: feature.path })
  const other = container({ name: 'other', project: 'o', workingDir: `${feature.path}-other` })
  docker.update((state) => {
    state.containers = [web, db, job, loose, other]
    state.volumes = [{ Name: 'f_data', Driver: 'local', Mountpoint: '/m', Labels: 'com.docker.compose.project=f' }]
  })
  return { feature, web, db, job, loose, other }
}

test("teardown unpauses, stops, and removes only the worktree's compose containers", async () => {
  const docker = await fakeDocker()
  const { feature, web, db, job, loose } = await setup(docker)
  expect((await svc!.post(`/v1/worktrees/${feature.id}/containers/teardown`)).status).toBe(200)
  expect(docker.calls()).toContainEqual(['ps', '-a', '--no-trunc', '--format', '{{json .}}'])
  expect(docker.actions()).toEqual([
    ['stop', web.id], ['rm', web.id],
    ['unpause', db.id], ['stop', db.id], ['rm', db.id],
    ['rm', job.id],
    ['stop', loose.id],
  ])
  expect(docker.state().containers.map((c) => [c.name, c.state])).toEqual([['loose', 'exited'], ['other', 'running']])
  expect(docker.state().volumes).toHaveLength(1)
})

test('archiving with stopContainers tears the stack down before the folder goes', async () => {
  const docker = await fakeDocker()
  const { feature } = await setup(docker)
  const res = await svc!.post(`/v1/worktrees/${feature.id}/archive`, { stopContainers: true })
  expect(res.status).toBe(200)
  expect(docker.actions().filter((c) => c[0] === 'rm')).toHaveLength(3)
  expect(existsSync(feature.path)).toBe(false)
})

test('archiving without it leaves the containers alone', async () => {
  const docker = await fakeDocker()
  const { feature } = await setup(docker)
  expect((await svc!.post(`/v1/worktrees/${feature.id}/archive`, {})).status).toBe(200)
  expect(docker.actions()).toEqual([])
  expect(docker.state().containers).toHaveLength(5)
})

test('a teardown failure stops the archive and says why', async () => {
  const docker = await fakeDocker()
  const { feature, db } = await setup(docker)
  docker.update((state) => {
    state.failures = { [`stop ${db.id}`]: 'Error response from daemon: cannot stop container: permission denied' }
  })
  const res = await svc!.post(`/v1/worktrees/${feature.id}/archive`, { stopContainers: true })
  expect(res.status).toBe(422)
  expect(res.body.message).toContain('permission denied')
  expect(existsSync(feature.path)).toBe(true)
  const worktree = ((await svc!.get(`/v1/worktrees?projectId=${feature.projectId}`)).body as Worktree[]).find((w) => w.id === feature.id)!
  expect(worktree.archivedAt).toBeNull()
})
