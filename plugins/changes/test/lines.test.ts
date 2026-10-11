import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { diffLines } from '@gouda/core/diff-lines.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { bootWithAgents, newSession, prompt, waitForState } from '@gouda/plugin-agents/test/support.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { FileDiff } from '../src/contract/changes.ts'
import { changesPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`)
const text = (lines: string[]) => lines.join('\n') + '\n'
const ORIGINAL = text(numbered(20))
/** Line 2 becomes "two", and "fifteen" plus "extra" replace line 15: two hunks. */
const EDITED = text(numbered(20).flatMap((line) => (line === 'l2' ? ['two'] : line === 'l15' ? ['fifteen', 'extra'] : [line])))

async function setup() {
  svc = await bootService({ plugins: [changesPlugin()], env })
  const repo = await initRepo()
  await writeFile(join(repo, 'a.txt'), ORIGINAL)
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, worktree }
}

const diffOf = async (id: string, path: string, query = '') => (await svc.get(`/v1/worktrees/${id}/changes/diff?path=${encodeURIComponent(path)}${query}`)).body as FileDiff
const post = (id: string, body: unknown) => svc.post(`/v1/worktrees/${id}/changes/lines`, body)
const read = (repo: string, file: string) => readFileSync(join(repo, file), 'utf8')
const indexed = (repo: string, file: string) => execFileSync('git', ['show', `:${file}`], { cwd: repo, encoding: 'utf8' })
/** The rows of `diff` whose text is one of `texts`, as the client would select them. */
const rowsOf = (diff: string, ...texts: string[]) =>
  diffLines(diff).flatMap((row, index) => ((row.kind === 'add' || row.kind === 'del') && texts.includes(`${row.kind === 'add' ? '+' : '-'}${row.text}`) ? [index] : []))

test('staging one hunk stages only its lines, leaving the other hunk in the working tree', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  const shown = await diffOf(worktree.id, 'a.txt')
  expect(shown.lineControls).toBe(true)
  expect(shown.digest).toMatch(/^[0-9a-f]{64}$/)

  const res = await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '-l15', '+fifteen', '+extra') })

  expect(res.status).toBe(204)
  expect(indexed(repo, 'a.txt')).toBe(text(numbered(20).flatMap((line) => (line === 'l15' ? ['fifteen', 'extra'] : [line]))))
  expect(read(repo, 'a.txt')).toBe(EDITED)
})

test('staging single lines keeps the unselected deletions and drops the unselected additions', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  const shown = await diffOf(worktree.id, 'a.txt')

  expect((await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '+two', '+extra') })).status).toBe(204)

  expect(indexed(repo, 'a.txt')).toBe(text(numbered(20).flatMap((line) => (line === 'l2' ? ['l2', 'two'] : line === 'l15' ? ['l15', 'extra'] : [line]))))
})

test('unstaging lines takes them out of the index and leaves the working tree alone', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  git(repo, 'add', 'a.txt')
  const shown = await diffOf(worktree.id, 'a.txt', '&staged=1')
  expect(shown.lineControls).toBe(true)

  expect((await post(worktree.id, { path: 'a.txt', side: 'staged', action: 'unstage', digest: shown.digest, lines: rowsOf(shown.diff, '-l2', '+two') })).status).toBe(204)

  expect(indexed(repo, 'a.txt')).toBe(text(numbered(20).flatMap((line) => (line === 'l15' ? ['fifteen', 'extra'] : [line]))))
  expect(read(repo, 'a.txt')).toBe(EDITED)
})

test('discarding a hunk puts it back in the working tree and leaves the index alone', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  const shown = await diffOf(worktree.id, 'a.txt')

  const res = await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'discard', digest: shown.digest, lines: rowsOf(shown.diff, '-l2', '+two') })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ modified: 1 })
  expect(read(repo, 'a.txt')).toBe(text(numbered(20).flatMap((line) => (line === 'l15' ? ['fifteen', 'extra'] : [line]))))
  expect(indexed(repo, 'a.txt')).toBe(ORIGINAL)
})

test('part of an untracked file can be staged, but not discarded line by line', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'new.txt'), 'x\ny\nz\n')
  const shown = await diffOf(worktree.id, 'new.txt')
  expect(shown.lineControls).toBe(true)

  expect((await post(worktree.id, { path: 'new.txt', side: 'unstaged', action: 'discard', digest: shown.digest, lines: rowsOf(shown.diff, '+y') })).body).toMatchObject({ error: 'whole_file_only' })
  expect((await post(worktree.id, { path: 'new.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '+y') })).status).toBe(204)

  expect(indexed(repo, 'new.txt')).toBe('y\n')
  expect(read(repo, 'new.txt')).toBe('x\ny\nz\n')
})

test('a partly staged file stages and unstages each side against its own base', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), text(numbered(20).map((line) => (line === 'l2' ? 'two' : line))))
  git(repo, 'add', 'a.txt')
  await writeFile(join(repo, 'a.txt'), EDITED)

  const unstaged = await diffOf(worktree.id, 'a.txt')
  expect(unstaged.diff).not.toContain('+two')
  expect((await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: unstaged.digest, lines: rowsOf(unstaged.diff, '-l15', '+fifteen') })).status).toBe(204)
  const staged = await diffOf(worktree.id, 'a.txt', '&staged=1')
  expect((await post(worktree.id, { path: 'a.txt', side: 'staged', action: 'unstage', digest: staged.digest, lines: rowsOf(staged.diff, '-l2', '+two') })).status).toBe(204)

  expect(indexed(repo, 'a.txt')).toBe(text(numbered(20).map((line) => (line === 'l15' ? 'fifteen' : line))))
  expect(read(repo, 'a.txt')).toBe(EDITED)
})

test('a diff that changed since it was shown is refused as stale, and nothing is staged', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  const shown = await diffOf(worktree.id, 'a.txt')
  await writeFile(join(repo, 'a.txt'), `l0\n${EDITED}`)

  const res = await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '+two') })

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'diff_stale', message: 'This file changed since its diff was shown.' })
  expect(indexed(repo, 'a.txt')).toBe(ORIGINAL)
})

test('part of a hunk beside a missing final newline is refused, and the whole hunk goes', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), `${text(numbered(21))}l22`)
  const shown = await diffOf(worktree.id, 'a.txt')

  const partial = await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '+l21') })
  expect(partial.status).toBe(400)
  expect(partial.body).toMatchObject({ error: 'whole_hunk_only' })

  expect((await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '+l21', '+l22') })).status).toBe(204)
  expect(git(repo, 'show', ':a.txt')).toBe(`${text(numbered(21))}l22`)
})

test('rows that are not added or removed lines, and actions on the wrong side, are refused', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  const shown = await diffOf(worktree.id, 'a.txt')
  const send = (body: object) => post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, ...body })

  expect((await send({ lines: [0] })).body).toMatchObject({ error: 'bad_lines' })
  expect((await send({ lines: [] })).body).toMatchObject({ error: 'bad_lines' })
  expect((await send({ lines: 'all' })).body).toMatchObject({ error: 'bad_lines' })
  expect((await send({ action: 'unstage', lines: [2] })).body).toMatchObject({ error: 'bad_action' })
  expect((await send({ path: '../x', lines: [2] })).status).toBe(400)
  expect(indexed(repo, 'a.txt')).toBe(ORIGINAL)
})

test('deleted, binary and non-UTF-8 files are whole-file only', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'bin.dat'), Buffer.from([0, 1, 2]))
  await writeFile(join(repo, 'latin.txt'), 'caf\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'more')
  await rm(join(repo, 'a.txt'))
  await writeFile(join(repo, 'bin.dat'), Buffer.from([0, 3, 4]))
  await writeFile(join(repo, 'latin.txt'), Buffer.from('caf\xe9\n', 'latin1'))

  for (const path of ['a.txt', 'bin.dat', 'latin.txt']) {
    const shown = await diffOf(worktree.id, path)
    expect(shown.lineControls).toBe(false)
    const rows = diffLines(shown.diff).flatMap((row, index) => (row.kind === 'add' || row.kind === 'del' ? [index] : []))
    const res = await post(worktree.id, { path, side: 'unstaged', action: 'stage', digest: shown.digest, lines: rows.length ? rows : [1] })
    expect(res.body).toMatchObject({ error: 'whole_file_only' })
  }
})

test('a staged rename diffs as a rename, and is whole-file only', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'mv', 'a.txt', 'moved.txt')

  const shown = await diffOf(worktree.id, 'moved.txt', '&staged=1&from=a.txt')

  expect(shown.diff).toContain('rename from a.txt')
  expect(shown.diff).toContain('rename to moved.txt')
  expect(shown.lineControls).toBe(false)
})

test('diff settings like noprefix or an external diff change neither the diff nor the patch', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'config', 'diff.noprefix', 'true')
  git(repo, 'config', 'diff.external', 'echo EXTERNAL')
  git(repo, 'config', 'diff.context', '1')
  git(repo, 'config', 'diff.suppressBlankEmpty', 'true')
  await writeFile(join(repo, 'a.txt'), ORIGINAL.replace('l4\n', '\n'))
  git(repo, 'commit', '-qam', 'blank line')
  await writeFile(join(repo, 'a.txt'), EDITED.replace('l4\n', '\n'))
  const shown = await diffOf(worktree.id, 'a.txt')
  expect(shown.diff).toContain('diff --git a/a.txt b/a.txt')
  expect(shown.diff).not.toContain('EXTERNAL')

  expect((await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '-l2', '+two') })).status).toBe(204)
  expect(indexed(repo, 'a.txt')).toBe(text(numbered(20).map((line) => (line === 'l2' ? 'two' : line === 'l4' ? '' : line))))
})

test('a line discard keeps Windows line endings', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n')
  git(repo, 'add', 'crlf.txt')
  git(repo, 'commit', '-qm', 'crlf')
  await writeFile(join(repo, 'crlf.txt'), 'one\r\n2\r\nthree\r\nfour\r\n')
  const shown = await diffOf(worktree.id, 'crlf.txt')

  expect((await post(worktree.id, { path: 'crlf.txt', side: 'unstaged', action: 'discard', digest: shown.digest, lines: rowsOf(shown.diff, '-two\r', '+2\r') })).status).toBe(200)

  expect(read(repo, 'crlf.txt')).toBe('one\r\ntwo\r\nthree\r\nfour\r\n')
})

test('staging lines of a Windows-endings file keeps their carriage returns in the index', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n')
  git(repo, 'add', 'crlf.txt')
  git(repo, 'commit', '-qm', 'crlf')
  await writeFile(join(repo, 'crlf.txt'), 'one\r\n2\r\nthree\r\nfour\r\n')
  const shown = await diffOf(worktree.id, 'crlf.txt')

  expect((await post(worktree.id, { path: 'crlf.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '+four\r') })).status).toBe(204)

  expect(indexed(repo, 'crlf.txt')).toBe('one\r\ntwo\r\nthree\r\nfour\r\n')
})

test('a line discard on a file git checks out with Windows endings keeps them', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'config', 'core.autocrlf', 'true')
  await writeFile(join(repo, 'a.txt'), EDITED.replaceAll('\n', '\r\n'))
  const shown = await diffOf(worktree.id, 'a.txt')

  expect((await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'discard', digest: shown.digest, lines: rowsOf(shown.diff, '-l2', '+two') })).status).toBe(200)

  expect(read(repo, 'a.txt')).toBe(text(numbered(20).flatMap((line) => (line === 'l15' ? ['fifteen', 'extra'] : [line]))).replaceAll('\n', '\r\n'))
})

test('a line discard is refused when git would rewrite the endings of lines that mix them', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'config', 'core.autocrlf', 'true')
  const mixed = EDITED.replace('l1\n', 'l1\r\n')
  await writeFile(join(repo, 'a.txt'), mixed)
  const shown = await diffOf(worktree.id, 'a.txt')

  const res = await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'discard', digest: shown.digest, lines: rowsOf(shown.diff, '-l15', '+fifteen', '+extra') })

  expect(res.status).toBe(400)
  expect(res.body).toEqual({ error: 'mixed_line_endings', message: 'This file mixes Windows and Unix line endings, so only the whole file can be discarded.' })
  expect(read(repo, 'a.txt')).toBe(mixed)
})

test('line staging leaves a mode change for whole-file staging', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  await chmod(join(repo, 'a.txt'), 0o755)
  const shown = await diffOf(worktree.id, 'a.txt')
  expect(shown.diff).toContain('new mode 100755')

  expect((await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '-l2', '+two') })).status).toBe(204)

  expect(git(repo, 'ls-files', '-s', 'a.txt')).toMatch(/^100644 /)
  expect(git(repo, 'diff', '--', 'a.txt')).toContain('new mode 100755')
})

test('another git process holding the index is named, rather than its raw error', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), EDITED)
  const shown = await diffOf(worktree.id, 'a.txt')
  await writeFile(join(repo, '.git', 'index.lock'), '')

  for (const res of [
    await post(worktree.id, { path: 'a.txt', side: 'unstaged', action: 'stage', digest: shown.digest, lines: rowsOf(shown.diff, '+two') }),
    await svc.post(`/v1/worktrees/${worktree.id}/changes/stage`, { paths: ['a.txt'] }),
  ]) {
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'worktree_busy', message: 'Another git process is using this repo. Try again in a moment.' })
  }
})

test('discarding lines while Claude is mid-turn asks first, and goes ahead when forced', async () => {
  const booted = await bootWithAgents({ plugins: (agents) => [changesPlugin({ busy: [agents.busy] })] })
  svc = booted.svc
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await writeFile(join(repo, 'README.md'), 'mine\n')
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  const shown = await diffOf(worktree.id, 'README.md')
  const body = { path: 'README.md', side: 'unstaged', action: 'discard', digest: shown.digest, lines: rowsOf(shown.diff, '-# test', '+mine') }

  const refused = await post(worktree.id, body)
  expect(refused.status).toBe(409)
  expect(refused.body).toEqual({ error: 'worktree_busy', message: 'Claude is working in this worktree.' })
  expect(read(repo, 'README.md')).toBe('mine\n')

  expect((await post(worktree.id, { ...body, force: true })).status).toBe(200)
  expect(read(repo, 'README.md')).toBe('# test\n')
})
