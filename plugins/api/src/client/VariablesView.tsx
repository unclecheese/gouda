import { createMemo, For, Index, Show } from 'solid-js'
import { Alert, Button, ConfirmButton, Facts, Label } from '@gouda/ui/kit.tsx'
import { VARIABLE_KINDS, type ApiVariableKind } from '../contract.ts'
import type { ApiPanel } from './panel.ts'

const KIND_LABEL: Record<ApiVariableKind, string> = { value: 'Text', secret: 'Secret', command: 'Command' }

const KIND_HINT: Record<ApiVariableKind, string> = {
  value: 'Used exactly as typed.',
  secret: 'Saved encrypted and never shown again. Leave it blank to keep the saved one.',
  command: 'Runs in the worktree when a request uses it. The last line it prints is the value, and it’s never saved.',
}

const PLACEHOLDER: Record<ApiVariableKind, string> = { value: 'http://localhost:3000', secret: '••••••••', command: 'op read op://vault/api/token' }

/** The project's variables, a small form each with its own Save, and the ones every worktree has built in. */
export function VariablesView(props: { panel: ApiPanel }) {
  const panel = () => props.panel
  const builtins = createMemo(() => Object.entries(panel().builtins()).map(([name, value]) => ({ label: `{{${name}}}`, value, mono: true })))
  return (
    <div class="api-variables">
      <div class="api-variables-head">
        <span class="api-heading">Variables</span>
        <span class="spacer" />
        <Button variant="quiet" icon="plus" onClick={() => panel().addVariable()}>Add variable</Button>
      </div>
      <div class="api-variables-body">
        <p class="api-note">
          Write <code>{'{{NAME}}'}</code> anywhere in a request: the URL, a header, the body or an auth field. These belong to the project, so every worktree has them, and a request can replace one in its Vars tab.
        </p>
        <Show when={panel().variablesError()}>{(message) => <Alert>{message()}</Alert>}</Show>
        <Show when={panel().variables()} fallback={<p class="api-note">Loading…</p>}>
          {(rows) => (
            <Show when={rows().length} fallback={<p class="api-note">No variables yet. Add one for anything requests share, such as a base URL or a token.</p>}>
              <div class="api-variable-list">
                <Index each={rows()}>
                  {(row) => (
                    <div class="api-variable" data-off={!row().enabled ? '' : undefined}>
                      <div class="api-variable-fields">
                        <label class="g-check" title={row().enabled ? 'On' : 'Off: requests see it as undefined'}>
                          <input type="checkbox" role="switch" aria-label={`Use ${row().name || 'this variable'}`} checked={row().enabled} onChange={(e) => panel().editVariable(row().key, { enabled: e.currentTarget.checked })} />
                        </label>
                        <input class="g-input api-variable-name" aria-label="Name" placeholder="BASE_URL" spellcheck={false} autocomplete="off" value={row().name} onInput={(e) => panel().editVariable(row().key, { name: e.currentTarget.value })} />
                        <select class="g-input api-variable-kind" aria-label="Kind" value={row().kind} onChange={(e) => panel().editVariable(row().key, { kind: e.currentTarget.value as ApiVariableKind, value: '', hasValue: false })}>
                          <For each={[...VARIABLE_KINDS]}>{(kind) => <option value={kind}>{KIND_LABEL[kind]}</option>}</For>
                        </select>
                        <input
                          class="g-input api-variable-value"
                          aria-label="Value"
                          type={row().kind === 'secret' ? 'password' : 'text'}
                          placeholder={row().kind === 'secret' && row().hasValue ? 'Saved. Leave blank to keep it.' : PLACEHOLDER[row().kind]}
                          spellcheck={false}
                          autocomplete="off"
                          value={row().value}
                          onInput={(e) => panel().editVariable(row().key, { value: e.currentTarget.value })}
                          onKeyDown={(e) => e.key === 'Enter' && void panel().saveVariable(row().key)}
                        />
                        <Button disabled={!row().name.trim() || panel().busyVariables().includes(row().key)} onClick={() => void panel().saveVariable(row().key)}>Save</Button>
                        <ConfirmButton variant="quiet" icon="trash" title={`Delete ${row().name || 'this variable'}`} confirmLabel="Delete?" skipConfirm={!row().id} onConfirm={() => void panel().removeVariable(row().key)} />
                      </div>
                      <span class="g-field-hint">{KIND_HINT[row().kind]}</span>
                    </div>
                  )}
                </Index>
              </div>
            </Show>
          )}
        </Show>
        <section class="api-builtins">
          <Label>Built in</Label>
          <p class="api-note">Every request in this worktree has these. <code>{'{{devServer}}'}</code> is there while the dev server runs.</p>
          <Facts grouping="rows" items={builtins()} />
        </section>
      </div>
    </div>
  )
}
