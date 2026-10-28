import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { DEFAULT_ISSUE_DETECTION, type SourceConnection, type SourceLink } from '@gouda/plugin-sources/contract.ts'
import { openSourcesDatabase } from '@gouda/plugin-sources/server/db.ts'
import { LinkStore } from '@gouda/plugin-sources/server/links.ts'
import { refsIn } from '../src/server/issues.ts'
import { bootLinear, connectLinear, linearProject, mapScopes } from './support.ts'
import { stubIssue } from './stub-linear.ts'

let booted: Awaited<ReturnType<typeof bootLinear>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

const ISSUES = [
  stubIssue({ identifier: 'ENG-42', title: 'Fix login' }),
  stubIssue({ identifier: 'ENG-7', title: 'Tidy footer' }),
  stubIssue({ identifier: 'ENG-8', title: 'Trim header' }),
  stubIssue({ identifier: 'OPS-1', title: 'Rotate keys' }),
]

async function boot(options: Parameters<typeof bootLinear>[0] = {}): Promise<{ conn: SourceConnection; project: Project }> {
  booted = await bootLinear(options)
  booted.linear.state.workspaces.set('lin_api_acme', { teams: [{ id: 't-eng', name: 'Engineering' }, { id: 't-ops', name: 'Ops' }], projects: [], issues: ISSUES })
  return { conn: await connectLinear(booted.svc), project: await linearProject(booted.svc) }
}

const linksOf = async (worktree: Worktree) => ((await booted!.svc.get(`/v1/worktrees/${worktree.id}/links`)).body as SourceLink[]).map((link) => link.identifier)
const linkedTo = (worktree: Worktree, identifiers: string[]) => waitFor(async () => {
  const now = await linksOf(worktree)
  return now.join() === identifiers.join() ? now : null
})

test('a worktree on a branch naming an issue in the project’s teams is linked to it, once, so unlinking sticks', async () => {
  const { conn, project } = await boot()
  await mapScopes(booted!.svc, project, conn, ['team:t-eng'])
  const events = await booted!.svc.events()

  const login = await createWorktree(booted!.svc, project, { name: 'login', branch: 'ada/eng-42-fix-login' })
  const ops = await createWorktree(booted!.svc, project, { name: 'keys', branch: 'ada/ops-1-rotate-keys' })
  await linkedTo(login, ['ENG-42'])
  expect((await events.next((m) => m.channel === 'sources:links')).payload).toMatchObject({ worktreeId: login.id, links: [{ identifier: 'ENG-42', title: 'Fix login' }] })
  events.close()

  await booted!.svc.del(`/v1/worktrees/${login.id}/links?provider=linear&connection=${conn.id}&identifier=ENG-42`)
  const footer = await createWorktree(booted!.svc, project, { name: 'footer', branch: 'ada/eng-7-tidy-footer' })
  await linkedTo(footer, ['ENG-7'])
  expect(await linksOf(login)).toEqual([])
  expect(await linksOf(ops)).toEqual([])
})

test('worktrees already on such branches are linked once the project maps its sources', async () => {
  const { conn, project } = await boot()
  const header = await createWorktree(booted!.svc, project, { name: 'header', branch: 'ada/eng-8-trim-header' })
  expect(await linksOf(header)).toEqual([])

  await mapScopes(booted!.svc, project, conn, ['team:t-eng'])
  await linkedTo(header, ['ENG-8'])
})

test('a branch’s identifiers are its team keys and numbers, wherever they sit in it', () => {
  expect(refsIn('ada/eng-42-fix-login')).toEqual(['ENG-42'])
  expect(refsIn('felipe/pro2-453-ux-improvement-when-5982')).toEqual(['PRO2-453', 'WHEN-5982'])
  expect(refsIn('fix/ENG-007')).toEqual(['ENG-7'])
  expect(refsIn('aaron/e2e-perf-check')).toEqual([])
  expect(refsIn('eng-42x')).toEqual([])
})

type PullText = { title: string; body: string | null }

test('by default a worktree’s branch and its pull request’s title are looked in for each source’s own identifiers, and its description isn’t', async () => {
  const pulls = new Map<string, PullText>()
  const { conn, project } = await boot({ pullOf: (id) => pulls.get(id) ?? null })
  const svc = booted!.svc
  expect((await svc.get(`/v1/projects/${project.id}/sources/detection`)).body).toEqual(DEFAULT_ISSUE_DETECTION)
  const header = await createWorktree(svc, project, { name: 'header', branch: 'ada/header' })
  pulls.set(header.id, { title: 'ENG-8: Trim header', body: 'Fixes ENG-7' })

  await mapScopes(svc, project, conn, ['team:t-eng'])

  await linkedTo(header, ['ENG-8'])
  expect((await svc.get('/v1/sources/projects')).body).toEqual([project.id])
})

test('a project’s own pattern finds issues where it’s told to look, and a pull request read again is looked at again', async () => {
  const pulls = new Map<string, PullText>()
  const { conn, project } = await boot({ pullOf: (id) => pulls.get(id) ?? null, pullChannels: ['test:pulls'] })
  const svc = booted!.svc
  const login = await createWorktree(svc, project, { name: 'login', branch: 'ada/eng-8-login' })
  const footer = await createWorktree(svc, project, { name: 'footer', branch: 'ada/footer' })
  pulls.set(login.id, { title: 'Fix login', body: 'Completes ENG-42.\n\nSee also ENG-7.' })
  pulls.set(footer.id, { title: 'Tidy footer', body: 'Mentions ENG-7 in passing.' })
  const detection = { pattern: 'completes ([a-z]+-\\d+)', branch: false, title: true, description: true }
  expect((await svc.put(`/v1/projects/${project.id}/sources/detection`, detection)).body).toEqual(detection)

  await mapScopes(svc, project, conn, ['team:t-eng'])
  await linkedTo(login, ['ENG-42'])

  pulls.set(footer.id, { title: 'Tidy footer', body: 'Completes eng-7' })
  svc.service.ctx.events.publish('test:pulls', {})
  await linkedTo(footer, ['ENG-7'])
  expect(await linksOf(login)).toEqual(['ENG-42'])
})

test('a pattern that isn’t a regular expression is refused', async () => {
  const { project } = await boot()
  const res = await booted!.svc.put(`/v1/projects/${project.id}/sources/detection`, { pattern: '([a-z]+', branch: true, title: false, description: false })
  expect(res.status).toBe(400)
  expect(res.body).toMatchObject({ error: 'invalid_pattern' })
})

test('branches looked at once carry over as the issues they name, so an issue unlinked before stays unlinked', () => {
  const db = openSourcesDatabase(mkdtempSync(join(tmpdir(), 'gouda-sources-')))
  const links = new LinkStore(db)
  db.run('INSERT INTO branch_checks (worktree_id, branch) VALUES (?, ?)', 'w1', 'ada/eng-42-fix-login')

  links.carryBranchChecks((branch) => refsIn(branch).map((identifier) => ({ provider: 'linear', identifier })))

  expect(links.checked('w1', 'linear', 'ENG-42')).toBe(true)
  expect(links.checked('w1', 'linear', 'ENG-7')).toBe(false)
  expect(db.all('SELECT * FROM branch_checks')).toEqual([])
  db.close()
})
