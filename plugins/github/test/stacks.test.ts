import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { ProjectStacks } from '../src/contract.ts'
import { parseStacks } from '../src/server/stacks.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

const member = (branch: string, number?: number, merged?: boolean) => ({
  branch, head: 'a'.repeat(40), base: 'b'.repeat(40),
  ...(number ? { pullRequest: { number, id: `PR_${number}`, url: `https://github.com/acme/widgets/pull/${number}`, ...(merged ? { merged } : {}) } } : {}),
})
const stackFile = (...stacks: object[]) => JSON.stringify({ schemaVersion: 1, repository: 'github.com:acme/widgets', stacks }, null, 2)

test('gh stack’s file reads as each stack’s members, bottom first, with their pull requests', () => {
  const text = stackFile(
    { id: '137977', number: 20627, trunk: { branch: 'main', head: 'c'.repeat(40) }, branches: [member('ledger/a', 1, true), member('ledger/b', 2), member('ledger/c')] },
    { id: 'broken', trunk: {}, branches: [member('x', 3)] },
    { id: 'empty', trunk: { branch: 'main' }, branches: [] },
  )
  expect(parseStacks(text)).toEqual([{
    id: '137977',
    trunk: 'main',
    members: [{ branch: 'ledger/a', pr: 1, merged: true }, { branch: 'ledger/b', pr: 2, merged: false }, { branch: 'ledger/c', pr: null, merged: false }],
  }])
  expect(parseStacks('{}')).toEqual([])
  expect(() => parseStacks('{')).toThrow()
})

test('a project’s stacks are read from its git folder, announced when the file changes, and gone with it', async () => {
  env = await bootGitHub({ github: { stacksWatchMs: 20 } })
  const { repo, project } = await widgetsProject(env.svc)
  const stacks = async () => (await env!.svc.get('/v1/github/stacks')).body as ProjectStacks
  expect(await stacks()).toEqual({})
  const events = await env.svc.events()

  const file = join(repo, '.git', 'gh-stack')
  writeFileSync(file, stackFile({ id: '1', trunk: { branch: 'main' }, branches: [member('feature/a', 7), member('feature/b', 8)] }))
  const announced = await events.next((m) => m.channel === 'github:stacks')
  expect(announced.payload).toEqual({ [project.id]: [{ id: '1', trunk: 'main', members: [{ branch: 'feature/a', pr: 7, merged: false }, { branch: 'feature/b', pr: 8, merged: false }] }] })
  expect(await stacks()).toEqual(announced.payload)

  writeFileSync(file, '{ half written')
  await new Promise((resolve) => setTimeout(resolve, 80))
  expect(await stacks()).toEqual(announced.payload)

  rmSync(file)
  await waitFor(async () => Object.keys(await stacks()).length === 0)
  events.close()
})
