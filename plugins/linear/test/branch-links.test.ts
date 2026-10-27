import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { SourceConnection, SourceLink } from '@gouda/plugin-sources/contract.ts'
import { branchRefs } from '../src/server/issues.ts'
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

async function boot(): Promise<{ conn: SourceConnection; project: Project }> {
  booted = await bootLinear()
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
  expect(branchRefs('ada/eng-42-fix-login')).toEqual(['ENG-42'])
  expect(branchRefs('felipe/pro2-453-ux-improvement-when-5982')).toEqual(['PRO2-453', 'WHEN-5982'])
  expect(branchRefs('fix/ENG-007')).toEqual(['ENG-7'])
  expect(branchRefs('aaron/e2e-perf-check')).toEqual([])
  expect(branchRefs('eng-42x')).toEqual([])
})
