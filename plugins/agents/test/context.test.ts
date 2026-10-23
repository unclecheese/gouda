import { mkdtemp } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import type { ContextItem, WorktreeContext } from '../src/contract/context.ts'
import type { AgentEvent } from '../src/contract/events.ts'
import type { ContextSection } from '../src/server/context.ts'
import { bootWithAgents, callTool, newSession, primaryWorktree, prompt, sessionStarts, transcript, turn, waitForState } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(sections: ContextSection[], options: { dataDir?: string; agentState?: string } = {}) {
  const { svc, agentState } = await bootWithAgents({ ...options, sections })
  running.push(svc)
  return { svc, agentState }
}

const lines = (heading: string) => (items: ContextItem[]) =>
  items.length ? [`## ${heading}`, ...items.map((item) => `- ${item.label}${item.body ? `: ${item.body}` : ''}`)].join('\n') : ''

const section = (id: string, extra: Partial<ContextSection> = {}): ContextSection => ({
  id,
  label: id[0]!.toUpperCase() + id.slice(1),
  order: 10,
  defaultIncluded: true,
  budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
  items: () => [{ id: `${id}-1`, kind: 'thing', label: `${id} one` }],
  format: lines(id),
  ...extra,
})

const contextOf = async (svc: TestService, worktree: Worktree, query = '') => {
  const res = await svc.get(`/v1/worktrees/${worktree.id}/context${query}`)
  expect(res.status).toBe(200)
  return res.body as WorktreeContext
}

const heading = (worktree: Worktree) => `# Worktree: ${worktree.name} (repo · ${worktree.branch})`

const select = async (svc: TestService, worktree: Worktree, selection: Record<string, boolean>) => {
  const res = await svc.put(`/v1/worktrees/${worktree.id}/context/selection`, selection)
  expect(res.status).toBe(200)
  return res.body as WorktreeContext
}

test('the default sections reach Claude as a system prompt append when a session starts', async () => {
  const seen: string[] = []
  const { svc, agentState } = await boot([
    section('notes', {
      order: 30,
      items: (worktree) => {
        seen.push(worktree.id)
        return [{ id: 'n', kind: 'plan', label: 'Plan', body: 'Read it' }]
      },
    }),
    section('pr', { order: 10, defaultIncluded: false }),
    section('docs', { order: 20 }),
  ])
  const worktree = await primaryWorktree(svc)
  await turn(svc, (await newSession(svc, worktree)).id, 'echo hi')
  expect(sessionStarts(agentState).map((start) => [start.method, start.meta?.systemPrompt])).toEqual([
    ['new', { append: `${heading(worktree)}\n\n## docs\n- docs one\n\n## notes\n- Plan: Read it` }],
  ])
  expect(seen).toEqual([worktree.id])
})

test('a resumed session gets the sections again', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-context-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  let label = 'before'
  const notes = () => section('notes', { items: () => [{ id: 'n', kind: 'plan', label }] })
  const first = await boot([notes()], { dataDir, agentState })
  const worktree = await primaryWorktree(first.svc)
  const session = await newSession(first.svc, worktree)
  await turn(first.svc, session.id, 'echo hi')
  await first.svc.service.close()

  label = 'after'
  const second = await boot([notes()], { dataDir, agentState })
  await turn(second.svc, session.id, 'echo again')
  expect(sessionStarts(agentState).map((start) => [start.method, start.meta?.systemPrompt?.append])).toEqual([
    ['new', `${heading(worktree)}\n\n## notes\n- before`],
    ['load', `${heading(worktree)}\n\n## notes\n- after`],
  ])
})

test('with nothing to say, a session starts without an append', async () => {
  const { svc, agentState } = await boot([
    section('empty', { items: () => [] }),
    section('broken', {
      items: () => {
        throw new Error('provider broke')
      },
    }),
    section('off', { defaultIncluded: false }),
  ])
  const session = await newSession(svc, await primaryWorktree(svc))
  await waitFor(async () => sessionStarts(agentState).length === 1)
  await turn(svc, session.id, 'echo hi')
  expect(sessionStarts(agentState).map((start) => start.meta?.systemPrompt)).toEqual([undefined])
})

test('the context route reports every section, what it would add, and the block of the included ones', async () => {
  const note: ContextItem = {
    id: 'n', kind: 'plan', label: 'Plan', body: 'Read it', jump: { tool: 'context', label: 'Edit note', id: 'plan' },
  }
  const { svc } = await boot([
    section('notes', { label: 'Notes', order: 30, items: async () => [note] }),
    section('pr', { label: 'Pull request', order: 10, defaultIncluded: false }),
  ])
  const worktree = await primaryWorktree(svc)
  expect(await contextOf(svc, worktree)).toEqual({
    worktree: { id: worktree.id, name: worktree.name, repo: 'repo', branch: worktree.branch },
    sections: [
      {
        id: 'pr', label: 'Pull request', defaultIncluded: false, included: false,
        budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
        items: [{ id: 'pr-1', kind: 'thing', label: 'pr one' }], compact: '## pr\n- pr one', omitted: 0, leftOut: [],
      },
      {
        id: 'notes', label: 'Notes', defaultIncluded: true, included: true,
        budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
        items: [note], compact: '## notes\n- Plan: Read it', omitted: 0, leftOut: [],
      },
    ],
    block: `${heading(worktree)}\n\n## notes\n- Plan: Read it`,
  })
})

test('include picks the sections in the block, and a section reads the same either way', async () => {
  const { svc } = await boot([section('a', { order: 1 }), section('b', { order: 2, defaultIncluded: false })])
  const worktree = await primaryWorktree(svc)
  const all = await contextOf(svc, worktree, '?include=*')
  const onlyB = await contextOf(svc, worktree, '?include=b')
  expect(all.sections.map((s) => s.included)).toEqual([true, true])
  expect(all.block).toBe(`${heading(worktree)}\n\n## a\n- a one\n\n## b\n- b one`)
  expect(onlyB.sections.map((s) => s.included)).toEqual([false, true])
  expect(onlyB.block).toBe(`${heading(worktree)}\n\n## b\n- b one`)
  expect(onlyB.sections.map((s) => s.compact)).toEqual(all.sections.map((s) => s.compact))
  expect((await contextOf(svc, worktree, '?include=')).block).toBe(`${heading(worktree)}\n\n## a\n- a one`)
})

test('budgets cap the items, trim each body and detail to its bytes, or keep only the labels', async () => {
  const many = (n: number, body: string): ContextItem[] =>
    Array.from({ length: n }, (_, i) => ({ id: `${i}`, kind: 'k', label: `item ${i}`, body, details: [body] }))
  const { svc } = await boot([
    section('tail', { order: 1, budget: { maxItems: 2, maxBytesPerItem: 10, overflow: 'truncate-tail' }, items: () => many(3, 'é'.repeat(10)) }),
    section('marker', { order: 2, budget: { maxItems: 1, overflow: 'omit-with-marker' }, items: () => many(4, 'kept whole') }),
    section('index', { order: 3, budget: { maxItems: 5, overflow: 'index-only' }, items: () => many(2, 'dropped') }),
  ])
  const [tail, marker, index] = (await contextOf(svc, await primaryWorktree(svc), '?include=*')).sections
  expect(tail!.omitted).toBe(1)
  expect(tail!.items.map((item) => [item.body, item.details])).toEqual([['ééé…', ['ééé…']], ['ééé…', ['ééé…']]])
  expect(tail!.compact).toBe('## tail\n- item 0: ééé…\n- item 1: ééé…')
  expect(marker!.omitted).toBe(3)
  expect(marker!.compact).toBe('## marker\n- item 0: kept whole\n- … 3 more omitted')
  expect(index!.items.map((item) => [item.body, item.details])).toEqual([[undefined, undefined], [undefined, undefined]])
  expect(index!.compact).toBe('## index\n- item 0\n- item 1')
})

test('a section that throws is absent with its reason, and the others still render', async () => {
  const { svc } = await boot([
    section('broken', {
      order: 1,
      items: async () => {
        throw new Error('The mirror is offline.')
      },
    }),
    section('fine', { order: 2 }),
  ])
  const worktree = await primaryWorktree(svc)
  const context = await contextOf(svc, worktree)
  expect(context.sections[0]).toMatchObject({ id: 'broken', items: [], compact: '', omitted: 0, absent: { reason: 'The mirror is offline.' } })
  expect(context.block).toBe(`${heading(worktree)}\n\n## fine\n- fine one`)
})

test('the block is capped at 512 KiB', async () => {
  const big = (id: string, order: number) =>
    section(id, { order, budget: { overflow: 'truncate-tail' }, items: () => [{ id, kind: 'k', label: id, body: 'x'.repeat(300 * 1024) }] })
  const { svc } = await boot([big('a', 1), big('b', 2)])
  const context = await contextOf(svc, await primaryWorktree(svc))
  expect(new TextEncoder().encode(context.block).byteLength).toBe(512 * 1024)
  expect(context.block.endsWith('x…')).toBe(true)
  expect(context.sections.map((s) => s.compact.length)).toEqual([300 * 1024 + 10, 300 * 1024 + 10])
})

test('two sections with one id are refused', async () => {
  await expect(boot([section('a'), section('a')])).rejects.toThrow(/'a'/)
})

test('a selection is kept per worktree across restarts, and the context reports it', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-context-'))
  const sections = () => [section('notes', { order: 30 }), section('pr', { order: 10, defaultIncluded: false })]
  const first = await boot(sections(), { dataDir })
  const worktree = await primaryWorktree(first.svc)
  const answer = await select(first.svc, worktree, { pr: true, notes: false })
  expect(answer.sections.map((s) => [s.id, s.included])).toEqual([['pr', true], ['notes', false]])
  expect(answer.block).toBe(`${heading(worktree)}\n\n## pr\n- pr one`)
  await first.svc.service.close()

  const second = await boot(sections(), { dataDir })
  const context = await contextOf(second.svc, worktree)
  expect(context.sections.map((s) => [s.id, s.included])).toEqual([['pr', true], ['notes', false]])
  expect(context.block).toBe(`${heading(worktree)}\n\n## pr\n- pr one`)
})

test('a toggle stores every section, so a later change to a default leaves the worktree as it was curated', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-context-'))
  const first = await boot([section('a', { order: 1 }), section('b', { order: 2, defaultIncluded: false })], { dataDir })
  const worktree = await primaryWorktree(first.svc)
  await select(first.svc, worktree, { b: true })
  await first.svc.service.close()

  const second = await boot([section('a', { order: 1, defaultIncluded: false }), section('b', { order: 2 }), section('c', { order: 3 })], { dataDir })
  const context = await contextOf(second.svc, worktree)
  expect(context.sections.map((s) => [s.id, s.included])).toEqual([['a', true], ['b', true], ['c', true]])
})

test('a worktree can leave one item of a section out: it is still listed, but adds nothing, and ticking it brings it back', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-context-'))
  const notes = () => section('notes', { items: () => [{ id: 'a', kind: 'scratch', label: 'A', body: 'one' }, { id: 'b', kind: 'scratch', label: 'B', body: 'two' }] })
  const first = await boot([notes()], { dataDir })
  const worktree = await primaryWorktree(first.svc)

  const left = await select(first.svc, worktree, { 'notes/a': false })
  expect(left.sections[0]).toMatchObject({ included: true, leftOut: ['a'], items: [{ id: 'a' }, { id: 'b' }] })
  expect(left.block).toBe(`${heading(worktree)}\n\n## notes\n- B: two`)
  await first.svc.service.close()

  const second = await boot([notes()], { dataDir })
  expect((await contextOf(second.svc, worktree)).sections[0]!.leftOut).toEqual(['a'])
  await select(second.svc, worktree, { notes: true })
  expect((await contextOf(second.svc, worktree)).sections[0]!.leftOut).toEqual(['a'])
  const back = await select(second.svc, worktree, { 'notes/a': true })
  expect(back.sections[0]!.leftOut).toEqual([])
  expect(back.block).toBe(`${heading(worktree)}\n\n## notes\n- A: one\n- B: two`)
})

test('an untouched worktree follows the defaults', async () => {
  const { svc } = await boot([section('a', { order: 1 }), section('b', { order: 2, defaultIncluded: false })])
  const project = await addProject(svc, await initRepo())
  const [primary] = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  const feature = await createWorktree(svc, project, { name: 'feature' })
  await select(svc, primary!, { a: false, b: true })
  expect((await contextOf(svc, feature)).sections.map((s) => s.included)).toEqual([true, false])
})

test('a selection must map section ids to true or false', async () => {
  const { svc } = await boot([section('a')])
  const worktree = await primaryWorktree(svc)
  expect((await svc.put(`/v1/worktrees/${worktree.id}/context/selection`, { a: 'yes' })).status).toBe(400)
  expect((await svc.put(`/v1/worktrees/${worktree.id}/context/selection`, [true])).status).toBe(400)
  expect((await svc.put('/v1/worktrees/nope/context/selection', { a: true })).status).toBe(404)
  expect((await contextOf(svc, worktree)).sections[0]!.included).toBe(true)
})

test('a session starts and resumes with exactly the selected sections', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-context-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const sections = () => [section('notes', { order: 30 }), section('pr', { order: 10, defaultIncluded: false }), section('docs', { order: 20 })]
  const first = await boot(sections(), { dataDir, agentState })
  const worktree = await primaryWorktree(first.svc)
  await select(first.svc, worktree, { pr: true, notes: false })
  const session = await newSession(first.svc, worktree)
  await turn(first.svc, session.id, 'echo hi')
  await select(first.svc, worktree, { docs: false })
  await first.svc.service.close()

  const second = await boot(sections(), { dataDir, agentState })
  await turn(second.svc, session.id, 'echo again')
  expect(sessionStarts(agentState).map((start) => [start.method, start.meta?.systemPrompt?.append])).toEqual([
    ['new', `${heading(worktree)}\n\n## pr\n- pr one\n\n## docs\n- docs one`],
    ['load', `${heading(worktree)}\n\n## pr\n- pr one`],
  ])
})

test('deleting a worktree forgets its selection', async () => {
  const { svc } = await boot([section('a')])
  const project = await addProject(svc, await initRepo())
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const [primary] = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]).filter((w) => w.isPrimary)
  await select(svc, feature, { a: false })
  await select(svc, primary!, { a: false })
  await svc.post(`/v1/worktrees/${feature.id}/archive`)
  expect((await svc.del(`/v1/worktrees/${feature.id}`)).status).toBe(204)
  await svc.service.close()

  const db = new DatabaseSync(join(svc.dataDir, 'agents.sqlite'), { readOnly: true })
  expect(db.prepare('SELECT worktree_id FROM context_selection').all().map((row) => row.worktree_id)).toEqual([primary!.id])
  db.close()
})

const TRAILER = 'Use the above only for reference — do not take any action based on it yet. Wait for the user to give you direction in their next message.'

const sendContext = async (svc: TestService, sessionId: string) => svc.post(`/v1/sessions/${sessionId}/context`)

const contextReplies = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { type: 'assistant_message' }> => e.type === 'assistant_message' && e.text.startsWith('unknown: # Worktree:'))

test('sending context to an idle session prompts it with the block and a trailer, and says which sections went', async () => {
  const { svc } = await boot([section('notes'), section('pr', { defaultIncluded: false }), section('empty', { items: () => [] })])
  const worktree = await primaryWorktree(svc)
  const session = await newSession(svc, worktree)
  const res = await sendContext(svc, session.id)
  expect(res).toEqual({ status: 200, body: { queued: false, sections: { notes: '## notes\n- notes one' } } })
  await waitFor(async () => contextReplies(await transcript(svc, session.id)).length === 1)
  const text = `${heading(worktree)}\n\n## notes\n- notes one\n\n${TRAILER}`
  const events = await transcript(svc, session.id)
  expect(events).toContainEqual({ type: 'user_message', text })
  expect(contextReplies(events)[0]!.text).toBe(`unknown: ${text}`)
})

test('context sent while Claude is mid-turn is queued and delivered when the turn ends', async () => {
  const { svc } = await boot([section('notes')])
  const worktree = await primaryWorktree(svc)
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, 'permission')
  await waitForState(svc, session.id, 'needs_input')
  expect(await sendContext(svc, session.id)).toEqual({ status: 200, body: { queued: true, sections: { notes: '## notes\n- notes one' } } })
  expect((await transcript(svc, session.id)).filter((e) => e.type === 'user_message')).toHaveLength(1)

  const request = (await transcript(svc, session.id)).find((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request')!
  await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })
  await waitFor(async () => contextReplies(await transcript(svc, session.id)).length === 1)
  const events = await transcript(svc, session.id)
  const chose = events.findIndex((e) => e.type === 'assistant_message' && e.text === 'chose allow')
  const delivered = events.findIndex((e) => e.type === 'user_message' && e.text.startsWith('# Worktree:'))
  expect(chose).toBeGreaterThan(-1)
  expect(delivered).toBeGreaterThan(chose)
  await waitForState(svc, session.id, 'idle')
})

test('interrupting a turn drops the context queued behind it', async () => {
  const { svc } = await boot([section('notes')])
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  expect((await sendContext(svc, session.id)).body).toMatchObject({ queued: true })
  await svc.post(`/v1/sessions/${session.id}/cancel`)
  await waitFor(async () => (await transcript(svc, session.id)).some((e) => e.type === 'turn_completed'))
  await waitForState(svc, session.id, 'idle')
  await turn(svc, session.id, 'echo after')
  expect((await transcript(svc, session.id)).filter((e) => e.type === 'user_message').map((e) => (e as { text: string }).text)).toEqual(['wait', 'echo after'])
})

test('a turn that fails drops the context queued behind it', async () => {
  const { svc } = await boot([section('notes')])
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'doomed')
  await waitForState(svc, session.id, 'needs_input')
  expect((await sendContext(svc, session.id)).body).toMatchObject({ queued: true })
  const request = (await transcript(svc, session.id)).find((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request')!
  await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })
  await waitForState(svc, session.id, 'error')
  await turn(svc, session.id, 'echo after')
  expect((await transcript(svc, session.id)).filter((e) => e.type === 'user_message').map((e) => (e as { text: string }).text)).toEqual(['doomed', 'echo after'])
})

test('sending with nothing selected, to a closed session or to no session is refused', async () => {
  const { svc } = await boot([section('notes', { defaultIncluded: false })])
  const worktree = await primaryWorktree(svc)
  const session = await newSession(svc, worktree)
  expect(await sendContext(svc, session.id)).toEqual({ status: 400, body: { error: 'nothing_selected', message: 'Nothing selected.' } })
  await select(svc, worktree, { notes: true })
  await svc.post(`/v1/sessions/${session.id}/close`)
  expect((await sendContext(svc, session.id)).status).toBe(409)
  expect((await sendContext(svc, 'nope')).status).toBe(404)
})

test('worktree_context gives Claude the block the Context panel sends, or only the sections it names', async () => {
  const { svc } = await boot([section('notes', { order: 30 }), section('pr', { order: 10, defaultIncluded: false }), section('docs', { order: 20 })])
  const worktree = await primaryWorktree(svc)
  await select(svc, worktree, { docs: false })
  const session = await newSession(svc, worktree)

  const all = await callTool(svc, session.id, 'worktree_context')
  expect(all).toMatchObject({ status: 'completed', title: 'Read worktree context', output: (await contextOf(svc, worktree)).block })
  expect(all.output).toBe(`${heading(worktree)}\n\n## notes\n- notes one`)

  const some = await callTool(svc, session.id, 'worktree_context', { sections: ['pr', 'docs'] })
  expect(some).toMatchObject({ status: 'completed', title: 'Read context pr, docs', output: `${heading(worktree)}\n\n## pr\n- pr one\n\n## docs\n- docs one` })
})

test('worktree_context names the sections there are when asked for one that isn’t, and says when the block is empty', async () => {
  const { svc } = await boot([section('notes', { defaultIncluded: false }), section('pr', { order: 1 })])
  const worktree = await primaryWorktree(svc)
  await select(svc, worktree, { pr: false })
  const session = await newSession(svc, worktree)

  expect(await callTool(svc, session.id, 'worktree_context', { sections: ['pr', 'issues'] })).toMatchObject({
    status: 'failed', output: 'There’s no context section named issues. The sections are pr and notes.',
  })
  expect(await callTool(svc, session.id, 'worktree_context')).toMatchObject({ status: 'completed', output: 'Nothing is included in the Context block.' })
})
