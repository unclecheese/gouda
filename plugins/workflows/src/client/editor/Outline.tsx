import { createSignal, For, Match, onCleanup, onMount, Show, Switch } from 'solid-js'
import { Portal } from 'solid-js/web'
import { Alert, Button, EmptyState, Label, Menu, MenuItem, MenuSeparator, type IconName } from '@gouda/ui/kit.tsx'
import { refId, type LoadedWorkflow, type StepKindDescription, type WorkflowCatalog, type WorkflowDef } from '../../contract.ts'
import { BUILTIN_STEP_DESCRIPTIONS } from '../../step-fields.ts'
import { addStep, waitsOn } from './draft.ts'
import { OutputsInspector, TriggersInspector } from './ContractInspectors.tsx'
import { GraphView } from './GraphView.tsx'
import { InputsInspector, SettingsInspector, StepInspector, type Edit } from './Inspector.tsx'
import type { WorkflowEditor } from './model.ts'

type Kind = { id: string; describe: StepKindDescription }

/** The kinds Add step offers, in groups: Ask Claude, Flow, then each plugin's. */
export function stepGroups(kinds: WorkflowCatalog['kinds']): { title: string; kinds: Kind[] }[] {
  const builtins: Kind[] = Object.entries(BUILTIN_STEP_DESCRIPTIONS).map(([id, describe]) => ({ id, describe: kinds.find((kind) => kind.id === id)?.describe ?? describe }))
  const plugins = new Map<string, Kind[]>()
  for (const kind of kinds) if (kind.pluginId) plugins.set(kind.pluginId, [...(plugins.get(kind.pluginId) ?? []), kind])
  return [
    { title: 'Ask Claude', kinds: builtins.filter((kind) => kind.describe.runsAgent) },
    { title: 'Flow', kinds: builtins.filter((kind) => !kind.describe.runsAgent) },
    ...[...plugins].map(([pluginId, each]) => ({ title: pluginId.charAt(0).toUpperCase() + pluginId.slice(1), kinds: each })),
  ]
}

const knownIcon = (icon: string): IconName | undefined => (/^[a-z-]+$/.test(icon) ? (icon as IconName) : undefined)

/** Add step's menu, below the button that opened it. */
function AddStepMenu(props: { at: { x: number; y: number }; groups: { title: string; kinds: Kind[] }[]; onPick(kind: Kind): void; onClose(): void }) {
  let ref: HTMLDivElement | undefined
  const onDown = (event: MouseEvent) => ref && !ref.contains(event.target as Node) && props.onClose()
  const onKey = (event: KeyboardEvent) => event.key === 'Escape' && props.onClose()
  onMount(() => {
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
  })
  onCleanup(() => {
    window.removeEventListener('mousedown', onDown, true)
    window.removeEventListener('keydown', onKey)
  })
  return (
    <Portal>
      <div ref={ref} class="g-context workflow-add-menu" style={{ left: `${props.at.x}px`, top: `${props.at.y}px` }}>
        <Menu>
          <For each={props.groups.filter((group) => group.kinds.length)}>
            {(group, index) => (
              <>
                <Show when={index() > 0}><MenuSeparator /></Show>
                <div class="workflow-add-menu-group"><Label>{group.title}</Label></div>
                <For each={group.kinds}>
                  {(kind) => (
                    <MenuItem icon={knownIcon(kind.describe.icon)} title={kind.describe.description} onClick={() => props.onPick(kind)}>
                      {kind.describe.label}
                    </MenuItem>
                  )}
                </For>
              </>
            )}
          </For>
        </Menu>
      </div>
    </Portal>
  )
}

/**
 * The workflow as a list: its settings, its inputs and its steps in order, with an inspector for
 * whichever is selected. Every change goes through the editor model as one undo step. With `graph`,
 * the steps show as the Graph view instead of the list, beside the same inspector and selection.
 */
export function Outline(props: {
  editor: WorkflowEditor
  kinds: WorkflowCatalog['kinds']
  /** The workflows the worktree can run, which steps that run another pick from. */
  workflows?: readonly LoadedWorkflow[]
  graph?: boolean
  onCode(): void
  onError(error: unknown): void
}) {
  const editor = props.editor
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)
  const describe = (kind: string) => props.kinds.find((each) => each.id === kind)?.describe ?? BUILTIN_STEP_DESCRIPTIONS[kind]
  const selected = editor.selection
  const selectedStepId = () => {
    const selection = selected()
    return selection.kind === 'step' && editor.definition()?.steps.some((step) => step.id === selection.id) ? selection.id : null
  }
  const shown = () => {
    const kind = selected().kind
    return selectedStepId() ? 'step' : kind === 'step' ? 'settings' : kind
  }
  const edit: Edit = (next, fold) => {
    try {
      editor.editDefinition(next, fold)
    } catch (error) {
      props.onError(error)
    }
  }
  const openMenuBelow = (anchor: Element) => {
    const rect = anchor.getBoundingClientRect()
    setMenu(menu() ? null : { x: rect.left, y: rect.bottom + 4 })
  }
  const openMenu = (event: MouseEvent) => openMenuBelow(event.currentTarget as HTMLElement)
  const add = (def: WorkflowDef, kind: Kind) => {
    setMenu(null)
    const added = addStep(def, kind.id, kind.describe.label, selectedStepId() ?? undefined)
    edit(added.def)
    editor.select({ kind: 'step', id: added.id })
  }
  const apply = async () => {
    try {
      await editor.apply()
    } catch (error) {
      props.onError(error)
    }
  }

  return (
    <Show
      when={editor.definition()}
      fallback={<EmptyState icon="alert" title="This workflow can’t be read" body="Fix what the Problems list says in the Code view, then Apply." action={<Button onClick={() => props.onCode()}>Open the Code view</Button>} />}
    >
      {(def) => (
        <div class="workflow-outline">
          <Show when={editor.unapplied()}>
            <div class="workflow-editor-alert">
              <Alert
                tone="warn"
                title="The Code view has changes that aren’t applied"
                actions={
                  <>
                    <Button disabled={editor.busy()} onClick={() => editor.revert()}>Revert</Button>
                    <Button variant="filled" disabled={editor.busy()} onClick={() => void apply()}>Apply</Button>
                  </>
                }
              >
                Apply them, or revert them, before editing here.
              </Alert>
            </div>
          </Show>
          <fieldset class="workflow-outline-panes" classList={{ 'workflow-outline-graph': props.graph }} disabled={editor.unapplied()}>
            <Show when={props.graph}>
              <GraphView
                def={def()}
                selected={selectedStepId()}
                describe={describe}
                disabled={editor.unapplied()}
                onSelect={(id) => editor.select(id ? { kind: 'step', id } : { kind: 'settings' })}
                onAdd={openMenuBelow}
              />
            </Show>
            <nav class="workflow-outline-list" aria-label="Outline" hidden={props.graph}>
              <div role="listbox" aria-label="Workflow parts">
                <button type="button" role="option" class="workflow-outline-row" aria-selected={shown() === 'settings'} onClick={() => editor.select({ kind: 'settings' })}>
                  <span class="workflow-outline-row-name">Settings</span>
                </button>
                <button type="button" role="option" class="workflow-outline-row" aria-selected={shown() === 'inputs'} onClick={() => editor.select({ kind: 'inputs' })}>
                  <span class="workflow-outline-row-name">Inputs</span>
                  <span class="workflow-outline-row-meta">{def().inputs?.length ?? 0}</span>
                </button>
                <button type="button" role="option" class="workflow-outline-row" aria-selected={shown() === 'outputs'} onClick={() => editor.select({ kind: 'outputs' })}>
                  <span class="workflow-outline-row-name">Outputs</span>
                  <span class="workflow-outline-row-meta">{def().outputs?.length ?? 0}</span>
                </button>
                <button type="button" role="option" class="workflow-outline-row" aria-selected={shown() === 'triggers'} onClick={() => editor.select({ kind: 'triggers' })}>
                  <span class="workflow-outline-row-name">Triggers</span>
                  <span class="workflow-outline-row-meta">{def().triggers?.length ?? 0}</span>
                </button>
              </div>
              <div class="workflow-outline-steps-head">
                <Label>Steps</Label>
                <Button variant="quiet" icon="plus" onClick={openMenu}>Add step</Button>
              </div>
              <div role="listbox" aria-label="Steps">
                <For each={def().steps}>
                  {(step) => {
                    const joins = () => waitsOn(def(), step.id).length
                    return (
                      <button type="button" role="option" class="workflow-outline-row" aria-selected={selectedStepId() === step.id} onClick={() => editor.select({ kind: 'step', id: step.id })}>
                        <span class="workflow-outline-row-name">{step.name || step.id}</span>
                        <Show when={joins() > 1}><span class="workflow-outline-row-meta" title={`Waits on ${joins()} steps`}>⇐ {joins()}</span></Show>
                        <span class="workflow-outline-row-kind">{describe(step.kind)?.label ?? step.kind}</span>
                      </button>
                    )
                  }}
                </For>
              </div>
            </nav>
            <div class="workflow-inspector" aria-label="Inspector" role="region">
              <Switch>
                <Match when={shown() === 'settings'}><SettingsInspector def={def()} edit={edit} /></Match>
                <Match when={shown() === 'inputs'}><InputsInspector def={def()} edit={edit} /></Match>
                <Match when={shown() === 'outputs'}><OutputsInspector def={def()} describe={describe} edit={edit} /></Match>
                <Match when={shown() === 'triggers'}><TriggersInspector def={def()} describe={describe} edit={edit} /></Match>
                <Match when={selectedStepId()} keyed>
                  {(id) => (
                    <Show when={def().steps.find((step) => step.id === id)}>
                      {(step) => (
                        <StepInspector
                          def={def()}
                          step={step()}
                          describe={describe}
                          workflows={props.workflows ?? []}
                          self={refId(editor.ref)}
                          edit={edit}
                          onSelect={(next) => editor.select(next ? { kind: 'step', id: next } : { kind: 'settings' })}
                        />
                      )}
                    </Show>
                  )}
                </Match>
              </Switch>
            </div>
          </fieldset>
          <Show when={menu()}>{(at) => <AddStepMenu at={at()} groups={stepGroups(props.kinds)} onPick={(kind) => add(def(), kind)} onClose={() => setMenu(null)} />}</Show>
        </div>
      )}
    </Show>
  )
}
