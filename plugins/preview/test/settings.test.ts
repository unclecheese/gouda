import { basename } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { DEFAULT_PREVIEW_SETTINGS, type PreviewHome, type PreviewSettings } from '../src/contract.ts'
import { urlInOutput } from '../src/server/home.ts'
import { previewPlugin } from '../src/server/plugin.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

async function setup(commandTimeoutMs?: number, repo?: string) {
  const booted = (svc ??= await bootService({ plugins: [previewPlugin({ commandTimeoutMs })], env: { ...process.env, SHELL: '/bin/sh' } }))
  const project = await addProject(booted, repo ?? (await initRepo()))
  const worktree = ((await booted.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { project, worktree }
}

const settingsPath = (project: Project) => `/v1/projects/${project.id}/preview/settings`
const home = async (worktree: Worktree) => (await svc!.get(`/v1/worktrees/${worktree.id}/preview/home`)).body as PreviewHome
const save = async (project: Project, body: Partial<PreviewSettings>) => {
  const res = await svc!.patch(settingsPath(project), body)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body as PreviewSettings
}

test('a project’s previews open at its dev server until its settings say otherwise', async () => {
  const { project, worktree } = await setup()
  expect((await svc!.get(settingsPath(project))).body).toEqual(DEFAULT_PREVIEW_SETTINGS)
  expect(await home(worktree)).toEqual({ source: 'dev-server', url: null, error: null })
  expect((await svc!.get('/v1/projects/nope/preview/settings')).status).toBe(404)
})

test('a URL setting opens every worktree there, and the change is announced', async () => {
  const { project, worktree } = await setup()
  const events = await svc!.events()
  expect(await save(project, { source: 'url', url: '  http://localhost:3000/app  ' })).toEqual({ source: 'url', url: 'http://localhost:3000/app', command: '' })
  expect((await events.next((m) => m.channel === 'preview:settings-changed')).payload).toEqual({ projectId: project.id })
  events.close()
  expect(await home(worktree)).toEqual({ source: 'url', url: 'http://localhost:3000/app', error: null })
})

test('settings a preview couldn’t use are refused, and leave what was saved', async () => {
  const { project } = await setup()
  for (const body of [
    { source: 'url', url: 'file:///etc/passwd' },
    { source: 'url', url: 'https://me:secret@example.com' },
    { source: 'url' },
    { source: 'command', command: '   ' },
    { source: 'somewhere' },
    { colour: 'red' },
    { command: 'x'.repeat(4001) },
  ]) {
    const res = await svc!.patch(settingsPath(project), body)
    expect(res.status, JSON.stringify(body)).toBe(400)
  }
  expect((await svc!.get(settingsPath(project))).body).toEqual(DEFAULT_PREVIEW_SETTINGS)
})

test('a URL command runs in the worktree, and the first URL it prints is the address', async () => {
  const { project, worktree } = await setup()
  await save(project, { source: 'command', command: `printf 'booting\\nready at \\033[1mhttp://127.0.0.1:4100/%s\\033[0m.\\nalso http://other\\n' "$(basename "$PWD")"` })
  expect(await home(worktree)).toEqual({ source: 'command', url: `http://127.0.0.1:4100/${basename(worktree.path)}`, error: null })
})

test('a URL command that fails, prints no URL or runs too long says why', async () => {
  const { project, worktree } = await setup(1000)
  await save(project, { source: 'command', command: 'echo "no containers up" >&2; exit 3' })
  expect(await home(worktree)).toEqual({ source: 'command', url: null, error: 'The command exited with code 3. no containers up' })
  await save(project, { command: 'echo localhost:3000' })
  expect((await home(worktree)).error).toBe('The command printed no http or https URL.')
  await save(project, { command: 'sleep 5; echo http://localhost:3000' })
  expect((await home(worktree)).error).toBe('The command didn’t finish within 1s.')
})

test('removing a project forgets its settings', async () => {
  const repo = await initRepo()
  const { project } = await setup(undefined, repo)
  await save(project, { source: 'url', url: 'http://localhost:3000' })
  expect((await svc!.del(`/v1/projects/${project.id}`)).status).toBe(204)
  const again = await setup(undefined, repo)
  expect((await svc!.get(settingsPath(again.project))).body).toEqual(DEFAULT_PREVIEW_SETTINGS)
})

test('the address in a command’s output is the first http or https URL, without the colours or punctuation round it', () => {
  expect(urlInOutput('Local: \x1b[36mhttp://localhost:5173/\x1b[39m')).toBe('http://localhost:5173/')
  expect(urlInOutput('(see https://app.test:8443/a?b=1).')).toBe('https://app.test:8443/a?b=1')
  expect(urlInOutput('"http://localhost:3000"')).toBe('http://localhost:3000')
  expect(urlInOutput('ftp://x and then http://y.test')).toBe('http://y.test')
  expect(urlInOutput('http://me:pw@host.test')).toBeNull()
  expect(urlInOutput('nothing here')).toBeNull()
})
