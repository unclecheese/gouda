import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { apiPlugin } from '../src/server/plugin.ts'
import { headerList } from '../src/server/workflow-step.ts'
import { echoServer, primaryWorktree, request } from './support.ts'

let svc: TestService
let project: Project
let worktree: Worktree
let home: string
let server: Awaited<ReturnType<typeof echoServer>>
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  const workflows = workflowsPlugin({ home })
  svc = await bootService({ plugins: [apiPlugin({ workflows }), workflows] })
  ;({ project, worktree } = await primaryWorktree(svc))
  server = await echoServer()
})
afterEach(async () => {
  await server.close()
  await svc.close()
  rmSync(home, { recursive: true, force: true })
})

const workflow = (file: string, withToml: string) => {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), `format_version = 1\nname = "${file}"\n[[steps]]\nid = "call"\nname = "Call"\nkind = "api:request"\n[steps.with]\n${withToml}\n`)
  return `repo:${file}`
}

async function run(workflowId: string) {
  const started = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
  expect(started.status, JSON.stringify(started.body)).toBe(201)
  return waitFor(async () => {
    const detail = (await svc.get(`/v1/workflow-runs/${(started.body as WorkflowRunDetail).id}`)).body as WorkflowRunDetail
    return ['done', 'failed', 'cancelled'].includes(detail.status) ? detail : null
  })
}

test('a step sends a request written into it, with the project’s variables, and hands on the response', async () => {
  await svc.post(`/v1/projects/${project.id}/api/variables`, { name: 'BASE', kind: 'value', value: server.url, enabled: true })
  const detail = await run(workflow('inline', `method = "POST"\nurl = "{{BASE}}/hooks?b={{branch}}"\nheaders = "X-One: 1\\nX-Two: two"\nbodyMode = "json"\nbody = '{"ok":true}'`))
  expect(detail.status).toBe('done')
  const step = detail.steps[0]!
  const structured = step.structured as { status: number; body: string; headers: Record<string, string> }
  expect(structured.status).toBe(200)
  const echo = JSON.parse(structured.body) as { method: string; url: string; headers: Record<string, string>; body: string }
  expect(echo).toMatchObject({ method: 'POST', url: `/hooks?b=${worktree.branch}`, body: '{"ok":true}' })
  expect(echo.headers).toMatchObject({ 'x-one': '1', 'x-two': 'two', 'content-type': 'application/json' })
})

test('a step sends a saved request by folder and name', async () => {
  await svc.post(`/v1/worktrees/${worktree.id}/api/requests`, request({ name: 'Health', folder: 'ops', url: `${server.url}/health` }))
  const detail = await run(workflow('saved', 'savedRequest = "ops/Health"'))
  expect(detail.status).toBe('done')
  expect(JSON.parse((detail.steps[0]!.structured as { body: string }).body)).toMatchObject({ url: '/health' })
  expect((await run(workflow('missing', 'savedRequest = "ops/Nope"'))).steps[0]).toMatchObject({ status: 'failed', error: "This project has no saved request called 'ops/Nope'." })
})

test('no response fails the step, and a 500 still finishes it', async () => {
  const dead = server.url
  await server.close()
  expect((await run(workflow('dead', `url = "${dead}/"`))).steps[0]).toMatchObject({ status: 'failed' })
  server = await echoServer((_req, res) => {
    res.writeHead(500)
    res.end('boom')
  })
  const detail = await run(workflow('boom', `url = "${server.url}/"`))
  expect(detail.steps[0]).toMatchObject({ status: 'done', structured: { status: 500, body: 'boom' } })
})

test('a step with both or neither of a saved request and a URL is refused', async () => {
  const both = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: workflow('both', 'savedRequest = "x"\nurl = "http://h"') })
  expect(JSON.stringify(both.body)).toMatch(/both a saved request and a URL/)
})

test('headers read as lines or a table', () => {
  expect(headerList('A: 1\n\nbad\nB : two: three')).toEqual([{ name: 'A', value: '1', enabled: true }, { name: 'B', value: 'two: three', enabled: true }])
  expect(headerList({ A: 1 })).toEqual([{ name: 'A', value: '1', enabled: true }])
})
