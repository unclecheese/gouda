import { expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { SaveWorkflowDraft, WorkflowDraft, WorkflowSource } from '../src/contract.ts'
import { boot, flow, tempFolder } from './support.ts'

const REVIEW = flow('Review', '[[steps]]\nid = "read"\nprompt = "Read it"\n')
const MINE = flow('Review mine', '[[steps]]\nid = "read"\nprompt = "Read it twice"\n')

const files = (worktree: Worktree, layer: string, file: string) => `/v1/worktrees/${worktree.id}/workflow-files/${layer}/${file}`
const draftOf = (worktree: Worktree, layer: string, file: string) => `${files(worktree, layer, file)}/draft`

/** A draft of `MINE` over the file as `source` read it. */
const draftOver = (source: WorkflowSource, text = MINE): SaveWorkflowDraft => ({
  baseHash: source.hash,
  base: source.definition,
  definition: { formatVersion: 1, name: 'Review mine', steps: [{ id: 'read', name: 'read', kind: 'agent', prompt: 'Read it twice' }] },
  text,
  applied: text,
})

const read = async (svc: { get(path: string): Promise<{ status: number; body: unknown }> }, path: string) => {
  const res = await svc.get(path)
  expect(res.status).toBe(200)
  return res.body as WorkflowDraft | null
}

test('a draft is kept until it’s discarded, and survives a restart', async () => {
  const dataDir = tempFolder('gouda-drafts-')
  const first = await boot({ dataDir })
  first.write('review', REVIEW)
  const source = (await first.svc.get(files(first.worktree, 'repo', 'review'))).body as WorkflowSource
  const path = draftOf(first.worktree, 'repo', 'review')
  expect(await read(first.svc, path)).toBeNull()

  const put = await first.svc.put(path, draftOver(source))
  expect(put.status).toBe(200)
  expect(put.body).toMatchObject({ ...draftOver(source), updatedAt: expect.any(Number) })
  await first.svc.close()

  const second = await boot({ dataDir, home: first.home })
  const path2 = draftOf(first.worktree, 'repo', 'review')
  expect(await read(second.svc, path2)).toMatchObject(draftOver(source))
  expect((await second.svc.del(path2)).status).toBe(204)
  expect(await read(second.svc, path2)).toBeNull()
})

test('a repo workflow’s draft belongs to its worktree, and a personal one’s to every worktree', async () => {
  const { svc, worktree, write, home } = await boot()
  const project = ((await svc.get('/v1/projects')).body as Project[]).find((candidate) => candidate.id === worktree.projectId)!
  const feature = await createWorktree(svc, project, { name: 'feature' })
  write('review', REVIEW)
  write('review', REVIEW, feature.path)
  write('tidy', REVIEW, home)
  const repo = (await svc.get(files(worktree, 'repo', 'review'))).body as WorkflowSource
  const user = (await svc.get(files(worktree, 'user', 'tidy'))).body as WorkflowSource

  await svc.put(draftOf(worktree, 'repo', 'review'), draftOver(repo))
  await svc.put(draftOf(worktree, 'user', 'tidy'), draftOver(user))

  expect(await read(svc, draftOf(feature, 'repo', 'review'))).toBeNull()
  expect(await read(svc, draftOf(feature, 'user', 'tidy'))).toMatchObject(draftOver(user))
  expect(await read(svc, draftOf(worktree, 'repo', 'review'))).toMatchObject(draftOver(repo))
})

test('saving the file or deleting it drops its draft', async () => {
  const { svc, worktree, write } = await boot()
  write('review', REVIEW)
  write('lint', REVIEW)
  const review = (await svc.get(files(worktree, 'repo', 'review'))).body as WorkflowSource
  const lint = (await svc.get(files(worktree, 'repo', 'lint'))).body as WorkflowSource
  await svc.put(draftOf(worktree, 'repo', 'review'), draftOver(review))
  await svc.put(draftOf(worktree, 'repo', 'lint'), draftOver(lint))

  expect((await svc.put(files(worktree, 'repo', 'review'), { baseHash: review.hash, text: MINE })).status).toBe(200)
  expect(await read(svc, draftOf(worktree, 'repo', 'review'))).toBeNull()

  expect((await svc.del(files(worktree, 'repo', 'lint'))).status).toBe(204)
  expect(await read(svc, draftOf(worktree, 'repo', 'lint'))).toBeNull()
})

test('a refused save keeps the draft, and a draft that isn’t one is refused', async () => {
  const { svc, worktree, write } = await boot()
  write('review', REVIEW)
  const review = (await svc.get(files(worktree, 'repo', 'review'))).body as WorkflowSource
  const path = draftOf(worktree, 'repo', 'review')
  await svc.put(path, draftOver(review))

  expect((await svc.put(files(worktree, 'repo', 'review'), { baseHash: 'stale', text: MINE })).status).toBe(409)
  expect(await read(svc, path)).toMatchObject(draftOver(review))

  expect((await svc.put(path, { ...draftOver(review), text: 7 })).status).toBe(400)
  expect((await svc.put(path, { ...draftOver(review), baseHash: undefined })).status).toBe(400)
  expect((await svc.put(path, { ...draftOver(review), definition: 'nope' })).status).toBe(400)
  expect((await svc.put(draftOf(worktree, 'elsewhere', 'review'), draftOver(review))).status).toBe(400)
})

test('a draft keeps whether its edits may drop the file’s comments, and refuses anything but true or false', async () => {
  const { svc, worktree, write } = await boot()
  write('review', REVIEW)
  const source = (await svc.get(files(worktree, 'repo', 'review'))).body as WorkflowSource
  const path = draftOf(worktree, 'repo', 'review')

  await svc.put(path, draftOver(source))
  expect(await read(svc, path)).not.toHaveProperty('commentsAllowed')
  await svc.put(path, { ...draftOver(source), commentsAllowed: true })
  expect(await read(svc, path)).toMatchObject({ commentsAllowed: true })
  expect((await svc.put(path, { ...draftOver(source), commentsAllowed: 'yes' })).status).toBe(400)
})
