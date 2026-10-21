import { describe, expect, it } from 'vitest'
import type { WorkflowDef } from './contract.ts'
import { hasTomlComments, parseWorkflowToml, writeWorkflowToml } from './toml.ts'

// The writer's contract is a round trip: whatever the parser read out of a file, writing it and
// reading it again gives the same definition back, and writing that gives the same text.
const roundTrip = (text: string) => {
  const parsed = parseWorkflowToml(text, 'fixture')
  const written = writeWorkflowToml(parsed)
  const again = parseWorkflowToml(written, 'fixture')
  expect(again).toEqual(parsed)
  expect(writeWorkflowToml(again)).toBe(written)
  return { parsed, written }
}

describe('reading a workflow file', () => {
  it('refuses a file without format_version = 1', () => {
    expect(() => parseWorkflowToml('[[steps]]\nid = "work"\nname = "Work"\nprompt = "Do it"\n', 'old'))
      .toThrow('Incompatible workflow. Set format_version = 1 before loading it.')
    expect(() => parseWorkflowToml('format_version = 2\n[[steps]]\nid = "work"\n', 'new')).toThrow(/format_version = 1/)
  })

  it('refuses a file with no steps, a step with no id, and bad schema JSON', () => {
    expect(() => parseWorkflowToml('format_version = 1\nname = "w"\n', 'w')).toThrow('no [[steps]] declared')
    expect(() => parseWorkflowToml('format_version = 1\n[[steps]]\nname = "Build"\n', 'w')).toThrow("step 'Build' needs an id")
    expect(() => parseWorkflowToml('format_version = 1\n[[steps]]\nid = "a"\nschema_json = "{nope"\n', 'w')).toThrow("step 'a' schema_json is not valid JSON")
    expect(() => parseWorkflowToml('format_version = 1\n[[steps]]\nid = "a"\nschema_json = "[1]"\n', 'w')).toThrow("step 'a' schema_json must be a JSON object")
  })

  it('reports malformed TOML', () => {
    expect(() => parseWorkflowToml('format_version = = 1', 'w')).toThrow()
  })

  it('names the workflow after its file when it has no name, a step after its id, and defaults the kind to agent', () => {
    const def = parseWorkflowToml('format_version = 1\n[[steps]]\nid = "build"\n', 'nightly')
    expect(def).toMatchObject({ name: 'nightly', steps: [{ id: 'build', name: 'build', kind: 'agent' }] })
  })

  it('reads the graph, typed inputs, branches, limits and a contributed kind', () => {
    const parsed = parseWorkflowToml(`
format_version = 1
name = "everything"
posture = "autonomous"
max_concurrency = 2
max_wall_time_ms = 600000
max_children = 120

[[inputs]]
name = "issue"
schema_json = '{"type":"string"}'
description = "The bug report"
required = true
for = "issue"

[[inputs]]
name = "focus"
schema_json = '{"type":"string"}'
default_json = '"the parser"'

[[inputs]]
name = "note"
label = "Note"
default = "none"

[[steps]]
id = "reproduce"
name = "Reproduce"
after = []
inputs = "none"
timeout_ms = 30000
prompt = "Reproduce it."
schema_json = '{"type":"object"}'

[[steps]]
id = "tests"
name = "Run the tests"
after = []
kind = "terminal:command"
[steps.with]
command = "pnpm test"
timeoutMs = 120000
allowFailure = true

[[steps]]
id = "route"
name = "route"
kind = "decide"
after = ["reproduce", "tests"]
prompt = "Which way?"
[steps.branches]
yes = "ship"
no = "stop"

[[steps]]
id = "ship"
name = "ship"
after = ["route"]
prompt = "Ship it."

[[steps]]
id = "stop"
name = "stop"
after = ["route"]
kind = "gate-human"

[[steps]]
id = "green"
name = "green"
kind = "gate-policy"
policy = "checks-green"
wait_minutes = 90

[[steps]]
id = "fix"
name = "fix"
kind = "ci-loop"
max_iterations = 4
`, 'fixture')
    expect(parsed).toMatchObject({ name: 'everything', posture: 'autonomous', maxConcurrency: 2, maxWallTimeMs: 600000, maxChildren: 120 })
    expect(parsed.inputs).toEqual([
      { name: 'issue', label: undefined, schema: { type: 'string' }, description: 'The bug report', required: true, for: 'issue' },
      { name: 'focus', label: undefined, schema: { type: 'string' }, default: 'the parser', description: undefined },
      { name: 'note', label: 'Note', default: 'none', description: undefined },
    ])
    expect(parsed.steps.map((step) => [step.id, step.kind, step.after])).toEqual([
      ['reproduce', 'agent', []],
      ['tests', 'terminal:command', []],
      ['route', 'decide', ['reproduce', 'tests']],
      ['ship', 'agent', ['route']],
      ['stop', 'gate-human', ['route']],
      ['green', 'gate-policy', undefined],
      ['fix', 'ci-loop', undefined],
    ])
    expect(parsed.steps[0]).toMatchObject({ inputs: 'none', timeoutMs: 30000, prompt: 'Reproduce it.', schema: { type: 'object' } })
    expect(parsed.steps[1]!.with).toEqual({ command: 'pnpm test', timeoutMs: 120000, allowFailure: true })
    expect(parsed.steps[2]!.branches).toEqual({ yes: 'ship', no: 'stop' })
    expect(parsed.steps[5]).toMatchObject({ policy: 'checks-green', wait: undefined, waitMinutes: 90 })
    expect(parsed.steps[6]!.maxIterations).toBe(4)
  })

  it('reads triggers as written, leaving what is wrong with them to validation', () => {
    const parsed = parseWorkflowToml(`
format_version = 1

[[inputs]]
name = "pr"

[[triggers]]
on = "pr-opened"
branches = ["feature/*"]
with = { pr = { event = "/pr/number", as = "text" } }

[[triggers]]
on = "someday"

[[triggers]]
on = "schedule"
weekly = "mon 09:00"
timezone = "Pacific/Auckland"

[[triggers]]
on = "schedule"
every = 30
daily = "09:00"

[[steps]]
id = "work"
`, 'w')
    expect(parsed.triggers).toEqual([
      { on: 'pr-opened', branches: ['feature/*'], with: { pr: { event: '/pr/number', as: 'text' } } },
      { on: 'someday' },
      { on: 'schedule', weekly: 'mon 09:00', timezone: 'Pacific/Auckland' },
      { on: 'schedule', every: 30, daily: '09:00' },
    ])
    expect(() => parseWorkflowToml('format_version = 1\ntriggers = [1]\n[[steps]]\nid = "a"\n', 'w')).toThrow('trigger 1 must be a table')
  })
})

describe('writing a definition as TOML', () => {
  it('lays a workflow out as its settings, budget, inputs, outputs, triggers and steps, in that order', () => {
    const def: WorkflowDef = {
      formatVersion: 1,
      name: 'Ship',
      posture: 'gated',
      maxConcurrency: 2,
      maxChildren: 10,
      maxWallTimeMs: 600000,
      budget: { maxCostUsd: 1.5, maxTurns: 10 },
      inputs: [{ name: 'issue', schema: { type: 'string' }, required: true }],
      outputs: [{ name: 'summary', schema: { type: 'string' }, from: { step: 'work', pointer: '/summary' } }],
      triggers: [{ id: 'opened', on: 'pr-opened', branches: ['feature/*'], with: { issue: { event: '/pr/title' } } }],
      steps: [
        { id: 'work', name: 'Work', kind: 'agent', after: [], prompt: 'Fix it.', budget: { maxTurns: 3 } },
        { id: 'run', name: 'Run', kind: 'terminal:command', with: { command: 'pnpm test', allowFailure: true } },
      ],
    }
    expect(writeWorkflowToml(def)).toBe(`format_version = 1
name = "Ship"
posture = "gated"
max_concurrency = 2
max_children = 10
max_wall_time_ms = 600000

[budget]
max_cost_usd = 1.5
max_turns = 10

[[inputs]]
name = "issue"
required = true
schema_json = '{"type":"string"}'

[[outputs]]
name = "summary"
schema_json = '{"type":"string"}'
from = { step = "work", pointer = "/summary" }

[[triggers]]
id = "opened"
on = "pr-opened"
branches = ["feature/*"]

[triggers.with]
issue = { event = "/pr/title" }

[[steps]]
id = "work"
name = "Work"
kind = "agent"
after = []
budget = { max_turns = 3 }
prompt = "Fix it."

[[steps]]
id = "run"
name = "Run"
kind = "terminal:command"

[steps.with]
command = "pnpm test"
allowFailure = true
`)
    expect(parseWorkflowToml(writeWorkflowToml(def), 'ship')).toEqual(def)
  })

  it('round trips settings and a workflow budget, keeping a limit it doesn’t know as written', () => {
    roundTrip(`
format_version = 1
name = "settings"
posture = "autonomous"
max_concurrency = 3
max_children = 0
max_wall_time_ms = 1000
[budget]
max_cost_usd = 2.25
max_input_tokens = 50000
max_output_tokens = 8000
max_turns = 4
tokens = 9
[[steps]]
id = "a"
`)
    const { written } = roundTrip('format_version = 1\nbudget = "lots"\n[[steps]]\nid = "a"\n')
    expect(written).toContain('budget = "lots"')
  })

  it('round trips typed and untyped inputs, with their defaults, labels and descriptions', () => {
    const { parsed } = roundTrip(`
format_version = 1
[[inputs]]
name = "issue"
label = "Issue"
description = "The bug report"
required = true
schema_json = '{"type":"string"}'
[[inputs]]
name = "level"
schema_json = '{"type":"string","enum":["low","high"]}'
default_json = '"low"'
[[inputs]]
name = "count"
schema_json = '{"type":"number"}'
default_json = 'null'
[[inputs]]
name = "note"
default = "none"
[[steps]]
id = "a"
`)
    expect(parsed.inputs![2]!.default).toBeNull()
  })

  it('round trips outputs, including ones whose binding or schema is wrong', () => {
    roundTrip(`
format_version = 1
[[outputs]]
name = "summary"
schema_json = '{"type":"object","properties":{"ok":{"type":"boolean"}}}'
from = { step = "a", pointer = "/result", fallback = "none", as = "json-text" }
required = false
[[outputs]]
name = "bad"
from = 42
[[outputs]]
from = { literal = [1, "two", { three = 3 }] }
[[steps]]
id = "a"
`)
  })

  it('round trips triggers, and what is wrong with them', () => {
    const { parsed } = roundTrip(`
format_version = 1
[[triggers]]
id = "on-pr"
on = "pr-opened"
branches = ["feature/*", "fix/*"]
with = { pr = { event = "/pr/number", as = "text" }, "two words" = { literal = true } }
[[triggers]]
on = "someday"
branches = "main"
with = "nothing"
[[triggers]]
branches = []
[[triggers]]
id = "nightly"
on = "schedule"
daily = "02:30"
timezone = "Europe/London"
with = { slot = { event = "/schedule/dueAt" } }
[[triggers]]
on = "schedule"
every = "2h"
weekly = 3
timezone = ""
branches = ["main"]
[[triggers]]
on = "checks-failed"
authors = ["octocat"]
draft = false
labels = ["needs-review", "ui"]
[[steps]]
id = "a"
`)
    expect(parsed.triggers!.slice(3)).toEqual([
      { id: 'nightly', on: 'schedule', daily: '02:30', timezone: 'Europe/London', with: { slot: { event: '/schedule/dueAt' } } },
      { on: 'schedule', branches: ['main'], every: '2h', weekly: 3, timezone: '' },
      { on: 'checks-failed', authors: ['octocat'], draft: false, labels: ['needs-review', 'ui'] },
    ])
  })

  it('round trips the graph: an absent after, an empty one, and edges', () => {
    const { written, parsed } = roundTrip(`
format_version = 1
[[steps]]
id = "a"
after = []
[[steps]]
id = "b"
[[steps]]
id = "c"
name = "Join"
after = ["a", "b"]
`)
    expect(parsed.steps.map((step) => step.after)).toEqual([[], undefined, ['a', 'b']])
    expect(written).toContain('after = []')
  })

  it('round trips an agent step’s prompt, schema, inputs, timeout, isolation and budget', () => {
    roundTrip(`
format_version = 1
[[steps]]
id = "a"
inputs = "template"
timeout_ms = 30000
isolation = "worktree"
prompt = "Do it."
schema_json = '{"type":"object","required":["ok"]}'
budget = { max_cost_usd = 0.5, max_turns = 2, max_input_tokens = -1, max_output_tokens = "lots", oops = 1 }
`)
  })

  it('writes a multi-line prompt as a literal block, so `${…}` survives unescaped', () => {
    const { written } = roundTrip(`
format_version = 1
[[steps]]
id = "look"
prompt = """
Reproduce the issue below.
\${inputs.issue}
Then say what you saw.
"""
`)
    expect(written).toContain("prompt = '''\nReproduce the issue below.\n${inputs.issue}\nThen say what you saw.'''\n")
    expect(written).not.toContain('\\n')
  })

  it('survives a prompt holding replacement-pattern characters', () => {
    const { parsed } = roundTrip(`
format_version = 1
[[steps]]
id = "quote"
prompt = """
echo $' and $& and $\` here
second line
"""
`)
    expect(parsed.steps[0]!.prompt).toContain("$'")
  })

  it('falls back to a quoted string when a literal block or literal string cannot hold the text', () => {
    const text = writeWorkflowToml({ formatVersion: 1, name: 'edge', steps: [
      { id: 'a', name: 'a', kind: 'agent', prompt: "one\ntwo '''" },
      { id: 'b', name: 'b', kind: 'agent', prompt: "it's \"quoted\" \\ here" },
      { id: 'c', name: 'c', kind: 'agent', prompt: 'carriage\r\nreturn\u0001' },
    ] })
    expect(text).toContain('prompt = "one\\ntwo')
    expect(text).toContain('prompt = "it\'s \\"quoted\\" \\\\ here"')
    expect(text).toContain('prompt = "carriage\\r\\nreturn\\u0001"')
    const steps = parseWorkflowToml(text, 'edge').steps
    expect(steps.map((step) => step.prompt)).toEqual(["one\ntwo '''", "it's \"quoted\" \\ here", 'carriage\r\nreturn\u0001'])
  })

  it('round trips decide, gate and ci-loop steps', () => {
    roundTrip(`
format_version = 1
[[steps]]
id = "route"
kind = "decide"
prompt = "Which way?"
budget = { max_turns = 1 }
[steps.branches]
yes = "ship"
"not yet" = "stop"
[[steps]]
id = "ship"
after = ["route"]
[[steps]]
id = "stop"
kind = "gate-human"
after = ["route"]
[[steps]]
id = "green"
kind = "gate-policy"
policy = "checks-green"
wait = false
wait_minutes = 30
[[steps]]
id = "fix"
kind = "ci-loop"
max_iterations = 4
`)
  })

  it('round trips an if step’s condition, nested or a single comparison, or wrong', () => {
    const { written } = roundTrip(`
format_version = 1
[[steps]]
id = "check"
kind = "if"
condition = { all = [{ left = { input = "target" }, op = "eq", right = { literal = "main" } }, { any = [{ left = { step = "a", pointer = "/n" }, op = "gt", right = { literal = 2.5 } }, { left = { item = "/x" }, op = "missing" }] }] }
branches = { true = "ship", otherwise = "hold" }
[[steps]]
id = "single"
kind = "if"
condition = { left = { step = "check" }, op = "present" }
[[steps]]
id = "empty"
kind = "if"
condition = { all = [] }
[[steps]]
id = "wrong"
kind = "if"
condition = "yes"
`)
    expect(written).toContain('[steps.condition]\nall = [\n  { left = { input = "target" }, op = "eq", right = { literal = "main" } },\n')
    expect(written).toContain('condition = "yes"')
  })

  it('round trips workflow and for-each steps: the child, the worktree it runs in, items, item key, title and title bindings', () => {
    const { parsed } = roundTrip(`
format_version = 1
[[steps]]
id = "child"
kind = "workflow"
workflow = "check"
isolation = "shared"
worktree = { step = "checkout", pointer = "/worktreeId" }
[steps.with]
target = { input = "target" }
[[steps]]
id = "each"
kind = "for-each"
workflow = "fix"
items = { step = "plan", pointer = "/tests" }
item_key = ""
title = "Fix \${label}"
title_with = { label = { item = "/label" } }
[steps.with]
key = { item = "/id" }
[[steps]]
id = "odd"
kind = "for-each"
item_key = 7
title_with = "nope"
`)
    expect(parsed.steps[0]!.worktree).toEqual({ step: 'checkout', pointer: '/worktreeId' })
    expect(parsed.steps[1]!.itemKey).toBe('')
  })

  it('round trips a contributed kind’s with table, whatever it holds', () => {
    roundTrip(`
format_version = 1
[[steps]]
id = "q"
kind = "database:query"
[steps.with]
sql = """
select *
from users
"""
limit = 10
ratio = 0.25
"odd key" = "x"
env = { A = "1", nested = { deep = [1, 2] } }
rows = [{ id = 1 }, { id = 2 }]
flags = [true, false]
`)
  })

  it('refuses a null, which TOML can’t hold', () => {
    expect(() => writeWorkflowToml({ formatVersion: 1, name: 'n', steps: [{ id: 'a', name: 'a', kind: 'if', condition: { left: { literal: null }, op: 'missing' } }] }))
      .toThrow('TOML can’t hold null')
  })
})

it('finds a comment only outside strings', () => {
  expect(hasTomlComments('name = "a"\n# why\n')).toBe(true)
  expect(hasTomlComments('name = "a" # why\n')).toBe(true)
  expect(hasTomlComments('name = "#1 \\" # still a string"\nid = \'#\'\n')).toBe(false)
  expect(hasTomlComments('prompt = """\n# a heading\n"""\nsql = \'\'\'\n# too\n\'\'\'\n')).toBe(false)
  expect(hasTomlComments('prompt = """\n# a heading\n"""  # but this\n')).toBe(true)
  expect(hasTomlComments(writeWorkflowToml({ formatVersion: 1, name: '#1', steps: [{ id: 'a', name: 'a', kind: 'agent', prompt: '# Plan\n${inputs.x}' }] }))).toBe(false)
})
