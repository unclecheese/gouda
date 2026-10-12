import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import type { ParentRemote, PullListPage } from '../src/contract.ts'
import { bootGitHub } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

/** A project whose origin is me/widgets, a fork, and whose upstream is acme/widgets, which git can't reach. */
async function forkProject() {
  env = await bootGitHub()
  env.gh.state.forks.set('me/widgets', 'acme/widgets')
  const repo = await initRepo({ origin: 'git@github.com:me/widgets.git' })
  git(repo, 'remote', 'add', 'upstream', 'https://github.com/acme/widgets.git')
  git(repo, 'config', `url.${join(repo, 'unreachable')}/.insteadOf`, 'https://github.com/')
  return { repo, project: await addProject(env.svc, repo) }
}

const parent = async (project: Project) => ((await env.svc.get(`/v1/projects/${project.id}/parent-remote`)).body as ParentRemote).remote

test('a remote holding the repo origin was forked from is offered for pull requests', async () => {
  const { project } = await forkProject()
  expect(project).toMatchObject({ baseRemote: 'origin', githubRepo: 'me/widgets' })

  expect(await parent(project)).toBe('upstream')
})

test('once pull requests go to the parent, it isn’t offered again', async () => {
  const { project } = await forkProject()
  await env.svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })

  expect(await parent(project)).toBeNull()
})

test('nothing is offered when origin isn’t a fork, or no remote has its parent', async () => {
  const { repo, project } = await forkProject()
  git(repo, 'remote', 'set-url', 'upstream', 'https://github.com/someone/else.git')
  expect(await parent(project)).toBeNull()

  env.gh.state.forks.clear()
  git(repo, 'remote', 'set-url', 'upstream', 'https://github.com/acme/widgets.git')
  expect(await parent(project)).toBeNull()
})

test('pull requests are listed from the base remote’s repo', async () => {
  const { project } = await forkProject()
  env.gh.state.pulls.set('acme/widgets', [{ number: 4, title: 'Upstream work', state: 'open', head: 'feature' }])
  env.gh.state.pulls.set('me/widgets', [{ number: 1, title: 'Fork work', state: 'open', head: 'mine' }])

  await env.svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })
  const page = (await env.svc.get(`/v1/projects/${project.id}/pulls?state=open&filter=all`)).body as PullListPage

  expect(page.pulls.map((p) => [p.number, p.url])).toEqual([[4, 'https://github.com/acme/widgets/pull/4']])
})
