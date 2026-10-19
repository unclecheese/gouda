import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { ClaudeGenerator, ClaudeRequest } from '@gouda/server/claude.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { cleanTitle, titleable, titlePrompt, TITLE_SYSTEM_PROMPT } from '../src/server/titles.ts'
import type { QueuedPrompt } from '../src/contract/events.ts'
import { bootWithAgents, newSession, primaryWorktree, prompt, turn, waitForState } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const LONG = 'Make the sidebar remember which groups are collapsed'

const titleOf = async (svc: TestService, sessionId: string) =>
  ((await svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === sessionId)?.title

/** A generator that answers each request when told to, recording what it was asked. */
function scripted() {
  const asked: ClaudeRequest[] = []
  const answers: Array<{ resolve(text: string): void; reject(error: Error): void }> = []
  const generate: ClaudeGenerator = (request) => {
    asked.push(request)
    return new Promise((resolve, reject) => answers.push({
      resolve: (text) => resolve({ text, usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } }),
      reject,
    }))
  }
  return { generate, asked, answers }
}

test('a prompt of five words or more is worth titling', () => {
  expect(titleable('one two three four')).toBe(false)
  expect(titleable(' one\n two\tthree  four five ')).toBe(true)
})

test('a long prompt keeps its start and its end', () => {
  expect(titlePrompt('Fix it')).toBe('First user request:\nFix it')
  const asked = titlePrompt(`${'a'.repeat(8_000)}${'z'.repeat(2_100)}`)
  expect(asked).toContain('[middle omitted]')
  expect(asked.endsWith('z'.repeat(2_000))).toBe(true)
  expect(asked.length).toBe('First user request:\n'.length + 8_000)
})

test.each([
  ['Fix checkout persistence', 'Fix checkout persistence'],
  ['"Fix checkout persistence"', 'Fix checkout persistence'],
  ['```text\nFix checkout persistence\n```', 'Fix checkout persistence'],
  ['### Fix checkout persistence', 'Fix checkout persistence'],
  ['Title: Fix checkout persistence.', 'Fix checkout persistence'],
  ['1. Fix checkout persistence!', 'Fix checkout persistence'],
  ['\n\nFix checkout persistence\nExplanation follows', 'Fix checkout persistence'],
])('Claude answering %j gives the title %j', (answer, title) => {
  expect(cleanTitle(answer)).toBe(title)
})

test('a title is cut to eight words and 50 characters, and an empty answer gives none', () => {
  expect(cleanTitle('one two three four five six seven eight nine ten')).toBe('one two three four five six seven eight')
  expect(cleanTitle('pneumonoultramicroscopicsilicovolcanoconiosis-and-more')).toHaveLength(50)
  expect(cleanTitle('Rework the extraordinarily complicated authentication middleware')).toBe('Rework the extraordinarily complicated')
  expect(cleanTitle('  \n ')).toBeNull()
  expect(cleanTitle('""')).toBeNull()
})

test("a session's first prompt titles it in the background, and later prompts leave the title be", async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const worktree = await primaryWorktree(svc)
  const session = await newSession(svc, worktree)
  await turn(svc, session.id, `echo ${LONG}`)
  expect(claude.asked).toEqual([{ system: TITLE_SYSTEM_PROMPT, prompt: `First user request:\necho ${LONG}`, cwd: worktree.path, model: 'haiku', signal: expect.any(AbortSignal) }])
  expect(await titleOf(svc, session.id)).toBe('session 1')

  const stream = await svc.events()
  claude.answers[0]!.resolve('"Remember collapsed sidebar groups"')
  await stream.next((m) => m.channel === 'agents:session' && (m.payload as Session).title === 'Remember collapsed sidebar groups')
  stream.close()

  await turn(svc, session.id, `echo ${LONG} again`)
  expect(claude.asked).toHaveLength(1)
})

test("a written title isn't replaced by the one Claude's adapter reports", async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, `echo ${LONG}`)
  claude.answers[0]!.resolve('Remember collapsed sidebar groups')
  await waitFor(async () => (await titleOf(svc!, session.id)) === 'Remember collapsed sidebar groups')
  await turn(svc, session.id, 'title Claude’s own summary')
  expect(await titleOf(svc, session.id)).toBe('Remember collapsed sidebar groups')
})

test("Claude's adapter titles the session until the written title arrives", async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'title Make the sidebar remember collapsed groups')
  expect(await titleOf(svc, session.id)).toBe('Make the sidebar remember collapsed groups')
  claude.answers[0]!.resolve('Remember collapsed sidebar groups')
  await waitFor(async () => (await titleOf(svc!, session.id)) === 'Remember collapsed sidebar groups')
})

test('a session renamed while its title is being written keeps the name it was given', async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, `echo ${LONG}`)
  await svc.patch(`/v1/sessions/${session.id}`, { title: 'Mine' })
  claude.answers[0]!.resolve('Remember collapsed sidebar groups')
  await turn(svc, session.id, 'echo settled')
  expect(await titleOf(svc, session.id)).toBe('Mine')
})

test('a queued prompt branched into a session of its own titles it', async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const worktree = await primaryWorktree(svc)
  const source = await newSession(svc, worktree)
  await turn(svc, source.id, 'echo hi')
  await prompt(svc, source.id, 'wait')
  await waitForState(svc, source.id, 'running')
  await prompt(svc, source.id, `echo ${LONG}`)
  const [queued] = (await svc.get(`/v1/sessions/${source.id}/queue`)).body as QueuedPrompt[]
  const branched = (await svc.post(`/v1/sessions/${source.id}/queue/${queued!.id}/branch`)).body as Session
  expect(claude.asked.map((r) => r.prompt)).toEqual([`First user request:\necho ${LONG}`])
  claude.answers[0]!.resolve('Remember collapsed sidebar groups')
  await waitFor(async () => (await titleOf(svc!, branched.id)) === 'Remember collapsed sidebar groups')
  expect(await titleOf(svc, source.id)).toBe('session 1')
  await svc.post(`/v1/sessions/${source.id}/cancel`)
})

test('a session renamed before its first prompt is not titled', async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await svc.patch(`/v1/sessions/${session.id}`, { title: 'Mine' })
  await turn(svc, session.id, `echo ${LONG}`)
  expect(claude.asked).toEqual([])
})

test('a failed title, or one with nothing in it, leaves the title alone', async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const worktree = await primaryWorktree(svc)
  const failed = await newSession(svc, worktree)
  const empty = await newSession(svc, worktree)
  await turn(svc, failed.id, `echo ${LONG}`)
  await turn(svc, empty.id, `echo ${LONG}`)
  claude.answers[0]!.reject(new Error("Claude couldn't answer."))
  claude.answers[1]!.resolve('```\n```')
  await turn(svc, failed.id, 'echo settled')
  await turn(svc, empty.id, 'echo settled')
  expect(await titleOf(svc, failed.id)).toBe('session 1')
  expect(await titleOf(svc, empty.id)).toBe('session 2')
})

test('a short first prompt, or a workflow step’s, is not titled', async () => {
  const claude = scripted()
  const { svc: booted, agents } = await bootWithAgents({ claude: claude.generate })
  svc = booted
  const worktree = await primaryWorktree(svc)
  await turn(svc, (await newSession(svc, worktree)).id, 'echo short')
  await agents.executeTurn({
    worktreeId: worktree.id, prompt: `echo ${LONG}`, title: 'Plan', origin: { kind: 'workflow', runId: 'run-1', stepId: 'plan' }, signal: new AbortController().signal,
  })
  expect(claude.asked).toEqual([])
})

test('stopping the service gives up on a title still being written', async () => {
  const claude = scripted()
  ;({ svc } = await bootWithAgents({ claude: claude.generate }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, `echo ${LONG}`)
  const { signal } = claude.asked[0]!
  claude.asked[0]!.signal!.addEventListener('abort', () => claude.answers[0]!.reject(new Error('Cancelled.')))
  await svc.close()
  svc = undefined
  expect(signal!.aborted).toBe(true)
})
