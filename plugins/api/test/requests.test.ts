import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { ApiRequest, ApiRequests, ApiVariable } from '../src/contract.ts'
import { bootWithApi, primaryWorktree, request } from './support.ts'

let svc: TestService
let project: Project
let worktree: Worktree
beforeEach(async () => {
  svc = await bootWithApi()
  ;({ project, worktree } = await primaryWorktree(svc))
})
afterEach(() => svc.close())

const list = async (w = worktree) => (await svc.get(`/v1/worktrees/${w.id}/api/requests`)).body as ApiRequests
const save = async (body: unknown, w = worktree) => svc.post(`/v1/worktrees/${w.id}/api/requests`, body)

test('a project request lists in every worktree, and a worktree request only in its own', async () => {
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const shared = (await save(request({ name: 'List users', folder: '/admin//users/' }))).body as ApiRequest
  const own = (await save(request({ name: 'Mine', scope: 'worktree', folder: 'ignored' }), feature)).body as ApiRequest
  expect(shared).toMatchObject({ worktreeId: null, folder: 'admin/users', name: 'List users', url: 'http://localhost/users' })
  expect(own).toMatchObject({ worktreeId: feature.id, folder: '' })

  expect(await list(feature)).toMatchObject({ worktree: [{ id: own.id }], project: [{ id: shared.id }] })
  expect(await list()).toMatchObject({ worktree: [], project: [{ id: shared.id }] })
  expect((await svc.del(`/v1/worktrees/${worktree.id}/api/requests/${own.id}`)).status).toBe(404)
})

test('saving again overwrites the request, and can move it from the worktree into the project', async () => {
  const events = await svc.events()
  const own = (await save(request({ scope: 'worktree' }))).body as ApiRequest
  await events.next((m) => m.channel === 'api:requests-changed')
  const moved = await svc.put(`/v1/worktrees/${worktree.id}/api/requests/${own.id}`, request({ name: 'Renamed', scope: 'project', folder: 'users', method: 'post' }))
  expect(moved.body).toMatchObject({ id: own.id, worktreeId: null, folder: 'users', name: 'Renamed', method: 'POST' })
  expect(await events.next((m) => m.channel === 'api:requests-changed')).toEqual({ channel: 'api:requests-changed', payload: { projectId: project.id } })
  expect(await list()).toMatchObject({ worktree: [], project: [{ id: own.id }] })
  expect((await svc.del(`/v1/worktrees/${worktree.id}/api/requests/${own.id}`)).status).toBe(204)
  expect(await list()).toEqual({ worktree: [], project: [] })
  events.close()
})

test('bad input is refused rather than saved', async () => {
  expect((await save(request({ name: '  ' }))).body).toMatchObject({ error: 'invalid_request', message: 'Give the request a name.' })
  expect((await save({ ...request(), scope: 'everywhere' })).status).toBe(400)
  expect((await save({ ...request(), bodyMode: 'xml' })).status).toBe(400)
  expect((await save({ ...request(), auth: { mode: 'oauth' } })).status).toBe(400)
  expect((await save({ ...request(), vars: { 'bad name': 'x' } })).status).toBe(400)
  expect((await save({ ...request(), url: 'x'.repeat(8001) })).body).toMatchObject({ error: 'too_long' })
})

test('what a request sends is encrypted at rest, and reads as unreadable under another data key', async () => {
  await save(request({ url: 'https://api.test/users?token=plain-url-token', headers: [{ name: 'X-Key', value: 'plain-header-key', enabled: true }], auth: { mode: 'bearer', token: 'plain-bearer' } }))
  await svc.post(`/v1/projects/${project.id}/api/variables`, { name: 'TOKEN', kind: 'value', value: 'plain-variable', enabled: true })
  const db = new DatabaseSync(join(svc.dataDir, 'api.sqlite'))
  const stored = JSON.stringify([db.prepare('SELECT * FROM requests').all(), db.prepare('SELECT * FROM variables').all()])
  db.close()
  for (const secret of ['plain-url-token', 'plain-header-key', 'plain-bearer', 'plain-variable']) expect(stored).not.toContain(secret)
  expect(stored).toContain('List users')

  const dataDir = svc.dataDir
  await svc.service.close()
  svc = await bootWithApi({ dataDir, dataKey: '1'.repeat(64) })
  const [row] = (await list()).project
  expect(row).toMatchObject({ name: 'List users', unreadable: true, url: '', headers: [] })
})

test('deleting a worktree deletes its own requests, and removing the project deletes the rest', async () => {
  const feature = await createWorktree(svc, project, { name: 'feature' })
  await save(request({ scope: 'worktree' }), feature)
  const shared = (await save(request({ name: 'Shared' }), feature)).body as ApiRequest
  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })).status).toBe(200)
  expect((await svc.del(`/v1/worktrees/${feature.id}`)).status).toBe(204)
  const db = new DatabaseSync(join(svc.dataDir, 'api.sqlite'))
  expect(db.prepare('SELECT id FROM requests').all()).toEqual([{ id: shared.id }])
  expect((await svc.del(`/v1/projects/${project.id}`)).status).toBe(204)
  expect(db.prepare('SELECT id FROM requests').all()).toEqual([])
  db.close()
})

test('a secret variable is never read back, and saving it blank keeps it', async () => {
  const created = await svc.post(`/v1/projects/${project.id}/api/variables`, { name: 'TOKEN', kind: 'secret', value: 's3cret', enabled: true })
  expect(created.body).toMatchObject({ name: 'TOKEN', kind: 'secret', value: '', hasValue: true, enabled: true })
  const id = (created.body as ApiVariable).id
  await svc.put(`/v1/projects/${project.id}/api/variables/${id}`, { name: 'TOKEN', kind: 'secret', value: '', enabled: false })
  const [row] = (await svc.get(`/v1/projects/${project.id}/api/variables`)).body as ApiVariable[]
  expect(row).toMatchObject({ value: '', hasValue: true, enabled: false })
  expect(JSON.stringify((await svc.get(`/v1/projects/${project.id}/api/variables`)).body)).not.toContain('s3cret')

  const plain = await svc.post(`/v1/projects/${project.id}/api/variables`, { name: 'BASE_URL', kind: 'value', value: 'http://localhost:3000', enabled: true })
  expect(plain.body).toMatchObject({ value: 'http://localhost:3000', hasValue: true })
  expect((await svc.post(`/v1/projects/${project.id}/api/variables`, { name: 'BASE_URL', kind: 'value', value: 'x', enabled: true })).body).toMatchObject({ error: 'variable_exists' })
  expect((await svc.post(`/v1/projects/${project.id}/api/variables`, { name: 'has space', kind: 'value', value: 'x' })).status).toBe(400)
  expect((await svc.del(`/v1/projects/${project.id}/api/variables/${id}`)).status).toBe(204)
  expect(((await svc.get(`/v1/projects/${project.id}/api/variables`)).body as ApiVariable[]).map((v) => v.name)).toEqual(['BASE_URL'])
})
