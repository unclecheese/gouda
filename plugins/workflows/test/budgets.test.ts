import { expect, test } from 'vitest'
import type { WorkflowListing } from '../src/contract.ts'
import { boot } from './support.ts'

test('a workflow and its agent, decide and ci-loop steps read their budgets', async () => {
  const { svc, worktree, write } = await boot()
  write('capped', `
format_version = 1
name = "Capped"

[budget]
max_cost_usd = 1.5
max_turns = 10
max_input_tokens = 50000
max_output_tokens = 8000

[[steps]]
id = "plan"
prompt = "Plan it"
budget = { max_cost_usd = 0.5, max_turns = 2 }

[[steps]]
id = "judge"
kind = "decide"
prompt = "Ship?"
branches = { default = "fix" }
budget = { max_output_tokens = 100 }

[[steps]]
id = "fix"
kind = "ci-loop"
budget = { max_input_tokens = 1000 }
`)

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors).toEqual([])
  expect(workflows[0]!.budget).toEqual({ maxCostUsd: 1.5, maxTurns: 10, maxInputTokens: 50000, maxOutputTokens: 8000 })
  expect(workflows[0]!.steps.map((step) => step.budget)).toEqual([{ maxCostUsd: 0.5, maxTurns: 2 }, { maxOutputTokens: 100 }, { maxInputTokens: 1000 }])
})

test('a budget with a limit that isn’t one, a key it doesn’t know, or on a step that asks no agent is an error row', async () => {
  const { svc, worktree, write } = await boot()
  write('bad', `
format_version = 1
name = "Bad"

[budget]
max_cost_usd = 0
max_turns = 1.5
max_tokens = 10

[[steps]]
id = "plan"
prompt = "Plan it"
budget = { max_input_tokens = -1, max_output_tokens = "lots" }

[[steps]]
id = "wait"
kind = "gate-human"
budget = { max_turns = 1 }

[[steps]]
id = "odd"
prompt = "Odd"
budget = 3
`)

  const { errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors.map((error) => error.message.split('\n'))).toEqual([[
    'budget max_cost_usd must be a positive number',
    'budget max_turns must be a positive integer',
    'budget cannot take max_tokens',
    "step 'plan' budget max_input_tokens must be a positive integer",
    "step 'plan' budget max_output_tokens must be a positive integer",
    "step 'wait' is a 'gate-human' step, which cannot take a budget",
    "step 'odd' budget must be a table",
  ]])
})
