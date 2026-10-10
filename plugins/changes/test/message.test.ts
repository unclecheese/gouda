import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ClaudeRequest } from '@gouda/server/claude.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { cleanCommitMessage, COMMIT_MESSAGE_BUDGET, commitPrompt, splitByBudget } from '../src/server/commit-message.ts'
import { changesPlugin } from '../src/server/plugin.ts'

const USAGE = { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 20, costUsd: 0.01, turns: 1 }

let svc: TestService
afterEach(async () => svc?.close())

/** A service whose Claude answers with the next of `answers`, keeping the questions. */
async function setup(...answers: Array<string | Error>) {
  const requests: ClaudeRequest[] = []
  svc = await bootService({
    plugins: [changesPlugin({
      claude: async (request) => {
        requests.push(request)
        const answer = answers.shift()
        if (answer === undefined) throw new Error('No more answers.')
        if (answer instanceof Error) throw answer
        return { text: answer, usage: USAGE }
      },
    })],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  const repo = await initRepo()
  await writeFile(join(repo, 'a.txt'), 'one\ntwo\n')
  await writeFile(join(repo, 'b.txt'), 'bee\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  git(repo, 'checkout', '-qb', 'fix-empty-header')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const write = () => svc.post(`/v1/worktrees/${worktree.id}/changes/message`)
  return { repo, worktree, requests, write }
}

test('with something staged, Claude describes only what’s staged, told the branch', async () => {
  const { repo, worktree, requests, write } = await setup('Fix the empty header')
  await writeFile(join(repo, 'a.txt'), 'one\nTWO\n')
  await writeFile(join(repo, 'b.txt'), 'left alone\n')
  git(repo, 'add', 'a.txt')

  const res = await write()

  expect(res.status).toBe(200)
  expect(res.body).toEqual({ message: 'Fix the empty header', usage: USAGE })
  expect(requests).toHaveLength(1)
  const [request] = requests
  expect(request!.cwd).toBe(worktree.path)
  expect(request!.system).toContain('imperative')
  expect(request!.prompt).toContain('Branch: fix-empty-header')
  expect(request!.prompt).toContain('+TWO')
  expect(request!.prompt).not.toContain('b.txt')
  expect(request!.prompt).not.toContain('left alone')
})

test('with nothing staged, Claude describes every change as commit all would take them, naming new files without their contents', async () => {
  const { repo, requests, write } = await setup('Update the files')
  await writeFile(join(repo, 'a.txt'), 'one\nTWO\n')
  await writeFile(join(repo, 'new.txt'), 'fresh\n')
  await writeFile(join(repo, '.env'), 'API_TOKEN=hunter2\n')

  expect((await write()).status).toBe(200)

  const prompt = requests[0]!.prompt
  expect(prompt).toContain('Nothing is staged')
  expect(prompt).toContain('+TWO')
  expect(prompt).toContain('- new.txt +1 -0')
  expect(prompt).toContain('- .env +1 -0')
  expect(prompt).not.toContain('fresh')
  expect(prompt).not.toContain('hunter2')
})

test('files that may hold secrets are named without their contents, staged or not', async () => {
  const { repo, requests, write } = await setup('Rotate the keys', 'Rotate again')
  for (const file of ['.env.local', 'server.pem', 'deploy.key', 'id_rsa', 'app-secrets.yml']) await writeFile(join(repo, file), 'old\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'secrets')
  for (const file of ['.env.local', 'server.pem', 'deploy.key', 'id_rsa', 'app-secrets.yml']) await writeFile(join(repo, file), 'PRIVATE\n')
  await writeFile(join(repo, 'a.txt'), 'one\nTWO\n')

  expect((await write()).status).toBe(200)
  git(repo, 'add', '.')
  expect((await write()).status).toBe(200)

  for (const { prompt } of requests) {
    expect(prompt).toContain('- server.pem +1 -1')
    expect(prompt).toContain('- app-secrets.yml +1 -1')
    expect(prompt).toContain('+TWO')
    expect(prompt).not.toContain('PRIVATE')
  }
})

test('a staged rename reads as a rename', async () => {
  const { repo, requests, write } = await setup('Rename b to c')
  await rename(join(repo, 'b.txt'), join(repo, 'c.txt'))
  git(repo, 'add', '-A')

  expect((await write()).status).toBe(200)

  expect(requests[0]!.prompt).toContain('rename from b.txt')
  expect(requests[0]!.prompt).toContain('rename to c.txt')
})

test('a clean tree is refused before Claude is asked', async () => {
  const { requests, write } = await setup('Never asked')
  const res = await write()
  expect(res.status).toBe(422)
  expect(res.body.error).toBe('nothing_to_commit')
  expect(requests).toEqual([])
})

test('the diff is budgeted smallest file first, always with the first, naming the rest with their counts', async () => {
  const { repo, requests, write } = await setup('Grow the files')
  const lines = (count: number, word: string) => Array.from({ length: count }, (_, i) => `${word} ${i}`).join('\n') + '\n'
  await writeFile(join(repo, 'big.txt'), '')
  await writeFile(join(repo, 'huge.txt'), '')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'empty files')
  await writeFile(join(repo, 'a.txt'), 'one\nTWO\n')
  await writeFile(join(repo, 'big.txt'), lines(400, 'big'))
  await writeFile(join(repo, 'huge.txt'), lines(2000, 'huge'))

  expect((await write()).status).toBe(200)

  const prompt = requests[0]!.prompt
  expect(prompt).toContain('+TWO')
  expect(prompt).toContain('- big.txt +400 -0')
  expect(prompt).toContain('- huge.txt +2000 -0')
  expect(prompt).not.toContain('+huge 0')
  expect(prompt).toContain('their patches didn’t fit')
  expect(prompt.length).toBeLessThan(COMMIT_MESSAGE_BUDGET + 1000)
})

test('one enormous file still gets its patch, cut to the budget', async () => {
  const { repo, requests, write } = await setup('Fill the file')
  await writeFile(join(repo, 'a.txt'), Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n') + '\n')

  expect((await write()).status).toBe(200)

  const prompt = requests[0]!.prompt
  expect(prompt).toContain('+line 0')
  expect(prompt).toContain('… patch cut short')
  expect(prompt.length).toBeLessThan(COMMIT_MESSAGE_BUDGET + 1000)
})

test('the answer comes back without the fence or quotes Claude wrapped it in', async () => {
  const { repo, write } = await setup('```\nFix the parser\n\nIt crashed on an empty header.\n```', '"Fix the parser"')
  await writeFile(join(repo, 'a.txt'), 'changed\n')
  expect((await write()).body).toMatchObject({ message: 'Fix the parser\n\nIt crashed on an empty header.' })
  expect((await write()).body).toMatchObject({ message: 'Fix the parser' })
})

test('a Claude failure, or an empty answer, is claude_failed', async () => {
  const { repo, write } = await setup(new Error('Claude took too long to answer.'), '```\n```')
  await writeFile(join(repo, 'a.txt'), 'changed\n')
  const failed = await write()
  expect(failed.status).toBe(502)
  expect(failed.body).toMatchObject({ error: 'claude_failed', message: 'Claude took too long to answer.' })
  const empty = await write()
  expect(empty.status).toBe(502)
  expect(empty.body.error).toBe('claude_failed')
})

test('the budget takes the smallest files first and always the first', () => {
  const file = (path: string, additions: number) => ({ path, additions, deletions: 0, untracked: false })
  expect(splitByBudget([file('a', 1), file('b', 2), file('c', 500)], 1000)).toEqual({ include: [file('a', 1), file('b', 2)], omit: [file('c', 500)] })
  expect(splitByBudget([file('c', 500)], 1000)).toEqual({ include: [file('c', 500)], omit: [] })
})

test('the file list stops at 200, saying how many more there are', () => {
  const files = Array.from({ length: 250 }, (_, i) => ({ path: `f${i}.txt`, additions: 1, deletions: 0, untracked: false }))
  const prompt = commitPrompt({ branch: 'main', scope: 'staged', include: files.slice(0, 10), omit: files.slice(10), named: [], patches: new Map() })
  expect(prompt).toContain('- f199.txt +1 -0')
  expect(prompt).not.toContain('- f200.txt')
  expect(prompt).toContain('… and 50 more')
})

test('clean-up keeps quotes inside the message', () => {
  expect(cleanCommitMessage('  Pass "--force" through\n')).toBe('Pass "--force" through')
  expect(cleanCommitMessage('```text\n"Fix it"\n```')).toBe('Fix it')
  expect(cleanCommitMessage("'Fix it'")).toBe('Fix it')
})
