import { expect, test } from 'vitest'
import type { Project } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { WorkflowNotice } from '../src/contract.ts'
import { boot, flow, scripted } from './support.ts'

const notify = (title: string, body?: string) => `
[[steps]]
id = "tell"
name = "Tell me"
kind = "gouda:notify"
[steps.with]
title = "${title}"
${body === undefined ? '' : `body = "${body}"`}
`

test('a Notify step tells the app about the worktree, with its inputs and earlier steps filled in, and hands on what it said', async () => {
  const { svc, worktree, write, start, settled } = await boot()
  write('ping', `${flow('Ping', `[[inputs]]\nname = "pr"\n${scripted('a', 'say = "all green"')}${notify('Review ready for #${inputs.pr}', '${steps.a.output}')}`)}`)
  const events = await svc.events()
  const runId = await start('repo:ping', { pr: '42' })
  const notice = await events.next((m) => m.channel === 'workflows:notice' && (m.payload as WorkflowNotice).kind === 'notify')
  expect(notice.payload).toEqual({ worktreeId: worktree.id, runId, stepId: 'tell', kind: 'notify', title: 'Review ready for #42', message: 'all green' })
  events.close()

  const run = await settled(runId)
  expect(run.status).toBe('done')
  expect(run.steps.find((step) => step.stepId === 'tell')?.structured).toEqual({ title: 'Review ready for #42', body: 'all green' })
})

test('a Notify step without a title is caught before it runs, and one whose title comes out empty fails', async () => {
  const { svc, worktree, write, start, settled } = await boot()
  write('untitled', flow('Untitled', notify('')))
  const listing = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as { errors: Array<{ message: string }> }
  expect(listing.errors.map((error) => error.message)).toEqual(["step 'Tell me' needs title"])

  write('blank', flow('Blank', `[[inputs]]\nname = "title"\n${notify('${inputs.title}')}`))
  const run = await settled(await start('repo:blank', { title: '  ' }))
  expect(run).toMatchObject({ status: 'failed' })
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: 'This step has no title.' })
})

test('a Notify step can be about another of the project’s worktrees that it names, such as one an earlier step checked out, and fails on one that isn’t', async () => {
  const { svc, worktree, write, start, settled } = await boot()
  const project = ((await svc.get('/v1/projects')).body as Project[]).find((candidate) => candidate.id === worktree.projectId)!
  const review = await createWorktree(svc, project, { name: 'review' })
  write('elsewhere', flow('Elsewhere', `[[inputs]]\nname = "where"\n${notify('Checked out')}worktree = "\${inputs.where}"\n`))
  const events = await svc.events()
  const runId = await start('repo:elsewhere', { where: review.id })
  const notice = await events.next((m) => m.channel === 'workflows:notice' && (m.payload as WorkflowNotice).kind === 'notify')
  expect(notice.payload).toMatchObject({ worktreeId: review.id, runId, title: 'Checked out' })
  events.close()
  expect((await settled(runId)).status).toBe('done')

  const run = await settled(await start('repo:elsewhere', { where: 'nope' }))
  expect(run).toMatchObject({ status: 'failed' })
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: "'nope' isn't a worktree in this project." })
})
