import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import WebSocket from 'ws'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { Terminal } from '@gouda/plugin-terminal/contract.ts'
import { terminalPlugin } from '@gouda/plugin-terminal/server/plugin.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { editorPlugin } from '../src/server/plugin.ts'

let svc: TestService
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate()
  await svc?.close()
})

/** A stand-in `$EDITOR`: says what it was given, appends to the file, and exits with `$FAKE_EDITOR_EXIT`. */
function fakeEditor(): string {
  const script = join(realpathSync(mkdtempSync(join(tmpdir(), 'gouda-fake-editor-'))), 'edit')
  writeFileSync(script, '#!/bin/sh\nprintf "args=%s file=%s\\n" "$#" "$1"\nprintf "edited\\n" >> "$1"\nexit "${FAKE_EDITOR_EXIT:-0}"\n')
  chmodSync(script, 0o755)
  return script
}

async function setup(env: Record<string, string>) {
  const terminal = terminalPlugin({ shell: '/bin/sh' })
  const base = { ...process.env }
  delete base.EDITOR
  delete base.VISUAL
  svc = await bootService({ plugins: [terminal, editorPlugin({ terminals: terminal.terminals })], env: { ...base, ...env } })
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, worktree, route: `/v1/worktrees/${worktree.id}/editor/terminal` }
}

async function attach(id: string) {
  const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/terminals/${id}/stream?token=${svc.token}`)
  sockets.push(ws)
  let output = ''
  let exit: number | null = null
  ws.on('message', (data, binary) => {
    if (binary) output += data.toString()
    else if (JSON.parse(String(data)).type === 'exit') exit = JSON.parse(String(data)).code
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return { output: () => output, exited: () => waitFor(async () => exit !== null, 10_000).then(() => exit) }
}

test('$EDITOR opens on the absolute path of the file, and its exit status reaches the stream', async () => {
  const { repo, worktree, route } = await setup({ EDITOR: fakeEditor(), FAKE_EDITOR_EXIT: '3' })
  writeFileSync(join(repo, 'notes.md'), 'hello\n')
  const res = await svc.post(route, { path: 'notes.md' })
  expect(res.status).toBe(201)
  expect(res.body).toMatchObject({ worktreeId: worktree.id, title: 'Editing notes.md', exited: false })
  const term = await attach((res.body as Terminal).id)
  expect(await term.exited()).toBe(3)
  expect(term.output()).toContain(`args=1 file=${join(repo, 'notes.md')}`)
  expect(readFileSync(join(repo, 'notes.md'), 'utf8')).toBe('hello\nedited\n')
})

test('the path reaches the editor as one argument, whatever it contains', async () => {
  const { repo, route } = await setup({ EDITOR: fakeEditor() })
  const name = `it's a "$(touch pwned)" file.txt`
  writeFileSync(join(repo, name), '')
  const term = await attach(((await svc.post(route, { path: name })).body as Terminal).id)
  expect(await term.exited()).toBe(0)
  expect(term.output()).toContain(`args=1 file=${join(repo, name)}`)
  expect(readFileSync(join(repo, name), 'utf8')).toBe('edited\n')
  expect(existsSync(join(repo, 'pwned'))).toBe(false)
})

test('without $EDITOR, $VISUAL is used', async () => {
  const { repo, route } = await setup({ VISUAL: fakeEditor() })
  const term = await attach(((await svc.post(route, { path: 'README.md' })).body as Terminal).id)
  expect(await term.exited()).toBe(0)
  expect(readFileSync(join(repo, 'README.md'), 'utf8')).toMatch(/edited\n$/)
})

test('editor terminals stay out of the Terminal tool, and paths outside the worktree are refused', async () => {
  const { worktree, route } = await setup({ EDITOR: fakeEditor() })
  expect((await svc.post(route, { path: 'README.md' })).status).toBe(201)
  expect((await svc.get(`/v1/terminals?worktreeId=${worktree.id}`)).body).toEqual([])
  expect(await svc.post(route, { path: '../outside.txt' })).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  expect(await svc.post(route, {})).toMatchObject({ status: 400 })
})
