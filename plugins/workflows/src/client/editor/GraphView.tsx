import { createEffect, createMemo, For, Show } from 'solid-js'
import { Button } from '@gouda/ui/kit.tsx'
import type { StepKindDescription, WorkflowDef } from '../../contract.ts'
import { GRAPH_CARD_H, GRAPH_CARD_W, workflowGraph } from './graph-layout.ts'
import { useProblems } from './problems.ts'

const PAD = 24
const NAME_CHARS = 24
const KIND_CHARS = 28
const ADD_R = 9

const clip = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text)

/**
 * The steps as a picture: a card per step, laid out by what each waits on, with a wire for every edge
 * and a branching step's verdicts on its wires. Clicking a card selects it, as the Outline does, and
 * the selected card offers Add after.
 */
export function GraphView(props: {
  def: WorkflowDef
  selected: string | null
  describe(kind: string): StepKindDescription | undefined
  /** Unapplied TOML holds every edit back, so the graph only shows. */
  disabled?: boolean
  /** A step, or null for the workflow's settings. */
  onSelect(id: string | null): void
  /** Opens Add step's menu below `anchor`, adding after the selected step. */
  onAdd(anchor: Element): void
}) {
  const layout = createMemo(() => workflowGraph(props.def))
  const problems = useProblems()
  const steps = createMemo(() => new Map(props.def.steps.map((step) => [step.id, step])))
  const chosen = () => layout().cards.find((card) => card.id === props.selected)
  const name = (id: string) => steps().get(id)?.name || id
  let canvas!: HTMLDivElement
  createEffect(() => {
    const card = chosen()
    const node = card && [...canvas.querySelectorAll('[data-step]')].find((each) => each.getAttribute('data-step') === card.id)
    node?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  })
  const pick = (event: Event, id: string | null) => {
    event.stopPropagation()
    if (!props.disabled) props.onSelect(id)
  }

  return (
    <div class="workflow-graph">
      <div class="workflow-graph-bar">
        <Button variant="quiet" icon="plus" onClick={(event) => props.onAdd(event.currentTarget)}>Add step</Button>
      </div>
      <div ref={canvas} class="workflow-graph-canvas" onClick={(event) => pick(event, null)}>
        <Show when={layout().cards.length} fallback={<p class="workflow-graph-empty">No steps yet. Add one to start the graph.</p>}>
          <svg
            class="workflow-graph-svg"
            role="listbox"
            aria-label="Workflow graph"
            width={layout().width + PAD * 2}
            height={layout().height + PAD * 2}
            viewBox={`${-PAD} ${-PAD} ${layout().width + PAD * 2} ${layout().height + PAD * 2}`}
          >
            <For each={layout().edges}>
              {(edge) => (
                <path
                  class="workflow-graph-wire"
                  classList={{ 'workflow-graph-wire-near': edge.from === props.selected || edge.to === props.selected }}
                  data-edge={`${edge.from}→${edge.to}`}
                  d={edge.path}
                />
              )}
            </For>
            <For each={layout().edges.filter((edge) => edge.label)}>
              {(edge) => {
                const width = edge.label!.length * 6.2 + 12
                return (
                  <g class="workflow-graph-label" transform={`translate(${edge.at.x} ${edge.at.y})`}>
                    <rect x={-width / 2} y={-9} width={width} height={18} rx={9} />
                    <text text-anchor="middle" dominant-baseline="central">{edge.label}</text>
                  </g>
                )
              }}
            </For>
            <For each={layout().cards}>
              {(card) => {
                const step = () => steps().get(card.id)
                const kind = () => props.describe(step()?.kind ?? '')?.label ?? step()?.kind ?? ''
                const joins = card.parents.length
                const wrong = () => problems.anyOfStep(card.id)
                return (
                  <g
                    data-step={card.id}
                    class="workflow-graph-node"
                    classList={{ 'workflow-graph-node-problem': wrong().length > 0 }}
                    role="option"
                    tabindex={0}
                    aria-label={name(card.id)}
                    aria-selected={card.id === props.selected}
                    transform={`translate(${card.x} ${card.y})`}
                    onClick={(event) => pick(event, card.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        pick(event, card.id)
                      }
                    }}
                  >
                    <title>{[joins > 1 ? `${name(card.id)} waits on ${joins} steps` : name(card.id), ...wrong()].join('\n')}</title>
                    <rect width={GRAPH_CARD_W} height={GRAPH_CARD_H} rx={8} />
                    <text class="workflow-graph-name" x={12} y={20}>{clip(name(card.id), NAME_CHARS)}</text>
                    <text class="workflow-graph-kind" x={12} y={36}>{clip(kind(), KIND_CHARS)}</text>
                    <Show when={joins > 1}>
                      <text class="workflow-graph-kind" x={GRAPH_CARD_W - 12} y={20} text-anchor="end">⇐ {joins}</text>
                    </Show>
                  </g>
                )
              }}
            </For>
            <Show when={!props.disabled && chosen()}>
              {(card) => (
                <g
                  class="workflow-graph-add"
                  role="button"
                  tabindex={0}
                  aria-label={`Add step after ${name(card().id)}`}
                  transform={`translate(${card().x + GRAPH_CARD_W / 2} ${card().y + GRAPH_CARD_H})`}
                  onClick={(event) => {
                    event.stopPropagation()
                    props.onAdd(event.currentTarget)
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    props.onAdd(event.currentTarget)
                  }}
                >
                  <title>Add step after {name(card().id)}</title>
                  <circle r={ADD_R} />
                  <path d="M -4 0 H 4 M 0 -4 V 4" />
                </g>
              )}
            </Show>
          </svg>
        </Show>
      </div>
    </div>
  )
}
