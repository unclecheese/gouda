import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from './helpers.ts'
import { git, initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

test('creating a worktree derives a branch and checks it out beside the repo', async () => {
  svc = await bootService()
  const repo = await initRepo({ name: 'widgets' })
  const project = await addProject(svc, repo)
  const created = await svc.post(`/v1/projects/${project.id}/worktrees`, { name: 'Fix the Thing!' })
  expect(created.status).toBe(201)
  expect(created.body).toMatchObject({ name: 'Fix the Thing!', branch: 'fix-the-thing', provisioning: { status: 'running' } })

  const worktree = await createWorktree(svc, project, { name: 'Another one', base: 'main' })
  expect(worktree.provisioning).toBeNull()
  expect(worktree.path).toBe(join(repo, '..', 'widgets.worktrees', 'another-one'))
  expect(git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('another-one')
})

test('an explicit branch name is used as given', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const worktree = await createWorktree(svc, project, { name: 'Thing', branch: 'feat/thing' })
  expect(worktree.branch).toBe('feat/thing')
  expect(worktree.path.endsWith('feat-thing')).toBe(true)
})

test('an existing branch is attached rather than recreated', async () => {
  svc = await bootService()
  const repo = await initRepo()
  git(repo, 'branch', 'existing')
  const project = await addProject(svc, repo)
  const worktree = await createWorktree(svc, project, { name: 'existing' })
  expect(worktree.provisioning).toBeNull()
  expect(git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('existing')
})

test('the post-create command runs in the new worktree', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  await svc.patch(`/v1/projects/${project.id}`, { postCreateCommand: 'echo ready > setup.txt' })
  const worktree = await createWorktree(svc, project, { name: 'with-setup' })
  expect(readFileSync(join(worktree.path, 'setup.txt'), 'utf8').trim()).toBe('ready')
})

test('a custom create command template is honoured', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  await svc.patch('/v1/settings', { createWorktreeCommand: 'git worktree add {path} -b {branch} {base} && touch {path}/custom' })
  const worktree = await createWorktree(svc, project, { name: 'custom' })
  expect(existsSync(join(worktree.path, 'custom'))).toBe(true)
})

test('a create command that picks its own folder is followed there', async () => {
  svc = await bootService()
  const repo = await initRepo({ name: 'widgets' })
  const project = await addProject(svc, repo)
  await svc.patch(`/v1/projects/${project.id}`, { postCreateCommand: 'echo ready > setup.txt' })
  await svc.patch('/v1/settings', { createWorktreeCommand: 'git worktree add {repo_path}.elsewhere -b {branch} {base}' })
  const worktree = await createWorktree(svc, project, { name: 'roamer' })
  expect(worktree.provisioning).toBeNull()
  expect(realpathSync(worktree.path)).toBe(realpathSync(`${repo}.elsewhere`))
  expect(readFileSync(join(worktree.path, 'setup.txt'), 'utf8').trim()).toBe('ready')
})

test('a create command that makes no worktree for the branch fails provisioning', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  await svc.patch('/v1/settings', { createWorktreeCommand: 'true' })
  const worktree = await createWorktree(svc, project, { name: 'ghost' })
  expect(worktree.provisioning).toMatchObject({ status: 'failed', error: expect.stringContaining('no worktree for ghost') })
})

test('a failing create leaves the row with the error and log', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const worktree = await createWorktree(svc, project, { name: 'bad', base: 'no-such-base' })
  expect(worktree.provisioning).toMatchObject({ status: 'failed' })
  expect(worktree.provisioning!.error).toBeTruthy()
  expect(worktree.provisioning!.log).toContain('no-such-base')
})

test('a failed worktree can be dismissed', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const worktree = await createWorktree(svc, project, { name: 'bad', base: 'no-such-base' })
  expect((await svc.del(`/v1/worktrees/${worktree.id}`)).status).toBe(204)
  const list = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(list.map((w) => w.id)).not.toContain(worktree.id)
})

test('a failing post-create command fails provisioning', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  await svc.patch(`/v1/projects/${project.id}`, { postCreateCommand: 'echo boom && exit 3' })
  const worktree = await createWorktree(svc, project, { name: 'boom' })
  expect(worktree.provisioning).toMatchObject({ status: 'failed' })
  expect(worktree.provisioning!.log).toContain('boom')
})

test('a post-create command that hangs fails provisioning when it times out', async () => {
  svc = await bootService({ scriptTimeoutMs: 300 })
  const project = await addProject(svc, await initRepo())
  await svc.patch(`/v1/projects/${project.id}`, { postCreateCommand: 'sleep 600' })
  const worktree = await createWorktree(svc, project, { name: 'stuck' })
  expect(worktree.provisioning).toMatchObject({ status: 'failed', error: "Post-create command didn't finish within 300ms." })
})

test('a post-create command still running is stopped when the service closes, without holding it up', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'gouda-pid-')), 'pid')
  const closing = await bootService()
  svc = closing
  const project = await addProject(closing, await initRepo())
  await closing.patch(`/v1/projects/${project.id}`, { postCreateCommand: `echo $$ > ${pidFile}; sleep 600` })
  expect((await closing.post(`/v1/projects/${project.id}/worktrees`, { name: 'busy' })).status).toBe(201)
  const leader = await waitFor(async () => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')))

  const started = Date.now()
  await closing.close()
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(() => process.kill(-leader, 0)).toThrow()
})

test('names that produce no usable branch are rejected', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const res = await svc.post(`/v1/projects/${project.id}/worktrees`, { name: '!!!' })
  expect(res.status).toBe(400)
})

test('unsafe branch names are rejected', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const res = await svc.post(`/v1/projects/${project.id}/worktrees`, { name: 'x', branch: 'a;rm -rf ~' })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('unsafe_branch')
})

test('a branch already used by a live worktree is refused', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  await createWorktree(svc, project, { name: 'dupe' })
  const res = await svc.post(`/v1/projects/${project.id}/worktrees`, { name: 'dupe' })
  expect(res.status).toBe(409)
})

test('base branch choices put the default first', async () => {
  svc = await bootService()
  const repo = await initRepo()
  git(repo, 'branch', 'develop')
  git(repo, 'branch', 'alpha')
  const project = await addProject(svc, repo)
  const res = await svc.get(`/v1/projects/${project.id}/worktree-choices`)
  expect(res.body).toMatchObject({ defaultBranch: 'main', branches: ['main', 'alpha', 'develop'] })
})

test('worktree changes are announced', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const events = await svc.events()
  const worktree: Worktree = (await svc.post(`/v1/projects/${project.id}/worktrees`, { name: 'evented' })).body
  await events.next((m) => m.channel === 'worktrees:changed')
  expect(worktree.projectId).toBe(project.id)
  events.close()
})

test('provisioning can be awaited, resolving ready once the worktree exists', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const ops = svc.service.ctx.worktreeOps
  const worktree = await ops.create(project.id, { name: 'awaited' })
  expect(worktree.provisioning).toMatchObject({ status: 'running' })

  const provisioned = await ops.provisioned(worktree.id)

  expect(provisioned).toMatchObject({ status: 'ready', worktree: { id: worktree.id, provisioning: null } })
  expect(git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('awaited')
  expect(await ops.provisioned(worktree.id)).toMatchObject({ status: 'ready' })
})

test('awaiting a provisioning that fails resolves with the reason', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  await svc.patch(`/v1/projects/${project.id}`, { postCreateCommand: 'exit 3' })
  const ops = svc.service.ctx.worktreeOps
  const worktree = await ops.create(project.id, { name: 'doomed' })

  expect(await ops.provisioned(worktree.id)).toEqual({ status: 'failed', error: 'Post-create command exited with 3.' })
  expect(await ops.provisioned(worktree.id)).toEqual({ status: 'failed', error: 'Post-create command exited with 3.' })
})

test('a worktree records what made it, and says it was created once it is ready', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const events = await svc.events()
  const origin = { kind: 'workflow', runId: 'run-1', stepId: 'build' } as const
  const made = await svc.service.ctx.worktreeOps.create(project.id, { name: 'made', base: 'main' }, { origin })
  const typed = await createWorktree(svc, project, { name: 'typed' })

  const created = await events.next((m) => m.channel === 'worktrees:created' && (m.payload as { worktreeId: string }).worktreeId === made.id)
  expect(created.payload).toEqual({ projectId: project.id, worktreeId: made.id, origin, base: 'main' })
  const listed = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(listed.find((w) => w.id === made.id)).toMatchObject({ origin, provisioning: null })
  expect(listed.find((w) => w.id === typed.id)!.origin).toBeUndefined()
  const own = await events.next((m) => m.channel === 'worktrees:created' && (m.payload as { worktreeId: string }).worktreeId === typed.id)
  expect(own.payload).toEqual({ projectId: project.id, worktreeId: typed.id, origin: null, base: 'main' })
  events.close()
})

test('every kind of worktree records what made it, and says so when it is announced', async () => {
  svc = await bootService()
  const repo = await initRepo()
  git(repo, 'branch', 'loose')
  git(repo, 'worktree', 'add', '-q', join(repo, '..', 'adopted'), '-b', 'adopted')
  const project = await addProject(svc, repo)
  const folder = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]).find((w) => w.isPrimary)!
  await svc.post(`/v1/worktrees/${folder.id}/archive`)
  const events = await svc.events()
  const ops = svc.service.ctx.worktreeOps
  const origin = { kind: 'workflow', runId: 'run-1', stepId: 'build' } as const

  const made = [
    await ops.create(project.id, { kind: 'branch', branch: 'loose' }, { origin }),
    await ops.create(project.id, { kind: 'existing', path: join(repo, '..', 'adopted') }, { origin }),
    await ops.create(project.id, { kind: 'folder' }, { origin }),
  ]

  for (const worktree of made) {
    const created = await events.next((m) => m.channel === 'worktrees:created' && (m.payload as { worktreeId: string }).worktreeId === worktree.id)
    expect(created.payload).toEqual({ projectId: project.id, worktreeId: worktree.id, origin, base: null })
  }
  const listed = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(made.map((worktree) => listed.find((w) => w.id === worktree.id)!.origin)).toEqual([origin, origin, origin])
  events.close()
})

test('a worktree whose provisioning fails is never announced as created', async () => {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const events = await svc.events()
  const failed = await createWorktree(svc, project, { name: 'bad', base: 'no-such-base' })
  await createWorktree(svc, project, { name: 'good' })

  const created = await events.next((m) => m.channel === 'worktrees:created')
  expect((created.payload as { worktreeId: string }).worktreeId).not.toBe(failed.id)
  expect(events.received.some((m) => m.channel === 'worktrees:created')).toBe(false)
  events.close()
})
