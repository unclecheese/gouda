import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { changesPlugin } from '../src/server/plugin.ts'

let svc: TestService
let server: Server | undefined
afterEach(async () => {
  await svc?.close()
  server?.close()
  server = undefined
})

async function bareRepo(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'gouda-origin-')))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', dir])
  return dir
}

async function setup(origin?: string) {
  svc = await bootService({ plugins: [changesPlugin()], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
  const repo = await initRepo({ origin })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, worktree }
}

async function commit(repo: string, file: string) {
  await writeFile(join(repo, file), `${file}\n`)
  git(repo, 'add', file)
  git(repo, 'commit', '-qm', `Add ${file}`)
}

const status = async (id: string) => (await svc.get(`/v1/worktrees/${id}/status`)).body as GitStatus
const push = (id: string) => svc.post(`/v1/worktrees/${id}/changes/push`)

test('the first push sends the branch to origin and sets its upstream', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  expect(await status(worktree.id)).toMatchObject({ branch: 'main', upstream: null })
  const events = await svc.events()

  const res = await push(worktree.id)

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ upstream: 'origin/main', ahead: 0, behind: 0 })
  expect(git(origin, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'HEAD'))
  expect(git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main')
  await events.next((m) => m.channel === 'git:status' && (m.payload as { status: GitStatus }).status.upstream === 'origin/main')
  events.close()
})

test('status counts commits ahead of and behind the upstream, and a later push sends the new ones', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await push(worktree.id)
  await commit(repo, 'a.txt')
  await commit(repo, 'b.txt')
  expect(await status(worktree.id)).toMatchObject({ upstream: 'origin/main', ahead: 2, behind: 0 })

  expect((await push(worktree.id)).body.status).toMatchObject({ ahead: 0, behind: 0 })
  expect(git(origin, 'log', '-1', '--format=%s', 'main')).toBe('Add b.txt')
})

test('a push the remote rejects says so, and changes nothing', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await push(worktree.id)
  const other = join(await mkdtemp(join(tmpdir(), 'gouda-clone-')), 'clone')
  git(tmpdir(), 'clone', '-q', origin, other)
  git(other, 'config', 'user.email', 'other@example.com')
  git(other, 'config', 'user.name', 'Other')
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'main')
  await commit(repo, 'mine.txt')
  git(repo, 'fetch', '-q')
  expect(await status(worktree.id)).toMatchObject({ ahead: 1, behind: 1 })

  const res = await push(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'push_rejected', message: expect.stringMatching(/remote has commits/i) })
  expect(git(origin, 'log', '-1', '--format=%s', 'main')).toBe('Add theirs.txt')
})

test('a worktree cut from a remote base pushes to its own branch and leaves the base alone', async () => {
  const origin = await bareRepo()
  const { repo } = await setup(origin)
  git(repo, 'push', '-q', 'origin', 'main', 'main:spike')
  git(repo, 'fetch', '-q', 'origin')
  const project = (await svc.get('/v1/projects')).body[0]
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'origin/spike' })
  expect(git(worktree.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/spike')
  const spike = git(origin, 'rev-parse', 'spike')
  await commit(worktree.path, 'feature.txt')
  expect(await status(worktree.id)).toMatchObject({ upstream: null, ahead: 0 })

  const res = await push(worktree.id)

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ upstream: 'origin/feature', ahead: 0, behind: 0 })
  expect(git(origin, 'rev-parse', 'feature')).toBe(git(worktree.path, 'rev-parse', 'HEAD'))
  expect(git(origin, 'rev-parse', 'spike')).toBe(spike)
  expect(git(worktree.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/feature')
})

test('a push a hook on the remote refuses reads as rejected', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await push(worktree.id)
  await writeFile(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await commit(repo, 'refused.txt')

  const res = await push(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'push_rejected', message: 'The remote refused the push (pre-receive hook declined).' })
})

test('a repo with no remote says there is nowhere to push', async () => {
  const { worktree } = await setup()
  const res = await push(worktree.id)
  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'push_no_remote', message: expect.stringMatching(/no remote/i) })
})

test('a remote that refuses the credentials reports an auth failure', async () => {
  server = createServer((_req, res) => {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' })
    res.end()
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const { worktree } = await setup(`http://127.0.0.1:${port}/repo.git`)

  const res = await push(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'push_auth', message: expect.stringMatching(/sign in/i) })
})
