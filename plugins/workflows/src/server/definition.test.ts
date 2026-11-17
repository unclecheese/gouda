import { describe, expect, it } from 'vitest'
import type { WorkflowDef, WorkflowStepDef } from '../contract.ts'
import { workflowEdges } from '../workflow-edges.ts'
import { resolveWorkflowInputs, validateWorkflow } from './definition.ts'
import { builtinStepKinds, validationCatalog } from './kinds.ts'

const catalog = validationCatalog(builtinStepKinds())

type Draft = Omit<WorkflowDef, 'formatVersion' | 'steps'> & { steps: Array<Omit<WorkflowStepDef, 'id' | 'kind'> & { id?: string; kind?: string }> }

const check = (def: Draft) => validateWorkflow({
  ...def,
  formatVersion: 1,
  steps: def.steps.map((step, index) => ({
    id: step.id ?? (/^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(step.name) ? step.name : `step-${index + 1}`),
    kind: 'agent',
    ...step,
  })),
}, catalog)

describe('a definition', () => {
  it('names a kind nobody provides, and the plugin a contributed one needs', () => {
    expect(check({ name: 'w', steps: [{ name: 'send', kind: 'mail:send', with: { to: 'x' } }, { name: 'spread', kind: 'fan-out' }] })).toEqual([
      "Step 'send' cannot run. Plugin 'mail' does not provide workflow step 'mail:send'.",
      "Step 'spread' has unknown kind 'fan-out'.",
    ])
  })

  it('takes one input for a pull request, as a number or text, and one for an issue, as text', () => {
    const inputs = [
      { name: 'pr', for: 'pr' as const, schema: { type: 'number' as const } },
      { name: 'again', for: 'pr' as const },
      { name: 'issue', for: 'issue' as const, schema: { type: 'number' as const } },
      { name: 'odd', for: 'branch' as never },
    ]
    expect(check({ name: 'w', inputs, steps: [{ name: 'a' }] })).toEqual([
      "input 'again' is for a pull request, as input 'pr' is",
      "input 'issue' is for an issue, so it must be string",
      'input \'odd\' for must be "pr" or "issue"',
    ])
  })

  it('reports a definition with no steps', () => {
    expect(check({ name: 'Untitled workflow', steps: [] })).toEqual(['workflow has no steps'])
  })

  it('reports an obsolete definition format with an actionable diagnostic', () => {
    expect(validateWorkflow({ formatVersion: 2, name: 'Old workflow', steps: [{ id: 'work', name: 'work', kind: 'agent' }] } as unknown as WorkflowDef, catalog))
      .toContain('Incompatible workflow. Set format_version = 1.')
  })

  it('holds concurrency to 1–4, child runs to 1–200 and wall time and timeouts to positive integers', () => {
    const problems = check({ name: 'w', maxConcurrency: 5, maxChildren: 201, maxWallTimeMs: -1, posture: 'reckless' as never, steps: [{ name: 'a', timeoutMs: 1.5 }] })
    expect(problems).toEqual([
      "posture must be 'gated' or 'autonomous'",
      'max_concurrency must be an integer from 1 to 4',
      'max_children must be an integer from 1 to 200',
      'max_wall_time_ms must be a positive integer',
      "step 'a' timeout_ms must be a positive integer",
    ])
  })

  it('refuses a repeated step id', () => {
    expect(check({ name: 'w', steps: [{ id: 'a', name: 'one' }, { id: 'a', name: 'two' }] })).toContain("step id 'a' is declared more than once")
  })
})

describe('the derived graph', () => {
  it('reads an absent after as the step before it, and an empty one as a root', () => {
    const edges = workflowEdges([{ id: 'a' }, { id: 'b' }, { id: 'c', after: [] }, { id: 'd', after: ['a', 'c'] }])
    expect([...edges]).toEqual([['a', []], ['b', ['a']], ['c', []], ['d', ['a', 'c']]])
  })

  it('names the cycle it found', () => {
    const problems = check({ name: 'loop', steps: [{ name: 'a', after: ['b'] }, { name: 'b', after: ['a'] }] })
    expect(problems.join('\n')).toContain('has a cycle: a → b → a')
  })

  it('refuses an after that names an unknown step or the step itself', () => {
    const problems = check({ name: 'w', steps: [{ name: 'a', after: ['ghost'] }, { name: 'b', after: ['b'] }] })
    expect(problems).toContain("step 'a' waits on unknown step 'ghost'")
    expect(problems).toContain("step 'b' waits on itself")
  })
})

describe('template references follow the graph, not the list', () => {
  it('refuses a reference to a step that is not a predecessor', () => {
    // `later` is declared after `first`, so it can never have run.
    const problems = check({ name: 'w', steps: [{ name: 'first', prompt: '${steps.later.output}' }, { name: 'later' }] })
    expect(problems.join('\n')).toContain("references 'later', which is not one of its predecessors")
  })

  it('refuses a reference to a parallel sibling', () => {
    const problems = check({
      name: 'w',
      steps: [
        { name: 'left', after: [] },
        { name: 'right', after: [], prompt: 'Read ${steps.left.output}' },
      ],
    })
    expect(problems.join('\n')).toContain("references 'left', which is not one of its predecessors")
  })

  it('accepts a reference to a predecessor two edges back', () => {
    expect(check({
      name: 'w',
      steps: [
        { name: 'one', after: [] },
        { name: 'two', after: ['one'] },
        { name: 'three', after: ['two'], prompt: '${steps.one.output}' },
      ],
    })).toEqual([])
  })

  it('reads a field of a predecessor with structured output, and nothing deeper in one without', () => {
    const steps = [
      { name: 'count', schema: { type: 'object', properties: { commits: { type: 'object' } } } },
      { name: 'plain', after: ['count'] },
      { name: 'tell', kind: 'agent', after: ['plain'], with: { body: 'Added ${steps.count.output.commits.total}, ${steps.count.output.commits.0}' } },
    ]
    expect(check({ name: 'w', steps })).toEqual([])
    expect(check({ name: 'w', steps: [...steps, { name: 'last', after: ['tell'], prompt: '${steps.plain.output.summary}' }] }))
      .toEqual(["step 'last' reads a field of 'plain', which has no structured output"])
    expect(check({ name: 'w', steps: [...steps, { name: 'last', after: ['tell'], prompt: '${steps.count.output.__proto__} ${steps.count.output.} ${steps.count.output..x}' }] })).toEqual([
      "step 'last' has invalid template expression '${steps.count.output.}'",
      "step 'last' has invalid template expression '${steps.count.output..x}'",
      "step 'last' has invalid template expression '${steps.count.output.__proto__}'",
    ])
  })

  it('takes the worktree’s path and branch and its pull request’s number, and nothing else of them', () => {
    expect(check({ name: 'w', steps: [{ name: 'go', kind: 'agent', prompt: 'In ${worktree.path} on ${worktree.branch}, review #${pr.number}.' }] })).toEqual([])
    expect(check({ name: 'w', steps: [{ name: 'go', kind: 'agent', prompt: '${worktree.name} ${pr.url} ${worktree.}' }] })).toEqual([
      "step 'go' has invalid template expression '${worktree.name}'",
      "step 'go' has invalid template expression '${pr.url}'",
      "step 'go' has invalid template expression '${worktree.}'",
    ])
  })

  it('checks a with table one level deep', () => {
    const problems = check({ name: 'w', steps: [{ name: 'call', kind: 'agent', with: { url: '${steps.ghost.output}/x', retries: 3 } }] })
    expect(problems.join('\n')).toContain("invalid template reference 'ghost'")
  })
})

describe('inputs', () => {
  it('refuses a reference to an input the definition does not declare', () => {
    const problems = check({ name: 'w', inputs: [{ name: 'issue', schema: { type: 'string' } }], steps: [{ name: 'a', prompt: '${inputs.issue} ${inputs.focus}' }] })
    expect(problems).toEqual(["step 'a' references undeclared input 'focus'"])
  })

  it('refuses a malformed input name and a malformed reference', () => {
    const problems = check({ name: 'w', inputs: [{ name: '2bad' }], steps: [{ name: 'a', prompt: '${inputs.}' }] })
    expect(problems.join('\n')).toContain("input 1 has an invalid name '2bad'")
    expect(problems.join('\n')).toContain("invalid template expression '${inputs.}'")
  })

  it('takes a string, number, boolean or enum schema, and a default that matches it', () => {
    expect(check({
      name: 'w',
      inputs: [
        { name: 'issue', schema: { type: 'string' } },
        { name: 'tries', schema: { type: 'number' }, default: 3 },
        { name: 'dry', schema: { type: 'boolean' }, default: false },
        { name: 'env', schema: { type: 'string', enum: ['staging', 'production'] }, default: 'staging' },
      ],
      steps: [{ name: 'a' }],
    })).toEqual([])
    expect(check({
      name: 'w',
      inputs: [
        { name: 'list', schema: { type: 'array' } as never },
        { name: 'tries', schema: { type: 'number' }, default: 'many' },
        { name: 'env', schema: { type: 'string', enum: ['staging'] }, default: 'production' },
      ],
      steps: [{ name: 'a' }],
    })).toEqual([
      "input 'list' schema type must be string, number or boolean",
      "input 'tries' default must be a number",
      "input 'env' default must be one of staging",
    ])
  })
})

describe('the values a run starts with', () => {
  it('fills a default, keeps a supplied value, and refuses what it cannot resolve', () => {
    const def: WorkflowDef = {
      formatVersion: 1,
      name: 'w',
      inputs: [{ name: 'issue', required: true }, { name: 'focus', default: 'anything' }],
      steps: [{ id: 'a', name: 'a', kind: 'agent' }],
    }
    expect(resolveWorkflowInputs(def, { issue: 'It crashes' })).toEqual({ issue: 'It crashes', focus: 'anything' })
    expect(() => resolveWorkflowInputs(def, {})).toThrow("needs a value for input 'issue'")
    expect(() => resolveWorkflowInputs(def, { issue: '  ' })).toThrow("needs a value for input 'issue'")
    expect(() => resolveWorkflowInputs(def, { issue: 'x', other: 'y' })).toThrow("has no input 'other'")
  })

  it('holds a value to its schema, and leaves an optional input without a default out', () => {
    const def: WorkflowDef = {
      formatVersion: 1,
      name: 'w',
      inputs: [
        { name: 'tries', schema: { type: 'number' }, default: 3 },
        { name: 'dry', schema: { type: 'boolean' }, default: false },
        { name: 'env', schema: { type: 'string', enum: ['staging', 'production'] }, required: true },
        { name: 'note', schema: { type: 'string' } },
      ],
      steps: [{ id: 'a', name: 'a', kind: 'agent' }],
    }
    expect(resolveWorkflowInputs(def, { env: 'staging' })).toEqual({ tries: 3, dry: false, env: 'staging' })
    expect(resolveWorkflowInputs(def, { env: 'production', tries: 5, dry: true, note: 'hi' })).toEqual({ tries: 5, dry: true, env: 'production', note: 'hi' })
    expect(() => resolveWorkflowInputs(def, { env: 'staging', tries: '12px' })).toThrow("input 'tries' must be a number")
    expect(() => resolveWorkflowInputs(def, { env: 'staging', dry: 'yes' })).toThrow("input 'dry' must be a boolean")
    expect(() => resolveWorkflowInputs(def, { env: 'dev' })).toThrow("input 'env' must be one of staging, production")
    expect(() => resolveWorkflowInputs(def, { env: 'staging', note: { nested: true } })).toThrow("input 'note' must be a string")
  })

  it('lists every problem at once', () => {
    const def: WorkflowDef = { formatVersion: 1, name: 'w', inputs: [{ name: 'issue', required: true }], steps: [{ id: 'a', name: 'a', kind: 'agent' }] }
    expect(() => resolveWorkflowInputs(def, { stray: 1 })).toThrow("workflow 'w' has no input 'stray'\nworkflow 'w' needs a value for input 'issue'")
  })
})

describe('the agent-only fields', () => {
  it('refuses an inputs mode on a gate', () => {
    expect(check({ name: 'w', steps: [{ name: 'ok?', id: 'ok', kind: 'gate-human', inputs: 'none' }] }))
      .toEqual(["step 'ok?' is a 'gate-human' step, which cannot take inputs"])
  })

  it('refuses an inputs mode on a ci-loop, whose turns only ever read the failing checks', () => {
    expect(check({ name: 'w', steps: [{ name: 'fix', kind: 'ci-loop', inputs: 'append' }] }))
      .toEqual(["step 'fix' is a 'ci-loop' step, which cannot take inputs"])
  })

  it('accepts the inputs mode on an agent step', () => {
    expect(check({ name: 'w', steps: [{ name: 'a', inputs: 'none' }] })).toEqual([])
  })
})

describe('isolation', () => {
  it('lets an agent step run in a worktree of its own, and a later step read its branch', () => {
    expect(check({ name: 'w', steps: [{ name: 'spike', isolation: 'worktree' }, { name: 'go', kind: 'if', condition: { left: { step: 'spike', pointer: '/branch' }, op: 'present' }, branches: { true: 'yes', otherwise: 'no' } }, { name: 'yes' }, { name: 'no', after: ['go'] }] }))
      .toEqual([])
  })

  it('refuses it on a kind that can’t work apart, and a value that isn’t shared or worktree', () => {
    expect(check({ name: 'w', steps: [{ name: 'ok', kind: 'gate-human', isolation: 'worktree' }, { name: 'fix', kind: 'ci-loop', isolation: 'shared' }, { name: 'spike', isolation: 'fork' as never }] }))
      .toEqual([
        "step 'ok' is a 'gate-human' step, which can't run in a worktree of its own",
        "step 'fix' is a 'ci-loop' step, which can't run in a worktree of its own",
        "step 'spike' worktree must be one of shared, worktree",
      ])
  })
})

describe('the host checks a kind’s fields before its validator', () => {
  it('holds a ci-loop’s iteration ceiling to its range', () => {
    expect(check({ name: 'w', steps: [{ name: 'fix', kind: 'ci-loop', maxIterations: 9 }] }))
      .toEqual(["step 'fix' iteration ceiling must be between 1 and 8"])
  })

  it('wants a policy, and one the service offers', () => {
    expect(check({ name: 'w', steps: [{ name: 'green', kind: 'gate-policy' }] })).toEqual(["step 'green' needs policy"])
    expect(check({ name: 'w', steps: [{ name: 'green', kind: 'gate-policy', policy: 'vibes' }] })).toEqual(["step 'green' names unknown policy 'vibes'"])
    expect(check({ name: 'w', steps: [{ name: 'green', kind: 'gate-policy', policy: 'checks-green' }] })).toEqual([])
  })

  it('holds a policy gate’s wait to true or false, and its limit to a day', () => {
    expect(check({ name: 'w', steps: [{ name: 'green', kind: 'gate-policy', policy: 'checks-green', wait: 'yes' as never, waitMinutes: 0 }] }))
      .toEqual(["step 'green' wait for running checks must be true or false", "step 'green' wait limit (minutes) must be between 1 and 1440"])
    expect(check({ name: 'w', steps: [{ name: 'green', kind: 'gate-policy', policy: 'checks-green', wait: false, waitMinutes: 1440 }] })).toEqual([])
  })
})

describe('decide and join under the graph rule', () => {
  it('accepts a plain list', () => {
    expect(check({
      name: 'w',
      steps: [
        { name: 'route', kind: 'decide', prompt: 'Which?', branches: { yes: 'yes', no: 'no' } },
        { name: 'yes' },
        { name: 'no' },
      ],
    })).toEqual([])
  })

  it('refuses a branch target that does not wait on the decision', () => {
    const problems = check({
      name: 'w',
      steps: [
        { name: 'beside', after: [] },
        { name: 'route', kind: 'decide', prompt: 'Which?', after: [], branches: { yes: 'beside' } },
      ],
    })
    expect(problems.join('\n')).toContain("target 'beside' does not wait on step 'route'")
  })
})
