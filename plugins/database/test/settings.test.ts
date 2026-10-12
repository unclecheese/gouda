import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { DEFAULT_DATABASE_SETTINGS } from '../src/contract.ts'
import { startPostgres, type TestPostgres } from './postgres.ts'
import { bootWithDatabase, DEAD_URL, primaryWorktree, writeEnvFile } from './support.ts'

let pg: TestPostgres
let svc: TestService | undefined
beforeAll(async () => {
  pg = await startPostgres()
})
afterAll(() => pg.close())
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const settingsPath = (projectId: string) => `/v1/projects/${projectId}/database/settings`

test('settings start empty, are stored per project, and survive a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-test-'))
  svc = await bootWithDatabase({}, dataDir)
  const { project } = await primaryWorktree(svc)
  expect((await svc.get(settingsPath(project.id))).body).toEqual(DEFAULT_DATABASE_SETTINGS)

  const saved = await svc.patch(settingsPath(project.id), { urlCommand: './bin/db-url', schemaSource: 'file', schemaFile: 'db/schema.sql' })
  expect(saved).toEqual({ status: 200, body: { ...DEFAULT_DATABASE_SETTINGS, urlCommand: './bin/db-url', schemaSource: 'file', schemaFile: 'db/schema.sql' } })
  await svc.patch(settingsPath(project.id), { schemaNotes: 'orders.status: 0 pending, 1 paid' })

  await svc.close()
  svc = await bootWithDatabase({}, dataDir)
  expect((await svc.get(settingsPath(project.id))).body).toEqual({
    urlCommand: './bin/db-url',
    schemaSource: 'file',
    schemaScript: '',
    schemaFile: 'db/schema.sql',
    schemaNotes: 'orders.status: 0 pending, 1 paid',
  })
  await svc.close()
  svc = undefined
  await rm(dataDir, { recursive: true, force: true })
})

test('settings refuse an unknown schema source, oversized text, and an unknown project', async () => {
  svc = await bootWithDatabase()
  const { project } = await primaryWorktree(svc)
  const source = await svc.patch(settingsPath(project.id), { schemaSource: 'guess' })
  expect(source.status).toBe(400)
  const notes = await svc.patch(settingsPath(project.id), { schemaNotes: 'x'.repeat(8001) })
  expect(notes.status).toBe(400)
  expect(notes.body.error).toBe('too_long')
  expect((await svc.get(settingsPath(project.id))).body).toEqual(DEFAULT_DATABASE_SETTINGS)
  expect((await svc.get(settingsPath('nope'))).status).toBe(404)
})

test('removing a project forgets its settings', async () => {
  svc = await bootWithDatabase()
  const { project } = await primaryWorktree(svc)
  await svc.patch(settingsPath(project.id), { urlCommand: 'echo x' })
  await svc.del(`/v1/projects/${project.id}`)
  const again = await primaryWorktree(svc, project.repoPath)
  expect((await svc.get(settingsPath(again.project.id))).body).toEqual(DEFAULT_DATABASE_SETTINGS)
})

test('the connection URL command wins over .env and the environment, taking its last non-empty line without colours', async () => {
  svc = await bootWithDatabase({ DATABASE_URL: DEAD_URL })
  const { project, worktree } = await primaryWorktree(svc)
  writeEnvFile(worktree, `DATABASE_URL=${DEAD_URL}\n`)
  await svc.patch(settingsPath(project.id), { urlCommand: `echo starting; printf '\\033[32m%s\\033[0m\\n\\n  \\n' '${pg.url}'` })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)).body).toEqual({ database: 'postgres' })
})

test('the command runs in the worktree', async () => {
  svc = await bootWithDatabase()
  const { project, worktree } = await primaryWorktree(svc)
  writeEnvFile(worktree, `URL_FROM_SCRIPT=${pg.url}\n`)
  await svc.patch(settingsPath(project.id), { urlCommand: `sed -n 's/^URL_FROM_SCRIPT=//p' .env` })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)).body).toEqual({ database: 'postgres' })
})

test("a failing, silent or runaway command fails, saying it was the command, rather than falling through to .env", async () => {
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  const { project, worktree } = await primaryWorktree(svc)
  writeEnvFile(worktree, `DATABASE_URL=${pg.url}\n`)
  const connect = () => svc!.post(`/v1/worktrees/${worktree.id}/database/connect`)

  await svc.patch(settingsPath(project.id), { urlCommand: `echo ${DEAD_URL}; echo 'starting' >&2; echo 'vault: permission denied' >&2; exit 3` })
  const failed = await connect()
  expect(failed.status).toBe(422)
  expect(failed.body).toMatchObject({ error: 'database_url_failed', source: 'command', detail: 'The command exited with code 3: starting\nvault: permission denied' })

  await svc.patch(settingsPath(project.id), { urlCommand: `printf 'x%.0s' {1..3000} >&2; exit 4` })
  const noisy = await connect()
  expect(noisy.body.detail).toMatch(/^The command exited with code 4: …x+$/)
  expect(Buffer.byteLength(noisy.body.detail)).toBeLessThan(600)

  await svc.patch(settingsPath(project.id), { urlCommand: 'printf "\\n\\n"' })
  expect((await connect()).body).toMatchObject({ error: 'database_url_failed', source: 'command', detail: 'The command printed nothing.' })

  await svc.patch(settingsPath(project.id), { urlCommand: `head -c 1100000 /dev/zero | tr '\\0' x; echo; echo ${DEAD_URL}` })
  expect((await connect()).body).toMatchObject({ error: 'database_url_failed', source: 'command' })
})

test('a command whose database is down reports the command as the source', async () => {
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  const { project, worktree } = await primaryWorktree(svc)
  await svc.patch(settingsPath(project.id), { urlCommand: `echo ${DEAD_URL}` })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)).body).toMatchObject({ error: 'database_unreachable', source: 'command' })
})

test("a command makes the project's worktrees available without running it, and availability follows the settings", async () => {
  svc = await bootWithDatabase()
  const { project, worktree } = await primaryWorktree(svc)
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const other = await primaryWorktree(svc)
  expect((await svc.get('/v1/database/available')).body).toEqual({ [worktree.id]: false, [feature.id]: false, [other.worktree.id]: false })

  const events = await svc.events()
  await svc.patch(settingsPath(project.id), { urlCommand: 'touch ran; echo postgres://nowhere/db' })
  expect((await events.next((m) => m.channel === 'database:available')).payload)
    .toEqual({ [worktree.id]: true, [feature.id]: true, [other.worktree.id]: false })
  expect((await svc.get('/v1/database/available')).body).toEqual({ [worktree.id]: true, [feature.id]: true, [other.worktree.id]: false })

  await svc.patch(settingsPath(project.id), { urlCommand: '  ' })
  expect((await events.next((m) => m.channel === 'database:available')).payload)
    .toEqual({ [worktree.id]: false, [feature.id]: false, [other.worktree.id]: false })
  events.close()

  expect(existsSync(`${worktree.path}/ran`)).toBe(false)
})
