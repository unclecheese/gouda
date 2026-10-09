import { describe, expect, it } from 'vitest'
import type { WorkflowDef, WorkflowStepDef } from '../../contract.ts'
import { GRAPH_CARD_H, GRAPH_CARD_W, graphRanks, layoutGraph, workflowGraph } from './graph-layout.ts'

const step = (id: string, extra: Partial<WorkflowStepDef> = {}): WorkflowStepDef => ({ id, name: id, kind: 'agent', ...extra })
const workflow = (...steps: WorkflowStepDef[]): WorkflowDef => ({ formatVersion: 1, name: 'Flow', steps })
const placed = (layout: ReturnType<typeof layoutGraph>) => Object.fromEntries(layout.cards.map((card) => [card.id, [card.x, card.y]]))

describe('ranks', () => {
  it('puts a node one below the deepest thing it waits on', () => {
    const ranks = graphRanks(['a', 'b', 'c', 'd'], [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'd' }, { from: 'c', to: 'd' }])
    expect(Object.fromEntries(ranks)).toEqual({ a: 0, b: 1, c: 2, d: 3 })
  })

  it('ignores edges to nodes it doesn’t have', () => {
    expect(Object.fromEntries(graphRanks(['a', 'b'], [{ from: 'gone', to: 'a' }, { from: 'a', to: 'b' }]))).toEqual({ a: 0, b: 1 })
  })

  it('still ranks every node of a cycle', () => {
    const ranks = graphRanks(['a', 'b', 'c'], [{ from: 'b', to: 'a' }, { from: 'a', to: 'b' }, { from: 'b', to: 'c' }])
    expect([...ranks.values()].every(Number.isFinite)).toBe(true)
    expect(ranks.get('c')).toBe(ranks.get('b')! + 1)
  })
})

describe('laying out', () => {
  it('stacks a chain in one column, rank under rank', () => {
    const layout = layoutGraph(['a', 'b', 'c'], [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }])
    const [a, b, c] = layout.cards
    expect([a!.x, b!.x, c!.x]).toEqual([0, 0, 0])
    expect(a!.y).toBe(0)
    expect(b!.y - a!.y).toBe(c!.y - b!.y)
    expect(b!.y).toBeGreaterThan(GRAPH_CARD_H)
    expect(layout.width).toBe(GRAPH_CARD_W)
    expect(layout.height).toBe(c!.y + GRAPH_CARD_H)
  })

  it('spreads a fork across lanes in the order given, and centres a rank narrower than the widest', () => {
    const layout = layoutGraph(['a', 'b', 'c', 'd'], [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'd' }, { from: 'c', to: 'd' }])
    const at = placed(layout)
    expect(at.b![1]).toBe(at.c![1])
    expect(at.b![0]).toBeLessThan(at.c![0]!)
    expect(at.a![0]).toBe((at.b![0]! + at.c![0]!) / 2)
    expect(at.d![0]).toBe(at.a![0])
    expect(layout.width).toBe(at.c![0]! + GRAPH_CARD_W)
  })

  it('wires a source’s bottom to a target’s top, with the label where no card covers the wire', () => {
    const layout = layoutGraph(['a', 'b', 'c'], [{ from: 'a', to: 'c', label: 'yes' }, { from: 'a', to: 'b' }, { from: 'b', to: 'c' }])
    const a = layout.cards.find((card) => card.id === 'a')!
    const c = layout.cards.find((card) => card.id === 'c')!
    const wire = layout.edges.find((edge) => edge.from === 'a' && edge.to === 'c')!
    expect(wire.path.startsWith(`M ${a.x + GRAPH_CARD_W / 2} ${a.y + GRAPH_CARD_H} `)).toBe(true)
    expect(wire.path.endsWith(`${c.x + GRAPH_CARD_W / 2} ${c.y}`)).toBe(true)
    expect(wire.label).toBe('yes')
    const covered = layout.cards.some((card) => wire.at.x > card.x && wire.at.x < card.x + GRAPH_CARD_W && wire.at.y > card.y && wire.at.y < card.y + GRAPH_CARD_H)
    expect(covered).toBe(false)
    expect(layout.edges.find((edge) => edge.from === 'a' && edge.to === 'b')!.label).toBeNull()
  })

  it('has nothing to draw for no nodes', () => {
    expect(layoutGraph([], [])).toEqual({ cards: [], edges: [], width: 0, height: 0 })
  })
})

describe('a workflow’s graph', () => {
  it('draws a step without after under the one before it, and an explicit root beside it', () => {
    const layout = workflowGraph(workflow(step('plan'), step('build'), step('lint', { after: [] }), step('ship', { after: ['build', 'lint'] })))
    expect(layout.edges.map((edge) => [edge.from, edge.to])).toEqual([['plan', 'build'], ['build', 'ship'], ['lint', 'ship']])
    expect(layout.cards.map((card) => [card.id, card.rank])).toEqual([['plan', 0], ['build', 1], ['lint', 0], ['ship', 2]])
    expect(layout.cards.find((card) => card.id === 'ship')!.parents).toEqual(['build', 'lint'])
  })

  it('labels each branch with its verdicts, joined when two lead to the same step', () => {
    const layout = workflowGraph(workflow(
      step('route', { kind: 'decide', branches: { fix: 'fix', retry: 'fix', ship: 'ship' } }),
      step('fix', { after: ['route'] }),
      step('ship', { after: ['route'] }),
      step('check', { kind: 'if', after: ['fix'], branches: { true: 'ship', otherwise: 'fix' } }),
    ))
    const label = (from: string, to: string) => layout.edges.find((edge) => edge.from === from && edge.to === to)?.label
    expect(label('route', 'fix')).toBe('fix, retry')
    expect(label('route', 'ship')).toBe('ship')
    expect(label('fix', 'check')).toBeNull()
  })

  it('leaves out an edge to a step that isn’t there, and still draws a cycle', () => {
    const layout = workflowGraph(workflow(step('a', { after: ['b', 'gone'] }), step('b', { after: ['a'] })))
    expect(layout.cards.map((card) => card.id).sort()).toEqual(['a', 'b'])
    expect(layout.edges.map((edge) => [edge.from, edge.to]).sort()).toEqual([['a', 'b'], ['b', 'a']])
  })
})
