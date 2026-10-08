import { describe, expect, it } from 'vitest'
import { parseWorkflowToml } from './toml.ts'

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

[[steps]]
id = "fix"
name = "fix"
kind = "ci-loop"
max_iterations = 4
`, 'fixture')
    expect(parsed).toMatchObject({ name: 'everything', posture: 'autonomous', maxConcurrency: 2, maxWallTimeMs: 600000, maxChildren: 120 })
    expect(parsed.inputs).toEqual([
      { name: 'issue', label: undefined, schema: { type: 'string' }, description: 'The bug report', required: true },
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
    expect(parsed.steps[5]!.policy).toBe('checks-green')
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

[[steps]]
id = "work"
`, 'w')
    expect(parsed.triggers).toEqual([
      { on: 'pr-opened', branches: ['feature/*'], with: { pr: { event: '/pr/number', as: 'text' } } },
      { on: 'someday' },
    ])
    expect(() => parseWorkflowToml('format_version = 1\ntriggers = [1]\n[[steps]]\nid = "a"\n', 'w')).toThrow('trigger 1 must be a table')
  })
})
