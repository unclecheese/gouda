import { describe, expect, it } from 'vitest'
import { parseWorkflowToml, writeWorkflowToml } from './toml.ts'

// The writer's contract is a round trip, not a shape: whatever the parser read out of a file,
// writing it and reading it again must give the same definition back.
const roundTrip = (text: string) => {
  const parsed = parseWorkflowToml(text, 'fixture')
  const written = writeWorkflowToml(parsed)
  const again = parseWorkflowToml(written, 'fixture')
  return { parsed, written, again }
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
})

describe('writing a definition back as TOML', () => {
  it('round trips the graph, typed inputs, branches, limits and a contributed kind', () => {
    const { parsed, again } = roundTrip(`
format_version = 1
name = "everything"
posture = "autonomous"
max_concurrency = 2
max_wall_time_ms = 600000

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
`)
    expect(again).toEqual(parsed)
    expect(parsed.steps[0]!.after).toEqual([])
    expect(parsed.inputs).toHaveLength(3)
    expect(parsed.steps[1]!.with).toEqual({ command: 'pnpm test', timeoutMs: 120000, allowFailure: true })
  })

  it('writes a multi-line prompt as a literal block, so `${…}` survives unescaped', () => {
    const { written, parsed, again } = roundTrip(`
format_version = 1
name = "templated"
[[inputs]]
name = "issue"
schema_json = '{"type":"string"}'

[[steps]]
id = "look"
name = "look"
prompt = """
Reproduce the issue below.
\${inputs.issue}
Then say what you saw.
"""
`)
    expect(written).toContain("prompt = '''")
    expect(written).toContain('${inputs.issue}')
    expect(written).not.toContain('\\n')
    expect(again).toEqual(parsed)
  })

  // `$'` is a special sequence in a JavaScript replacement string, and the marker swap is a replace.
  it('survives a prompt holding replacement-pattern characters', () => {
    const { parsed, again } = roundTrip(`
format_version = 1
name = "awkward"
[[steps]]
id = "quote"
name = "quote"
prompt = """
echo $' and $& and $\` here
second line
"""
`)
    expect(again).toEqual(parsed)
    expect(parsed.steps[0]!.prompt).toContain("$'")
  })

  it('falls back to a quoted string when a literal block cannot hold the text', () => {
    const text = writeWorkflowToml({ formatVersion: 1, name: 'edge', steps: [{ id: 'a', name: 'a', prompt: "one\ntwo '''" }] })
    expect(text).toContain('prompt = "one\\ntwo')
    expect(parseWorkflowToml(text, 'edge').steps[0]!.prompt).toBe("one\ntwo '''")
  })
})
