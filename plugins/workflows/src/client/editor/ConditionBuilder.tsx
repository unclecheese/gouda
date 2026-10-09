import { createMemo, For, Index, Match, Show, Switch } from 'solid-js'
import { Button, IconButton } from '@gouda/ui/kit.tsx'
import { CONDITION_LIMITS, CONDITION_OPERATOR_LABEL, CONDITION_OPERATORS, PRESENCE_OPERATORS } from '../../condition-operators.ts'
import type { ConditionOperator, WorkflowBinding, WorkflowCondition } from '../../contract.ts'
import type { ValueType } from '../../json-schema.ts'
import { BindingEditor, bindingType, freshBinding, suggestedBinding, type BindingOptions } from './BindingEditor.tsx'

type Comparison = Extract<WorkflowCondition, { op: ConditionOperator }>
type Group = { all: WorkflowCondition[] } | { any: WorkflowCondition[] }

const isGroup = (node: WorkflowCondition): node is Group => 'all' in node || 'any' in node
const members = (group: Group) => ('all' in group ? group.all : group.any)
const regroup = (mode: 'all' | 'any', list: WorkflowCondition[]): Group => (mode === 'all' ? { all: list } : { any: list })

/** The type one side of a comparison takes, from the other side's type and the operator: a list for `in`, else what it's compared with. */
function sideType(op: ConditionOperator, other: ValueType | undefined, side: 'left' | 'right'): ValueType | undefined {
  if (op === 'in') return side === 'right' ? 'array' : undefined
  if (op === 'contains') return side === 'right' && other === 'string' ? 'string' : undefined
  return other
}

const freshComparison = (options: BindingOptions): Comparison => ({ left: suggestedBinding(options), op: 'eq', right: freshBinding('literal', options) })

type NodeProps = {
  node: WorkflowCondition
  /** How deep in groups it sits: 0 for the condition itself. */
  depth: number
  /** Where it sits, such as 2.1 for the first member of the second, empty for the condition itself. */
  path: string
  options: BindingOptions
  fold: string
  onChange(next: WorkflowCondition, fold?: string): void
  onRemove(): void
}

function ComparisonRow(props: NodeProps & { node: Comparison }) {
  const name = () => (props.path ? `Comparison ${props.path}` : 'Comparison')
  const fold = (part: string) => `${props.fold}:${props.path}:${part}`
  // The last right side, rather than Show's accessor, which throws when an operator that needs none drops it while its editor is still updating.
  const right = createMemo<WorkflowBinding | undefined>((last) => props.node.right ?? last)
  const setOp = (op: ConditionOperator) => {
    const { left, right } = props.node
    if (PRESENCE_OPERATORS.has(op)) props.onChange({ left, op })
    else props.onChange({ left, op, right: right ?? freshBinding('literal', props.options) })
  }
  return (
    <div class="workflow-condition-comparison" role="group" aria-label={name()}>
      <div class="workflow-condition-head">
        <span class="workflow-condition-title">{name()}</span>
        <Show when={props.depth === 0}>
          <Button variant="quiet" icon="plus" onClick={() => props.onChange({ all: [props.node, freshComparison(props.options)] })}>Add another</Button>
        </Show>
        <IconButton icon="trash" title={`Remove ${name().toLowerCase()}`} onClick={() => props.onRemove()} />
      </div>
      <BindingEditor label={`${name()} left`} binding={props.node.left} options={props.options} type={sideType(props.node.op, bindingType(props.node.right, props.options), 'left')} fold={fold('left')} onChange={(left, each) => props.onChange({ ...props.node, left }, each)} />
      <select class="g-input" aria-label={`${name()} operator`} value={props.node.op} onChange={(event) => setOp(event.currentTarget.value as ConditionOperator)}>
        <For each={CONDITION_OPERATORS}>{(op) => <option value={op}>{CONDITION_OPERATOR_LABEL[op]}</option>}</For>
      </select>
      <Show when={props.node.right}>
        <BindingEditor label={`${name()} right`} binding={right()!} options={props.options} type={sideType(props.node.op, bindingType(props.node.left, props.options), 'right')} fold={fold('right')} onChange={(next, each) => props.onChange({ ...props.node, right: next }, each)} />
      </Show>
    </div>
  )
}

function GroupBox(props: NodeProps & { node: Group }) {
  const name = () => (props.path ? `Group ${props.path}` : 'Condition')
  const mode = () => ('all' in props.node ? 'all' : 'any')
  const list = () => members(props.node)
  const write = (next: WorkflowCondition[], fold?: string) => props.onChange(regroup(mode(), next), fold)
  const child = (index: number) => (props.path ? `${props.path}.${index + 1}` : String(index + 1))
  return (
    <div class="workflow-condition-group" role="group" aria-label={name()}>
      <div class="workflow-condition-head">
        <select class="g-input workflow-condition-mode" aria-label={`${name()} matches`} value={mode()} onChange={(event) => props.onChange(regroup(event.currentTarget.value as 'all' | 'any', list()))}>
          <option value="all">All of these hold</option>
          <option value="any">Any of these holds</option>
        </select>
        <IconButton icon="trash" title={`Remove ${name().toLowerCase()}`} onClick={() => props.onRemove()} />
      </div>
      <div class="workflow-condition-members">
        <Index each={list()} fallback={<span class="workflow-inspector-none">Nothing to check yet.</span>}>
          {(member, index) => (
            <ConditionNode
              node={member()}
              depth={props.depth + 1}
              path={child(index)}
              options={props.options}
              fold={props.fold}
              onChange={(next, fold) => write(list().map((each, i) => (i === index ? next : each)), fold)}
              onRemove={() => write(list().filter((_, i) => i !== index))}
            />
          )}
        </Index>
      </div>
      <div class="workflow-condition-actions">
        <Button variant="quiet" icon="plus" aria-label={`Add a comparison to ${name().toLowerCase()}`} onClick={() => write([...list(), freshComparison(props.options)])}>Comparison</Button>
        <Show when={props.depth + 1 < CONDITION_LIMITS.depth}>
          <Button variant="quiet" icon="plus" aria-label={`Add a group to ${name().toLowerCase()}`} onClick={() => write([...list(), { any: [freshComparison(props.options)] }])}>Group</Button>
        </Show>
      </div>
    </div>
  )
}

function ConditionNode(props: NodeProps) {
  return (
    <Switch>
      <Match when={isGroup(props.node)}><GroupBox {...props} node={props.node as Group} /></Match>
      <Match when={!isGroup(props.node)}><ComparisonRow {...props} node={props.node as Comparison} /></Match>
    </Switch>
  )
}

/** An If's condition: one comparison, or groups where all or any of their members hold, each side a binding. */
export function ConditionBuilder(props: { condition: WorkflowCondition | undefined; options: BindingOptions; fold: string; onChange(next: WorkflowCondition | undefined, fold?: string): void }) {
  return (
    <Show
      when={props.condition}
      fallback={
        <div class="workflow-condition-actions">
          <span class="workflow-inspector-none">Nothing to check yet.</span>
          <Button variant="quiet" icon="plus" onClick={() => props.onChange(freshComparison(props.options))}>Add a comparison</Button>
          <Button variant="quiet" icon="plus" onClick={() => props.onChange({ all: [freshComparison(props.options)] })}>Add a group</Button>
        </div>
      }
    >
      {(condition) => <ConditionNode node={condition()} depth={0} path="" options={props.options} fold={props.fold} onChange={props.onChange} onRemove={() => props.onChange(undefined)} />}
    </Show>
  )
}
