import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { WorkflowListing } from '../src/contract.ts'
import { workflowsPlugin } from '../src/server/plugin.ts'

const running: TestService[] = []
const homes: string[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  const svc = await bootService({ plugins: [workflowsPlugin({ home })] })
  running.push(svc)
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { svc, home, worktree }
}

const write = (base: string, file: string, text: string) => {
  mkdirSync(join(base, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(base, '.gouda', 'workflows', `${file}.toml`), text)
}

const listing = async (svc: TestService, worktree: Worktree) => {
  const res = await svc.get(`/v1/worktrees/${worktree.id}/workflows`)
  expect(res.status).toBe(200)
  return res.body as WorkflowListing
}

const REVIEW = `
format_version = 1
name = "Review"

[[inputs]]
name = "issue"
schema_json = '{"type":"string"}'
required = true

[[steps]]
id = "read"
name = "Read the issue"
after = []
prompt = "Read \${inputs.issue}"

[[steps]]
id = "approve"
name = "Approve"
kind = "gate-human"
after = ["read"]
`

test('lists the checkout’s workflows and the home folder’s, each with its layer and id', async () => {
  const { svc, home, worktree } = await boot()
  write(worktree.path, 'review', REVIEW)
  write(home, 'tidy', 'format_version = 1\nname = "Tidy"\n[[steps]]\nid = "tidy"\nprompt = "Tidy up"\n')

  const { workflows, errors } = await listing(svc, worktree)
  expect(errors).toEqual([])
  expect(workflows.map((w) => [w.id, w.layer, w.name, w.steps.length])).toEqual([
    ['repo:review', 'repo', 'Review', 2],
    ['user:tidy', 'user', 'Tidy', 1],
  ])
  expect(workflows[0]).toMatchObject({
    file: 'review',
    formatVersion: 1,
    inputs: [{ name: 'issue', schema: { type: 'string' }, required: true }],
    steps: [{ id: 'read', after: [] }, { id: 'approve', kind: 'gate-human', after: ['read'] }],
  })
})

test('a repo workflow wins over a personal one with the same file name', async () => {
  const { svc, home, worktree } = await boot()
  write(worktree.path, 'flow', 'format_version = 1\nname = "Team flow"\n[[steps]]\nid = "repo"\n')
  write(home, 'flow', 'format_version = 1\nname = "My flow"\n[[steps]]\nid = "mine"\n')

  const { workflows, errors } = await listing(svc, worktree)
  expect(errors).toEqual([])
  expect(workflows.map((w) => [w.id, w.name])).toEqual([['repo:flow', 'Team flow']])
})

test('a personal workflow fills the gap when the repo’s copy can’t be read, and both show', async () => {
  const { svc, home, worktree } = await boot()
  write(worktree.path, 'flow', '[[steps]]\nid = "old"\n')
  write(home, 'flow', 'format_version = 1\nname = "My flow"\n[[steps]]\nid = "mine"\n')

  const { workflows, errors } = await listing(svc, worktree)
  expect(workflows.map((w) => w.id)).toEqual(['user:flow'])
  expect(errors).toEqual([{ id: 'repo:flow', layer: 'repo', file: 'flow', message: 'Incompatible workflow. Set format_version = 1 before loading it.' }])
})

test('a shadowed personal file that can’t be read still shows as an error row', async () => {
  const { svc, home, worktree } = await boot()
  write(worktree.path, 'flow', 'format_version = 1\n[[steps]]\nid = "repo"\n')
  write(home, 'flow', '[[steps]]\nname = "Old user copy"\n')

  const { workflows, errors } = await listing(svc, worktree)
  expect(workflows.map((w) => w.id)).toEqual(['repo:flow'])
  expect(errors.map((e) => e.id)).toEqual(['user:flow'])
})

test('malformed, unversioned and invalid files are error rows with the reason', async () => {
  const { svc, home, worktree } = await boot()
  write(worktree.path, 'broken', 'format_version = = 1')
  write(worktree.path, 'loop', 'format_version = 1\n[[steps]]\nid = "a"\nafter = ["b"]\n[[steps]]\nid = "b"\nafter = ["a"]\n')
  write(worktree.path, 'ok', REVIEW)
  write(home, 'unversioned', '[[steps]]\nid = "a"\n')
  write(home, 'odd', 'format_version = 1\nname = "Odd"\n[[steps]]\nid = "a"\nkind = "fan-out"\n[[steps]]\nid = "b"\nprompt = "${steps.c.output}"\n[[steps]]\nid = "c"\n')

  const { workflows, errors } = await listing(svc, worktree)
  expect(workflows.map((w) => w.id)).toEqual(['repo:ok'])
  expect(errors.map((e) => e.id)).toEqual(['repo:broken', 'repo:loop', 'user:odd', 'user:unversioned'])
  const message = (id: string) => errors.find((e) => e.id === id)!.message
  expect(message('repo:broken')).toMatch(/./)
  expect(message('repo:loop')).toBe("workflow 'loop' has a cycle: a → b → a")
  expect(message('user:odd').split('\n')).toEqual([
    "step 'a' has unknown kind 'fan-out'",
    "step 'b' references 'c', which is not one of its predecessors",
  ])
  expect(message('user:unversioned')).toContain('format_version = 1')
})

test('only .toml files in the folder count, and a worktree with no folder lists nothing', async () => {
  const { svc, worktree } = await boot()
  expect(await listing(svc, worktree)).toEqual({ workflows: [], errors: [] })
  write(worktree.path, 'ok', REVIEW)
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'README.md'), '# Workflows')
  expect((await listing(svc, worktree)).workflows.map((w) => w.id)).toEqual(['repo:ok'])
})

test('an unknown worktree is a 404', async () => {
  const { svc } = await boot()
  expect((await svc.get('/v1/worktrees/nope/workflows')).status).toBe(404)
})
