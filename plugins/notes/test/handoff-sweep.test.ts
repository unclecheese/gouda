import { utimesSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { NoteSummary } from '../src/contract/notes.ts'
import { notesPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

test('a handoff note set aside for long enough is swept away, and nothing else is', async () => {
  const notes = notesPlugin({ handoffsKeptMs: 60_000, sweepEveryMs: 50 })
  svc = await bootService({ plugins: [notes] })
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const handoff = (slug: string) => notes.append(worktree.id, slug, `## ${slug}\ndone`, { author: 'workflow', kind: 'handoff' })
  await handoff('stale')
  await handoff('recent')
  await handoff('live')
  await notes.append(worktree.id, 'kept', 'mine', { author: 'user' })
  for (const slug of ['stale', 'recent', 'kept']) await notes.setIncluded(worktree.id, slug, false)
  const old = new Date(Date.now() - 120_000)
  for (const slug of ['stale', 'kept']) utimesSync(join(svc.service.ctx.dataDir, 'notes', 'worktree', worktree.id, `${slug}.md`), old, old)

  const slugs = async () => ((await svc.get(`/v1/worktrees/${worktree.id}/notes`)).body as NoteSummary[]).map((note) => note.slug).sort()
  await waitFor(async () => !(await slugs()).includes('stale'))
  expect(await slugs()).toEqual(['kept', 'live', 'recent'])
})
