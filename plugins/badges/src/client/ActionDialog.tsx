import { createSignal, For, Match, Switch } from 'solid-js'
import { Button, Dialog, Field, TextInput } from '@gouda/ui/kit.tsx'
import type { BadgeAction, BadgeParamValues } from '../contract.ts'

/** Asks for an action's params, each starting at its default, and runs it with them. A required one left empty holds Run back. */
export function ActionDialog(props: { badge: string; action: BadgeAction; onRun(values: BadgeParamValues): void; onClose(): void }) {
  const [values, setValues] = createSignal<BadgeParamValues>(Object.fromEntries(props.action.params.map((param) => [param.name, param.default])))
  const set = (name: string, value: string | boolean) => setValues((was) => ({ ...was, [name]: value }))
  const ready = () => props.action.params.every((param) => param.type !== 'text' || !param.required || (values()[param.name] as string).trim())
  const run = () => {
    if (ready()) props.onRun(values())
  }
  return (
    <Dialog
      title={`${props.badge}: ${props.action.label}`}
      onClose={props.onClose}
      width={400}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" disabled={!ready()} onClick={run}>Run</Button>
        </>
      }
    >
      <div class="badge-params">
        <For each={props.action.params}>
          {(param, index) => (
            <Switch>
              <Match when={param.type === 'boolean'}>
                <label class="g-check">
                  <input type="checkbox" checked={values()[param.name] === true} onChange={(e) => set(param.name, e.currentTarget.checked)} />
                  {param.label}
                </label>
              </Match>
              <Match when={param.type === 'text' && param.choices}>
                {(choices) => (
                  <Field label={param.label}>
                    <select class="g-input" value={values()[param.name] as string} onChange={(e) => set(param.name, e.currentTarget.value)}>
                      <For each={choices()}>{(choice) => <option value={choice}>{choice}</option>}</For>
                    </select>
                  </Field>
                )}
              </Match>
              <Match when={param.type === 'text'}>
                <Field label={param.type === 'text' && param.required ? `${param.label} *` : param.label}>
                  <TextInput
                    autofocus={index() === 0}
                    value={values()[param.name] as string}
                    onInput={(e) => set(param.name, e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return
                      e.preventDefault()
                      run()
                    }}
                  />
                </Field>
              </Match>
            </Switch>
          )}
        </For>
      </div>
    </Dialog>
  )
}
