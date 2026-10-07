import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { AgentCommand } from '../src/contract/events.ts'
import { bootWithAgents, newSession, primaryWorktree, transcript } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(dataDir?: string) {
  const { svc } = await bootWithAgents({ dataDir })
  running.push(svc)
  return svc
}

const commands = async (svc: TestService, sessionId: string) => (await svc.get(`/v1/sessions/${sessionId}/commands`)).body as AgentCommand[]
const REVIEW = { name: 'review', description: 'Review the current branch', hint: '[base]' }
const TDD = { name: 'tdd', description: 'Test-driven development' }

test("a session's slash commands and skills are kept and published, not written to the transcript", async () => {
  const svc = await boot()
  const stream = await svc.events()
  const session = await newSession(svc, await primaryWorktree(svc))
  await stream.next((m) => m.channel === 'agents:commands' && (m.payload as { sessionId: string }).sessionId === session.id)
  expect(await commands(svc, session.id)).toEqual([REVIEW, TDD])
  expect((await transcript(svc, session.id)).some((e) => (e.type as string) === 'commands')).toBe(false)
  stream.close()
})

test('commands are remembered across a restart, before Claude starts again', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-commands-'))
  const first = await boot(dataDir)
  const session = await newSession(first, await primaryWorktree(first))
  await waitFor(async () => (await commands(first, session.id)).length > 0)
  await first.service.close()
  expect(await commands(await boot(dataDir), session.id)).toEqual([REVIEW, TDD])
})
