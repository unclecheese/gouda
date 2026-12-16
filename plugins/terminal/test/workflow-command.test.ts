import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowListing, WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { terminalPlugin } from '../src/server/plugin.ts'

const running: TestService[] = []
const homes: string[] = []
const groups: number[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  for (const pgid of groups.splice(0)) signalGroup(pgid, 'SIGKILL')
})

const signalGroup = (pgid: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(-pgid, signal)
    return true
  } catch {
    return false
  }
}

async function boot(env: Record<string, string> = {}, options: { dataDir?: string; home?: string; worktree?: Worktree } = {}) {
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'gouda-home-'))
  if (!options.home) homes.push(home)
  const workflows = workflowsPlugin({ home })
  const svc = await bootService({ dataDir: options.dataDir, killGraceMs: 200, plugins: [terminalPlugin({ workflows }), workflows], env: { ...process.env, SHELL: '/bin/sh', ...env } })
  running.push(svc)
  if (options.worktree) return { svc, worktree: options.worktree, home }
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { svc, worktree, home }
}

const workflow = (worktree: Worktree, file: string, steps: Array<{ id: string; with: string; step?: string }>, header = '') => {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  const text = steps.map((step) => `[[steps]]\nid = "${step.id}"\nname = "${step.id}"\nkind = "terminal:command"\n${step.step ?? ''}\n[steps.with]\n${step.with}\n`).join('\n')
  writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), `format_version = 1\nname = "${file}"\n${header}\n${text}`)
  return `repo:${file}`
}

async function run(svc: TestService, worktree: Worktree, workflowId: string, inputs?: Record<string, unknown>) {
  const started = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId, inputs })
  expect(started.status).toBe(201)
  return waitFor(async () => {
    const detail = (await svc.get(`/v1/workflow-runs/${(started.body as WorkflowRunDetail).id}`)).body as WorkflowRunDetail
    return ['done', 'failed', 'cancelled', 'safety-rail'].includes(detail.status) ? detail : null
  })
}

test('commands run in order in the worktree, each producing its exit code and output', async () => {
  const { svc, worktree } = await boot()
  const id = workflow(worktree, 'build', [
    { id: 'write', with: 'command = "printf hello > note.txt; pwd"' },
    { id: 'read', with: 'command = "cat note.txt; printf warn >&2"' },
  ])

  const detail = await run(svc, worktree, id)
  expect(detail.status).toBe('done')
  expect(detail.steps.map((s) => [s.stepId, s.status, s.structured])).toEqual([
    ['write', 'done', { exitCode: 0, passed: true, stdout: `${worktree.path}\n`, stderr: '', truncated: false }],
    ['read', 'done', { exitCode: 0, passed: true, stdout: 'hello', stderr: 'warn', truncated: false }],
  ])
  expect(detail.steps[0]!.inputs).toEqual({ with: { command: 'printf hello > note.txt; pwd' } })
  expect(detail.steps[0]!.result).toEqual({ durationMs: expect.any(Number) })
})

test('a command is rendered from the run’s inputs and the steps before it', async () => {
  const { svc, worktree } = await boot()
  const id = workflow(worktree, 'templated', [
    { id: 'branch', with: 'command = "printf %s ${inputs.branch}"' },
    { id: 'echo', with: "command = \"printf %s '${steps.branch.output}'; printf ' %s' ${inputs.count}\"" },
  ], '[[inputs]]\nname = "branch"\nrequired = true\n[[inputs]]\nname = "count"\nschema_json = \'{"type":"number"}\'\ndefault_json = "3"\n')

  const detail = await run(svc, worktree, id, { branch: 'feature/x' })
  expect(detail.status).toBe('done')
  expect(detail.steps.map((s) => [s.stepId, (s.inputs as { with: { command: string } }).with.command])).toEqual([
    ['branch', 'printf %s feature/x'],
    ['echo', `printf %s '{"exitCode":0,"passed":true,"stdout":"feature/x","stderr":"","truncated":false}'; printf ' %s' 3`],
  ])
  expect(detail.steps[1]!.structured).toMatchObject({ stdout: '{"exitCode":0,"passed":true,"stdout":"feature/x","stderr":"","truncated":false} 3' })
})

test('a non-zero exit fails the step and halts the run', async () => {
  const { svc, worktree } = await boot()
  const id = workflow(worktree, 'broken', [
    { id: 'test', with: 'command = "echo oops >&2; exit 2"' },
    { id: 'after', with: 'command = "echo never"' },
  ])

  const detail = await run(svc, worktree, id)
  expect(detail.status).toBe('failed')
  expect(detail.error).toBe("Step 'test': The command exited 2: oops")
  expect(detail.steps.map((s) => [s.stepId, s.status])).toEqual([['test', 'failed'], ['after', 'pending']])
  expect(detail.steps[0]!.structured).toEqual({ exitCode: 2, passed: false, stdout: '', stderr: 'oops\n', truncated: false })
})

test('with allow failure a non-zero exit is an answer, and the run carries on', async () => {
  const { svc, worktree } = await boot()
  const id = workflow(worktree, 'lenient', [
    { id: 'lint', with: 'command = "exit 3"\nallowFailure = true' },
    { id: 'after', with: 'command = "echo next"' },
  ])

  const detail = await run(svc, worktree, id)
  expect(detail.status).toBe('done')
  expect(detail.steps.map((s) => [s.stepId, s.status, (s.structured as { exitCode: number }).exitCode])).toEqual([['lint', 'done', 3], ['after', 'done', 0]])
})

test('read as JSON, a command’s output is handed on parsed, and a for-each runs a child for each item of a list in it, here sharing the run’s worktree', async () => {
  const { svc, worktree } = await boot()
  workflow(worktree, 'note', [{ id: 'note', with: 'command = "printf \'%s\\\\n\' \'${inputs.title}\' >> seen.txt"' }], '[[inputs]]\nname = "title"\nrequired = true\n')
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'picks.toml'), `format_version = 1
name = "picks"

[[steps]]
id = "find"
kind = "terminal:command"
[steps.with]
command = "printf '%s' '{\\"picks\\":[{\\"number\\":7,\\"title\\":\\"Seven\\"},{\\"number\\":9,\\"title\\":\\"Nine\\"}]}'"
json = true

[[steps]]
id = "each"
kind = "for-each"
workflow = "note"
isolation = "shared"
items = { step = "find", pointer = "/json/picks" }
item_key = "/number"
[steps.with]
title = { item = "/title" }
`)

  const detail = await run(svc, worktree, 'repo:picks')
  expect(detail.status).toBe('done')
  expect(detail.steps[0]!.structured).toMatchObject({ passed: true, json: { picks: [{ number: 7, title: 'Seven' }, { number: 9, title: 'Nine' }] } })
  expect(readFileSync(join(worktree.path, 'seen.txt'), 'utf8').trim().split('\n').sort()).toEqual(['Nine', 'Seven'])
})

test('read as JSON, output that isn’t JSON fails the step, and a failure allowed hands on no json', async () => {
  const { svc, worktree } = await boot()
  const broken = workflow(worktree, 'not-json', [{ id: 'find', with: 'command = "echo not json"\njson = true' }])
  const failed = await run(svc, worktree, broken)
  expect(failed.status).toBe('failed')
  expect(failed.error).toBe("Step 'find': The command's output isn't JSON: not json")

  const lenient = workflow(worktree, 'allowed', [
    { id: 'find', with: 'command = "exit 3"\nallowFailure = true\njson = true' },
    { id: 'after', with: 'command = "echo next"' },
  ])
  const done = await run(svc, worktree, lenient)
  expect(done.status).toBe('done')
  expect(done.steps[0]!.structured).toEqual({ exitCode: 3, passed: false, stdout: '', stderr: '', truncated: false })
})

test('an if step branches on whether a command passed, read from its declared output', async () => {
  const { svc, worktree } = await boot()
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'gate.toml'), `format_version = 1
name = "gate"

[[steps]]
id = "lint"
kind = "terminal:command"
[steps.with]
command = "exit 3"
allowFailure = true

[[steps]]
id = "passed"
kind = "if"
condition = { all = [{ left = { step = "lint", pointer = "/passed" }, op = "eq", right = { literal = true } }, { left = { step = "lint", pointer = "/exitCode" }, op = "eq", right = { literal = 0 } }] }
[steps.branches]
true = "ship"
otherwise = "fix"

[[steps]]
id = "ship"
kind = "terminal:command"
after = ["passed"]
[steps.with]
command = "echo ship"

[[steps]]
id = "fix"
kind = "terminal:command"
after = ["passed"]
[steps.with]
command = "echo fix"
`)

  const detail = await run(svc, worktree, 'repo:gate')
  expect(detail.status).toBe('done')
  expect(detail.steps.find((s) => s.stepId === 'lint')!.structured).toEqual({ exitCode: 3, passed: false, stdout: '', stderr: '', truncated: false })
  expect(detail.steps.map((s) => [s.stepId, s.status])).toEqual([['lint', 'done'], ['passed', 'done'], ['ship', 'skipped'], ['fix', 'done']])
})

test('KEY=value lines join the command’s environment', async () => {
  const { svc, worktree } = await boot()
  const id = workflow(worktree, 'env', [{ id: 'greet', with: 'command = "printf \\"$GREETING, $WHO\\""\nenv = """\nGREETING=hi there\n# a comment\nWHO=you\n"""' }])

  const detail = await run(svc, worktree, id)
  expect(detail.steps[0]!.structured).toMatchObject({ stdout: 'hi there, you' })
})

test('the service’s secrets stay out of a command’s environment', async () => {
  const { svc, worktree } = await boot({ GITHUB_TOKEN: 'secret-github', GH_TOKEN: 'secret-gh', GOUDA_TOKEN: 'secret-gouda', GOUDA_DATA_KEY: 'secret-key', VISIBLE: 'shown' })
  const id = workflow(worktree, 'env', [{ id: 'dump', with: 'command = "env"' }])

  const detail = await run(svc, worktree, id)
  const stdout = (detail.steps[0]!.structured as { stdout: string }).stdout
  expect(stdout).toContain('VISIBLE=shown')
  expect(stdout).not.toMatch(/secret-/)
})

test('a command that outlives its step’s timeout is stopped at a limit', async () => {
  const { svc, worktree } = await boot()
  const id = workflow(worktree, 'slow', [{ id: 'wait', step: 'timeout_ms = 1000', with: 'command = "sleep 10"' }])

  const detail = await run(svc, worktree, id)
  expect(detail.status).toBe('safety-rail')
  expect(detail.steps[0]!.error).toBe('Timed out after 1 second.')
})

test('a command that ignores SIGTERM is gone once the service closes, and runs once more when it starts again', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-restart-'))
  homes.push(dataDir)
  const first = await boot({}, { dataDir })
  const pidFile = join(dataDir, 'pids')
  const leaders = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : [])
  const id = workflow(first.worktree, 'stubborn', [{ id: 'hold', with: `command = "echo $$ >> ${pidFile}; trap '' TERM; sleep 600"` }])
  expect((await first.svc.post(`/v1/worktrees/${first.worktree.id}/workflow-runs`, { workflowId: id })).status).toBe(201)
  const [leader] = await waitFor(async () => leaders().length === 1 && leaders())
  groups.push(leader!)

  running.splice(running.indexOf(first.svc), 1)
  await first.svc.close()
  expect(signalGroup(leader!, 0)).toBe(false)

  const second = await boot({}, { dataDir, home: first.home, worktree: first.worktree })
  const [, again] = await waitFor(async () => leaders().length === 2 && leaders())
  groups.push(again!)
  expect(signalGroup(again!, 0)).toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(leaders()).toHaveLength(2)
  await second.svc.close()
  running.splice(running.indexOf(second.svc), 1)
  expect(signalGroup(again!, 0)).toBe(false)
})

test('stdout and stderr stream as step events while the command runs', async () => {
  const { svc, worktree } = await boot()
  const id = workflow(worktree, 'chatty', [{ id: 'talk', with: 'command = "echo out; echo err >&2"' }])
  const events = await svc.events()

  const detail = await run(svc, worktree, id)
  const streamed = events.received
    .filter((m) => m.channel === 'workflows:step-event')
    .map((m) => m.payload as { runId: string; stepId: string; event: { type: string; text: string } })
  events.close()
  expect(streamed.every((m) => m.runId === detail.id && m.stepId === 'talk')).toBe(true)
  expect(streamed.filter((m) => m.event.type === 'stdout').map((m) => m.event.text).join('')).toBe('out\n')
  expect(streamed.filter((m) => m.event.type === 'stderr').map((m) => m.event.text).join('')).toBe('err\n')
})

test('the host checks the command’s fields, and the step checks its env lines', async () => {
  const { svc, worktree } = await boot()
  workflow(worktree, 'quick', [{ id: 'a', with: 'command = "true"\ntimeoutMs = 500' }])
  workflow(worktree, 'empty', [{ id: 'a', with: 'allowFailure = "yes"' }])
  workflow(worktree, 'env', [{ id: 'a', with: 'command = "true"\nenv = "not a pair"' }])

  const { errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors.map((e) => [e.id, e.message])).toEqual([
    ['repo:empty', "step 'a' needs command\nstep 'a' allow failure must be true or false"],
    ['repo:env', "step 'a' env: 'not a pair' is not a KEY=value line"],
    ['repo:quick', "step 'a' sets timeoutMs in [steps.with]. Set timeout_ms on the step instead."],
  ])
})

test('a command step whose plugin never started says so', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  const workflows = workflowsPlugin({ home })
  terminalPlugin({ workflows })
  const svc = await bootService({ plugins: [workflows], env: { ...process.env, SHELL: '/bin/sh' } })
  running.push(svc)
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!

  const detail = await run(svc, worktree, workflow(worktree, 'early', [{ id: 'echo', with: 'command = "echo hi"' }]))
  expect(detail.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'The terminal plugin has not started.']])
})

test('a command reads its worktree and pull request as templates and GOUDA_ variables, and one that reads the pull request needs one', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  let ctx!: ServiceContext
  const workflows = workflowsPlugin({ home })
  const svc = await bootService({ killGraceMs: 200, plugins: [terminalPlugin({ workflows }), workflows, { id: 'grab', init: (c) => void (ctx = c) }], env: { ...process.env, SHELL: '/bin/sh' } })
  running.push(svc)
  const repo = await initRepo()
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
  const project = await addProject(svc, repo)
  const first = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const id = workflow(first, 'place', [
    { id: 'where', with: "command = '''printf '%s|%s|%s|%s' \"${worktree.path}\" \"${worktree.branch}\" \"${pr.number}\" \"$GOUDA_PATH $GOUDA_BRANCH $GOUDA_PR_NUMBER $GOUDA_PR_URL\"'''" },
  ])

  const refused = await svc.post(`/v1/worktrees/${first.id}/workflow-runs`, { workflowId: id })
  expect(refused).toMatchObject({ status: 409, body: { error: 'no_pull_request' } })
  expect(JSON.stringify(refused.body)).toContain(`place reads the pull request’s number, and ${first.name} has no pull request.`)

  const worktree = ctx.worktrees.update(first.id, { prNumber: 7 })
  const detail = await run(svc, worktree, id)
  expect(detail.status).toBe('done')
  const { path, branch } = worktree
  expect(detail.steps[0]!.structured).toMatchObject({ stdout: `${path}|${branch}|7|${path} ${branch} 7 https://github.com/acme/widgets/pull/7` })
})
