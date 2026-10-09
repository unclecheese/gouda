// Where the Graph view's cards sit and how the wire between two of them runs, in the SVG's own
// coordinates. Pure geometry: no components and no measuring, so it's tested apart from the view.
import type { WorkflowDef } from '../../contract.ts'
import { graphOrder } from '../../graph-order.ts'
import { workflowEdges } from '../../workflow-edges.ts'

export const GRAPH_CARD_W = 176
export const GRAPH_CARD_H = 48
/** Vertical room between ranks, for the wire and its label. */
const RANK_GAP = 44
/** Horizontal pitch between lanes: a card and a gutter. */
const LANE_PITCH = GRAPH_CARD_W + 32

export type GraphPoint = { x: number; y: number }
export type GraphEdgeRef = { from: string; to: string; label?: string }

/** A card, placed. `rank` is how many steps it is from a root. */
export type PlacedCard = { id: string; x: number; y: number; rank: number; parents: readonly string[] }
/** A wire, and where its label goes: the middle of the longest stretch no card covers. */
export type PlacedEdge = { from: string; to: string; path: string; label: string | null; at: GraphPoint }
export type GraphLayout = { cards: PlacedCard[]; edges: PlacedEdge[]; width: number; height: number }

function graphParents(ids: readonly string[], edges: readonly GraphEdgeRef[]): Map<string, string[]> {
  const parents = new Map<string, string[]>(ids.map((id) => [id, []]))
  for (const edge of edges) if (parents.has(edge.from)) parents.get(edge.to)?.push(edge.from)
  return parents
}

/**
 * How far each node is from a root: 0 for one nothing points at, otherwise one past the deepest thing
 * that does. A cycle doesn't crash it: the walk stops where it comes back round, so every card still draws.
 */
export function graphRanks(ids: readonly string[], edges: readonly GraphEdgeRef[]): Map<string, number> {
  const parents = graphParents(ids, edges)
  const ranks = new Map<string, number>()
  const visiting = new Set<string>()
  const rankOf = (id: string): number => {
    const held = ranks.get(id)
    if (held !== undefined) return held
    if (visiting.has(id)) return 0
    visiting.add(id)
    const above = parents.get(id) ?? []
    const rank = above.length ? 1 + Math.max(...above.map(rankOf)) : 0
    visiting.delete(id)
    ranks.set(id, rank)
    return rank
  }
  for (const id of ids) rankOf(id)
  return ranks
}

/** A vertical cubic out of the source's bottom and into the target's top, pulled straight down so it reads as flow. */
const edgePath = (from: GraphPoint, to: GraphPoint): string => {
  const pull = Math.max(24, (to.y - from.y) / 2)
  return `M ${from.x} ${from.y} C ${from.x} ${from.y + pull}, ${to.x} ${to.y - pull}, ${to.x} ${to.y}`
}

const bottomPort = (card: PlacedCard): GraphPoint => ({ x: card.x + GRAPH_CARD_W / 2, y: card.y + GRAPH_CARD_H })
const topPort = (card: PlacedCard): GraphPoint => ({ x: card.x + GRAPH_CARD_W / 2, y: card.y })

const EDGE_SAMPLES = 41

/** Strictly inside: a port sits on the border and isn't covered by its own card. */
const covers = (card: PlacedCard, x: number, y: number): boolean =>
  x > card.x && x < card.x + GRAPH_CARD_W && y > card.y && y < card.y + GRAPH_CARD_H

/**
 * The middle of the longest stretch between two ports that no card covers. A wire between cards that
 * aren't neighbours runs behind whatever sits between them, and a label at its midpoint would hide
 * there. With no open stretch at all, the midpoint.
 */
function labelPoint(from: GraphPoint, to: GraphPoint, cards: readonly PlacedCard[]): GraphPoint {
  let bestStart = -1
  let bestEnd = -1
  let runStart = -1
  for (let sample = 0; sample < EDGE_SAMPLES; sample += 1) {
    const ratio = sample / (EDGE_SAMPLES - 1)
    const x = from.x + (to.x - from.x) * ratio
    const y = from.y + (to.y - from.y) * ratio
    if (cards.some((card) => covers(card, x, y))) {
      runStart = -1
      continue
    }
    if (runStart === -1) runStart = sample
    if (sample - runStart >= bestEnd - bestStart) {
      bestStart = runStart
      bestEnd = sample
    }
  }
  if (bestStart === -1) return { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }
  const ratio = (bestStart + bestEnd) / 2 / (EDGE_SAMPLES - 1)
  return { x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio }
}

/**
 * Cards and wires, deterministic from the edges. Rank down, lane across: a node sits one rank below
 * the deepest thing it waits on and shares the rank with its siblings in the order `ids` gives them.
 * Each rank is centred on the widest, so a fork opens out under its step and a join closes back in.
 */
export function layoutGraph(ids: readonly string[], edges: readonly GraphEdgeRef[]): GraphLayout {
  const ranks = graphRanks(ids, edges)
  const parents = graphParents(ids, edges)
  const perRank = new Map<number, number>()
  for (const id of ids) perRank.set(ranks.get(id)!, (perRank.get(ranks.get(id)!) ?? 0) + 1)
  const widest = Math.max(0, ...perRank.values())
  const lanes = new Map<number, number>()
  const cards = ids.map((id): PlacedCard => {
    const rank = ranks.get(id)!
    const lane = lanes.get(rank) ?? 0
    lanes.set(rank, lane + 1)
    const indent = ((widest - perRank.get(rank)!) * LANE_PITCH) / 2
    return { id, x: indent + lane * LANE_PITCH, y: rank * (GRAPH_CARD_H + RANK_GAP), rank, parents: parents.get(id) ?? [] }
  })
  const byId = new Map(cards.map((card) => [card.id, card]))
  const wires = edges.flatMap((edge): PlacedEdge[] => {
    const from = byId.get(edge.from)
    const to = byId.get(edge.to)
    if (!from || !to) return []
    const start = bottomPort(from)
    const end = topPort(to)
    return [{ from: edge.from, to: edge.to, path: edgePath(start, end), label: edge.label ?? null, at: labelPoint(start, end, cards) }]
  })
  return {
    cards,
    edges: wires,
    width: cards.reduce((max, card) => Math.max(max, card.x + GRAPH_CARD_W), 0),
    height: cards.reduce((max, card) => Math.max(max, card.y + GRAPH_CARD_H), 0),
  }
}

/**
 * A workflow's steps as a graph: cards in the order the run's list reads them, a wire for each step
 * a step waits on, and a branching step's verdicts on the wire to the step they lead to.
 */
export function workflowGraph(def: WorkflowDef): GraphLayout {
  const waits = workflowEdges(def.steps)
  const ids = graphOrder(def).map((row) => row.id)
  const verdicts = (from: string, to: string) => {
    const branches = def.steps.find((step) => step.id === from)?.branches ?? {}
    const leading = Object.keys(branches).filter((verdict) => branches[verdict] === to)
    return leading.length ? leading.join(', ') : undefined
  }
  const edges = ids.flatMap((to) => (waits.get(to) ?? []).map((from) => ({ from, to, label: verdicts(from, to) })))
  return layoutGraph(ids, edges)
}
