import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents } from '@gouda/plugin-agents/test/support.ts'
import type { SourceLink } from '@gouda/plugin-sources/contract.ts'
import { sourcesPlugin } from '@gouda/plugin-sources/server/plugin.ts'
import type { WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { linearCommentId, linearSource, linearStateFor } from '../src/server/source.ts'
import { STUB_STATES, stubIssue, stubLinear, type StubIssue } from './stub-linear.ts'
import { connectLinear, mapScopes } from './support.ts'

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const LOGIN = stubIssue({ identifier: 'ENG-42', title: 'Fix login', branchName: 'ada/eng-42-fix-login', state: { name: 'Todo', type: 'unstarted', color: '#ccc' } })

/** Linear's stub with `issues` in team Engineering, which a project maps, and workflows that can update them and open their worktrees. */
async function boot(issues: StubIssue[] = [LOGIN]) {
  const linear = await stubLinear()
  linear.state.workspaces.set('lin_api_acme', { teams: [{ id: 't-eng', name: 'Engineering' }], projects: [], issues })
  const sources = sourcesPlugin({ providers: [linearSource({ apiBase: linear.base })], refreshMs: 0 })
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  const { svc } = await bootWithAgents({
    sections: [sources.contextSection],
    tools: sources.agentTools,
    plugins: (agents) => {
      const workflows = workflowsPlugin({ home, agents })
      sources.offerSteps(workflows)
      return [sources, workflows]
    },
  })
  close = async () => {
    await svc.close()
    await linear.close()
  }
  const conn = await connectLinear(svc)
  const project = await addProject(svc, await initRepo())
  await mapScopes(svc, project, conn, ['team:t-eng'])
  const [main] = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  return { svc, linear, conn, project, main: main!, ...runs(svc, main!) }
}

function runs(svc: TestService, main: Worktree) {
  const read = async (runId: string) => (await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
  return {
    write(file: string, text: string) {
      mkdirSync(join(main.path, '.gouda', 'workflows'), { recursive: true })
      writeFileSync(join(main.path, '.gouda', 'workflows', `${file}.toml`), text)
    },
    async run(file: string, issue: string) {
      const res = await svc.post(`/v1/worktrees/${main.id}/workflow-runs`, { workflowId: `repo:${file}`, inputs: { issue } })
      expect(res.status).toBe(201)
      const id = (res.body as WorkflowRunDetail).id
      return waitFor(async () => {
        const run = await read(id)
        return ['done', 'failed', 'cancelled', 'safety-rail'].includes(run.status) ? run : null
      })
    },
  }
}

const flow = (steps: string) => `format_version = 1\nname = "Pick up"\n\n[[inputs]]\nname = "issue"\nfor = "issue"\nrequired = true\n${steps}`

const update = (settings: string) => flow(`
[[steps]]
id = "update"
name = "Update"
kind = "sources:update-issue"
[steps.with]
issue = "\${inputs.issue}"
${settings}
`)

test('Update an issue assigns it to whoever connected, moves it to its team’s first started state, and comments with an id a retry would post again', async () => {
  const { linear, write, run } = await boot()
  write('pick-up', update('assignee = "me"\nstate = "started"\ncomment = "Picking up ${inputs.issue}."'))

  const done = await run('pick-up', 'eng-42')

  expect(done.status).toBe('done')
  expect(done.steps[0]).toMatchObject({
    result: 'ENG-42 is assigned to Ada Lovelace, In Progress. Commented on it.',
    structured: { identifier: 'ENG-42', title: 'Fix login', url: LOGIN.url, assignee: 'Ada Lovelace', state: 'In Progress', commented: true },
  })
  expect(linear.state.updates).toEqual([{ id: 'uuid-ENG-42', input: { assigneeId: 'user-lin_api_acme', stateId: 's-progress' } }])
  expect(linear.state.comments.map((c) => c.input)).toEqual([{ issueId: 'uuid-ENG-42', body: 'Picking up eng-42.', id: linearCommentId(`${done.id}:update`) }])
})

test('an issue already in a state of the kind asked for stays where it is, and a state its team doesn’t have fails the step with the ones it does', async () => {
  const review = stubIssue({ identifier: 'ENG-7', state: { name: 'In Review', type: 'started', color: '#ccc' } })
  const { linear, write, run } = await boot([review])
  write('start', update('state = "started"'))
  write('ship', update('state = "Shipping"'))

  const stays = await run('start', 'ENG-7')
  expect(stays.steps[0]).toMatchObject({ status: 'done', structured: { state: 'In Review', assignee: null, commented: false } })
  expect(linear.state.updates).toEqual([])

  const unknown = await run('ship', 'ENG-7')
  expect(unknown.steps[0]).toMatchObject({
    status: 'failed',
    error: "Couldn’t update ENG-7: The issue's team has no state called Shipping. Its states are Backlog, Todo, In Progress, In Review, Done, Canceled.",
  })
})

test('an issue outside the teams the project shows is not found, and a step that changes nothing is refused', async () => {
  const { svc, main, write, run } = await boot([LOGIN, stubIssue({ identifier: 'OPS-1', team: { id: 't-ops', key: 'OPS', name: 'Ops' } })])
  write('assign', update('assignee = "me"'))
  write('nothing', update(''))

  expect((await run('assign', 'OPS-1')).steps[0]).toMatchObject({ status: 'failed', error: "Couldn’t update OPS-1: There's no issue OPS-1 in this project's sources." })
  const { errors } = (await svc.get(`/v1/worktrees/${main.id}/workflows`)).body as { errors: Array<{ file: string; message: string }> }
  expect(errors.find((e) => e.file === 'nothing')?.message).toContain('changes nothing. Give it an assignee, a state or a comment.')
})

test('Open the issue’s worktree starts one on Linear’s branch, linked to the issue, an agent step works there, and a second run finds it', async () => {
  const { svc, conn, write, run } = await boot()
  write('investigate', flow(`
[[steps]]
id = "open"
name = "Open"
kind = "sources:issue-worktree"
[steps.with]
issue = "\${inputs.issue}"

[[steps]]
id = "look"
name = "Look"
prompt = "echo looked"
worktree = { step = "open", pointer = "/worktreeId" }
`))

  const first = await run('investigate', 'ENG-42')

  expect(first.status).toBe('done')
  const opened = first.steps[0]!.structured as { worktreeId: string }
  expect(first.steps[0]).toMatchObject({
    result: 'Started ENG-42 Fix login for ENG-42.',
    structured: { name: 'ENG-42 Fix login', branch: 'ada/eng-42-fix-login', created: true, identifier: 'ENG-42', title: 'Fix login', url: LOGIN.url },
  })
  expect(first.steps[1]).toMatchObject({ status: 'done', worktreeId: opened.worktreeId, result: 'looked' })
  const links = (await svc.get(`/v1/worktrees/${opened.worktreeId}/links`)).body as SourceLink[]
  expect(links.map((link) => [link.identifier, link.connectionId])).toEqual([['ENG-42', conn.id]])
  const made = ((await svc.get('/v1/worktrees')).body as Worktree[]).find((w) => w.id === opened.worktreeId)
  expect(made?.origin).toEqual({ kind: 'issue', provider: 'linear', identifier: 'ENG-42' })

  const second = await run('investigate', 'ENG-42')
  expect(second.steps[0]).toMatchObject({ result: 'ENG-42 is in ENG-42 Fix login.', structured: { worktreeId: opened.worktreeId, created: false } })
})

test('a state is a kind of state, the first of its kind by position, or a state’s name in any case', () => {
  expect(linearStateFor('started', 'unstarted', STUB_STATES)).toBe('s-progress')
  expect(linearStateFor(' Started ', 'started', STUB_STATES)).toBeNull()
  expect(linearStateFor('in review', 'started', STUB_STATES)).toBe('s-review')
  expect(() => linearStateFor('triage', 'unstarted', STUB_STATES)).toThrow("The issue's team has no triage state.")
})
