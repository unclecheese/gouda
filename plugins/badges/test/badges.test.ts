import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { Badge, BadgeActionResult, BadgeState, ProjectBadges } from '../src/contract.ts'
import { badgesPlugin } from '../src/server/plugin.ts'

let svc: TestService | undefined
let site: Server | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
  await new Promise((resolve) => (site ? site.close(resolve) : resolve(null)))
  site = undefined
})

/** A service with badges, and acme/widgets with its first worktree on pull request #7. */
async function setup() {
  let ctx!: ServiceContext
  svc = await bootService({
    plugins: [badgesPlugin({ timeouts: { commandMs: 5_000, answerMs: 1_000, actionMs: 5_000 } }), { id: 'grab', init: (c) => void (ctx = c) }],
    env: { ...process.env, SHELL: '/bin/sh' },
  })
  const repo = await initRepo()
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
  const project = await addProject(svc, repo)
  const [first] = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  const worktree = ctx.worktrees.update(first!.id, { prNumber: 7 })
  return { project, worktree }
}

/** A site at 127.0.0.1 answering each path with its status, and anything else with 404. */
async function serve(statuses: Record<string, number>) {
  site = createServer((req, res) => res.writeHead(statuses[req.url ?? ''] ?? 404).end('hi'))
  await new Promise<void>((resolve) => site!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(site.address() as AddressInfo).port}`
}

const badge = (extra: Partial<Badge>): Partial<Badge> => ({ label: 'Review app', shows: 'pr', linkKind: 'none', check: 'none', actions: [], ...extra })

async function save(project: Project, ...badges: Partial<Badge>[]) {
  const res = await svc!.put(`/v1/projects/${project.id}/badges`, { badges })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return (res.body as ProjectBadges).badges
}

const state = async (worktree: Worktree, saved: Badge) => (await svc!.get(`/v1/worktrees/${worktree.id}/badges/${saved.id}/state`)).body as BadgeState
const act = async (worktree: Worktree, saved: Badge, index = 0) =>
  (await svc!.post(`/v1/worktrees/${worktree.id}/badges/${saved.id}/actions/${saved.actions[index]!.id}`)).body as BadgeActionResult

test('a project’s badges are saved in order, given ids, and announced', async () => {
  const { project } = await setup()
  expect((await svc!.get(`/v1/projects/${project.id}/badges`)).body).toEqual({ badges: [] })
  const events = await svc!.events()

  const saved = await save(project, badge({ label: '  Review app ', actions: [{ label: 'Restart', command: 'heroku ps:restart' } as never] }), badge({ label: 'Docs', shows: 'all', linkKind: 'url', link: 'https://docs.test' }))

  expect(saved).toEqual([
    { id: expect.stringMatching(/^[a-z0-9-]+$/), label: 'Review app', shows: 'pr', linkKind: 'none', link: '', check: 'none', checkCommand: '', actions: [{ id: expect.any(String), label: 'Restart', command: 'heroku ps:restart' }] },
    expect.objectContaining({ label: 'Docs', shows: 'all', linkKind: 'url', link: 'https://docs.test' }),
  ])
  expect((await events.next((m) => m.channel === 'badges:changed')).payload).toEqual({ projectId: project.id })
  events.close()
  expect((await svc!.get(`/v1/projects/${project.id}/badges`)).body).toEqual({ badges: saved })
  expect(await save(project, saved[0]!)).toEqual([saved[0]])
})

test('a badge it couldn’t use is refused, and leaves what was saved', async () => {
  const { project } = await setup()
  const saved = await save(project, badge({}))
  for (const bad of [
    badge({ label: ' ' }),
    badge({ shows: 'some' as never }),
    badge({ linkKind: 'url', link: 'file:///etc/passwd' }),
    badge({ linkKind: 'command', link: '' }),
    badge({ check: 'link' }),
    badge({ check: 'command', checkCommand: '' }),
    badge({ actions: [{ label: 'Restart', command: ' ' } as never] }),
    badge({ actions: [{ label: '', command: 'x' } as never] }),
    badge({ link: 'x'.repeat(4001), linkKind: 'command' }),
  ]) {
    const res = await svc!.put(`/v1/projects/${project.id}/badges`, { badges: [bad] })
    expect(res.status, JSON.stringify(bad)).toBe(400)
  }
  expect((await svc!.put(`/v1/projects/${project.id}/badges`, { badges: [saved[0], saved[0]] })).status).toBe(400)
  expect((await svc!.put(`/v1/projects/${project.id}/badges`, [])).status).toBe(400)
  expect((await svc!.get(`/v1/projects/${project.id}/badges`)).body).toEqual({ badges: saved })
})

test('a badge links to its URL with the worktree’s values in, and is up while the link answers below 400', async () => {
  const { project, worktree } = await setup()
  const base = await serve({ '/pr-7': 200, '/pr-7/moved': 302, '/pr-7/down': 503 })
  const [up, moved, down, gone] = await save(
    project,
    badge({ label: 'Up', linkKind: 'url', link: `${base}/pr-{pr_number}`, check: 'link' }),
    badge({ label: 'Moved', linkKind: 'url', link: `${base}/pr-{pr_number}/moved`, check: 'link' }),
    badge({ label: 'Down', linkKind: 'url', link: `${base}/pr-{pr_number}/down`, check: 'link' }),
    badge({ label: 'Gone', linkKind: 'url', link: 'http://127.0.0.1:9/', check: 'link' }),
  )

  expect(await state(worktree, up!)).toEqual({ url: `${base}/pr-7`, up: true, detail: 'It answered 200.' })
  expect(await state(worktree, moved!)).toEqual({ url: `${base}/pr-7/moved`, up: true, detail: 'It answered 302.' })
  expect(await state(worktree, down!)).toEqual({ url: `${base}/pr-7/down`, up: false, detail: 'It answered 503.' })
  expect(await state(worktree, gone!)).toEqual({ url: 'http://127.0.0.1:9/', up: false, detail: expect.stringMatching(/^It couldn’t be reached: /) })
})

test('a link command’s first URL is the link, and a check command is up when it exits 0', async () => {
  const { project, worktree } = await setup()
  const [found, missing, checked] = await save(
    project,
    badge({ label: 'Found', linkKind: 'command', link: 'echo "Open Review App: https://app-pr-$GOUDA_PR_NUMBER.test/, from {pr_url}"' }),
    badge({ label: 'Missing', linkKind: 'command', link: 'echo nothing yet', check: 'link' }),
    badge({ label: 'Checked', linkKind: 'url', link: 'https://app-{branch}.test', check: 'command', checkCommand: 'test "$GOUDA_URL" = "{url}" && echo "dynos up" || { echo "web crashed" >&2; exit 3; }' }),
  )

  expect(await state(worktree, found!)).toEqual({ url: 'https://app-pr-7.test/', up: null, detail: null })
  expect(await state(worktree, missing!)).toEqual({ url: null, up: false, detail: 'The link command printed no http or https URL.' })
  expect(await state(worktree, checked!)).toEqual({ url: `https://app-${worktree.branch}.test`, up: true, detail: 'dynos up' })

  const [failing] = await save(project, { ...checked!, checkCommand: 'echo "web crashed" >&2; exit 3' })
  expect(await state(worktree, failing!)).toEqual({ url: `https://app-${worktree.branch}.test`, up: false, detail: 'The check exited with code 3. web crashed' })
})

test('an action runs in the worktree with the link, and says why it failed', async () => {
  const { project, worktree } = await setup()
  const [saved] = await save(project, badge({
    linkKind: 'url',
    link: 'https://app-pr-{pr_number}.test',
    actions: [
      { label: 'Restart', command: 'echo "{url} $GOUDA_URL" > restarted.txt' } as never,
      { label: 'Recreate', command: 'echo "no such app" >&2; exit 2' } as never,
    ],
  }))

  expect(await act(worktree, saved!)).toEqual({ ok: true, error: null })
  const { readFileSync } = await import('node:fs')
  expect(readFileSync(`${worktree.path}/restarted.txt`, 'utf8')).toBe('https://app-pr-7.test https://app-pr-7.test\n')
  expect(await act(worktree, saved!, 1)).toEqual({ ok: false, error: 'Review app: Recreate exited with code 2. no such app' })

  expect((await svc!.post(`/v1/worktrees/${worktree.id}/badges/${saved!.id}/actions/nope`)).status).toBe(404)
  expect((await svc!.get(`/v1/worktrees/${worktree.id}/badges/nope/state`)).status).toBe(404)
})
