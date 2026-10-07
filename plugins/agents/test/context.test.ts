import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { ContextProvider } from '../src/server/context.ts'
import { bootWithAgents, newSession, primaryWorktree, sessionStarts, turn } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(context: ContextProvider[], options: { dataDir?: string; agentState?: string } = {}) {
  const { svc, agentState } = await bootWithAgents({ ...options, context })
  running.push(svc)
  return { svc, agentState }
}

test('context providers reach Claude as a system prompt append when a session starts', async () => {
  const seen: Worktree[] = []
  const { svc, agentState } = await boot([
    (worktree) => {
      seen.push(worktree)
      return 'first part'
    },
    async () => 'second part',
  ])
  const worktree = await primaryWorktree(svc)
  await turn(svc, (await newSession(svc, worktree)).id, 'echo hi')
  expect(sessionStarts(agentState)).toEqual([{ method: 'new', meta: { systemPrompt: { append: 'first part\n\nsecond part' } } }])
  expect(seen.map((w) => w.id)).toEqual([worktree.id])
})

test('a resumed session asks the providers again', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-context-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  let text = 'before'
  const first = await boot([() => text], { dataDir, agentState })
  const session = await newSession(first.svc, await primaryWorktree(first.svc))
  await turn(first.svc, session.id, 'echo hi')
  await first.svc.service.close()

  text = 'after'
  const second = await boot([() => text], { dataDir, agentState })
  await turn(second.svc, session.id, 'echo again')
  expect(sessionStarts(agentState)).toEqual([
    { method: 'new', meta: { systemPrompt: { append: 'before' } } },
    { method: 'load', meta: { systemPrompt: { append: 'after' } } },
  ])
})

test('with nothing to say, a session starts without an append', async () => {
  const { svc, agentState } = await boot([() => null, () => '', () => {
    throw new Error('provider broke')
  }])
  const session = await newSession(svc, await primaryWorktree(svc))
  await waitFor(async () => sessionStarts(agentState).length === 1)
  await turn(svc, session.id, 'echo hi')
  expect(sessionStarts(agentState)).toEqual([{ method: 'new', meta: null }])
})
