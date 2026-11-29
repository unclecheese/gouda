import { Prec } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { createEffect, createMemo, createSignal, For, Match, on, Show, Switch } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Button, Field, TextInput } from '@gouda/ui/kit.tsx'
import { AUTH_MODES, BODY_MODES, type AuthConfig, type BodyMode, type KeyValue } from '../contract.ts'
import { emptyAuth, parseFormBody, splitUrl } from '../model.ts'
import { KeyValueEditor } from './KeyValueEditor.tsx'
import type { Draft, Entry } from './panel.ts'

type Tab = 'params' | 'body' | 'headers' | 'auth' | 'vars'

const BODY_LABEL: Record<BodyMode, string> = { none: 'No body', json: 'JSON', text: 'Text', form: 'Form (URL-encoded)' }
const AUTH_LABEL: Record<AuthConfig['mode'], string> = { none: 'No auth', basic: 'Basic', bearer: 'Bearer token', apikey: 'API key' }

/** The URL with `rows` as its query string. A row with a value but no name yet stays, so typing a value first doesn't lose it. */
function withParams(url: string, rows: KeyValue[]): string {
  const { base } = splitUrl(url)
  const kept = rows.filter((r) => r.name || r.value)
  if (!kept.length) return base
  const enc = (s: string) => s.split(/(\{\{[^}]*\}\})/).map((part) => (part.startsWith('{{') ? part : encodeURIComponent(part))).join('')
  return `${base}?${kept.map((r) => `${enc(r.name)}=${enc(r.value)}`).join('&')}`
}

const bodyDocuments = new WeakMap<Entry, CodeDocument>()
const noSave = async () => {}

/** A JSON or text body in the code editor, kept per request so its undo history survives switching between them. */
function BodyEditor(props: { entry: Entry; mode: 'json' | 'text'; text: string; onChange(text: string): void; onSend(): void }) {
  const path = () => (props.mode === 'json' ? 'body.json' : 'body.txt')
  const document = createMemo(() => {
    const held = bodyDocuments.get(props.entry)
    if (held) return held
    const made = new CodeDocument(`api-body:${props.entry.key}`, { text: props.text, path: path(), save: noSave })
    bodyDocuments.set(props.entry, made)
    return made
  })
  createEffect(on([document, path], ([doc, next]) => {
    if (doc.path !== next) doc.rekey(doc.key, { path: next, save: noSave })
  }))
  createEffect(on([document, () => props.text], ([doc, text]) => {
    if (doc.text() !== text) doc.replace(text)
  }))
  const keys = Prec.highest(keymap.of([{ key: 'Mod-Enter', preventDefault: true, run: () => (props.onSend(), true) }]))
  return <CodeEditor document={document()} label="Request body" extensions={keys} onChange={(text) => text !== props.text && props.onChange(text)} />
}

function AuthFields(props: { auth: AuthConfig; onChange(auth: AuthConfig): void }) {
  return (
    <div class="api-form">
      <Switch>
        <Match when={props.auth.mode === 'none'}>
          <p class="api-note">This request sends no credentials. An Authorization header on the Headers tab works too.</p>
        </Match>
        <Match when={props.auth.mode === 'basic' && props.auth}>
          {(auth) => (
            <>
              <Field label="Username">
                <TextInput aria-label="Username" value={auth().username} onInput={(e) => props.onChange({ ...auth(), username: e.currentTarget.value })} />
              </Field>
              <Field label="Password">
                <TextInput aria-label="Password" type="password" value={auth().password} placeholder="{{PASSWORD}}" onInput={(e) => props.onChange({ ...auth(), password: e.currentTarget.value })} />
              </Field>
            </>
          )}
        </Match>
        <Match when={props.auth.mode === 'bearer' && props.auth}>
          {(auth) => (
            <Field label="Token">
              <TextInput aria-label="Token" value={auth().token} placeholder="{{TOKEN}}" onInput={(e) => props.onChange({ mode: 'bearer', token: e.currentTarget.value })} />
            </Field>
          )}
        </Match>
        <Match when={props.auth.mode === 'apikey' && props.auth}>
          {(auth) => (
            <>
              <Field label="Key">
                <TextInput aria-label="Key" value={auth().key} placeholder="X-API-Key" onInput={(e) => props.onChange({ ...auth(), key: e.currentTarget.value })} />
              </Field>
              <Field label="Value">
                <TextInput aria-label="Value" value={auth().value} placeholder="{{API_KEY}}" onInput={(e) => props.onChange({ ...auth(), value: e.currentTarget.value })} />
              </Field>
              <Field label="Send in">
                <select class="g-input" aria-label="Send in" value={auth().placement} onChange={(e) => props.onChange({ ...auth(), placement: e.currentTarget.value as 'header' | 'query' })}>
                  <option value="header">A header</option>
                  <option value="query">The query string</option>
                </select>
              </Field>
            </>
          )}
        </Match>
      </Switch>
      <Show when={props.auth.mode !== 'none'}>
        <p class="api-note">Use a variable for anything secret, such as <code>{'{{TOKEN}}'}</code>, so it isn't saved in the request. The response's Timeline shows what went out, with credentials masked.</p>
      </Show>
    </div>
  )
}

/** What a request sends: its query parameters, body, headers, auth and variable overrides, a tab each. */
export function RequestTabs(props: { entry: Entry; patch(change: Partial<Draft>): void; onSend(): void }) {
  const [tab, setTab] = createSignal<Tab>('params')
  const draft = () => props.entry.draft()
  const params = createMemo(() => splitUrl(draft().url).params)
  const varRows = createMemo((): KeyValue[] => Object.entries(draft().vars).map(([name, value]) => ({ name, value, enabled: true })))
  const [formatError, setFormatError] = createSignal(false)

  const tabs = (): Array<{ id: Tab; label: string; count?: number }> => [
    { id: 'params', label: 'Params', count: params().length },
    { id: 'body', label: 'Body', count: draft().bodyMode === 'none' ? 0 : 1 },
    { id: 'headers', label: 'Headers', count: draft().headers.length },
    { id: 'auth', label: 'Auth', count: draft().auth.mode === 'none' ? 0 : 1 },
    { id: 'vars', label: 'Vars', count: Object.keys(draft().vars).length },
  ]

  const format = () => {
    try {
      props.patch({ body: JSON.stringify(JSON.parse(draft().body), null, 2) })
      setFormatError(false)
    } catch {
      setFormatError(true)
    }
  }

  return (
    <div class="api-request">
      <div class="g-tabs api-tabs" role="tablist" aria-label="Request">
        <For each={tabs()}>
          {(t) => (
            <button type="button" role="tab" class="g-tab" aria-selected={tab() === t.id} data-active={tab() === t.id ? '' : undefined} onClick={() => setTab(t.id)}>
              {t.label}
              <Show when={t.count}><span class="api-tab-count">{t.id === 'body' || t.id === 'auth' ? '•' : t.count}</span></Show>
            </button>
          )}
        </For>
      </div>
      <div class="api-tab-body" role="tabpanel" data-tab={tab()}>
        <Switch>
          <Match when={tab() === 'params'}>
            <div class="api-tab-scroll">
              <KeyValueEditor label="Query parameters" rows={params()} toggles={false} namePlaceholder="Parameter" onChange={(rows) => props.patch({ url: withParams(draft().url, rows) })} />
            </div>
          </Match>
          <Match when={tab() === 'headers'}>
            <div class="api-tab-scroll">
              <KeyValueEditor label="Headers" rows={draft().headers} namePlaceholder="Header" onChange={(headers) => props.patch({ headers })} />
            </div>
          </Match>
          <Match when={tab() === 'body'}>
            <div class="api-tab-tools">
              <select class="g-select" aria-label="Body type" value={draft().bodyMode} onChange={(e) => props.patch({ bodyMode: e.currentTarget.value as BodyMode })}>
                <For each={[...BODY_MODES]}>{(mode) => <option value={mode}>{BODY_LABEL[mode]}</option>}</For>
              </select>
              <span class="spacer" />
              <Show when={draft().bodyMode === 'json'}>
                <Button variant="quiet" class="g-button api-small" title={formatError() ? 'The body isn’t valid JSON' : 'Indent the JSON'} onClick={format}>{formatError() ? 'Not JSON' : 'Format'}</Button>
              </Show>
            </div>
            <Switch>
              <Match when={draft().bodyMode === 'none'}>
                <div class="api-tab-scroll"><p class="api-note">This request sends no body. Pick a type above to give it one.</p></div>
              </Match>
              <Match when={draft().bodyMode === 'form'}>
                <div class="api-tab-scroll">
                  <KeyValueEditor label="Form fields" rows={parseFormBody(draft().body)} namePlaceholder="Field" onChange={(rows) => props.patch({ body: JSON.stringify(rows) })} />
                </div>
              </Match>
              <Match when={draft().bodyMode === 'json' || draft().bodyMode === 'text'}>
                <BodyEditor entry={props.entry} mode={draft().bodyMode as 'json' | 'text'} text={draft().body} onChange={(body) => props.patch({ body })} onSend={props.onSend} />
              </Match>
            </Switch>
          </Match>
          <Match when={tab() === 'auth'}>
            <div class="api-tab-tools">
              <select class="g-select" aria-label="Auth type" value={draft().auth.mode} onChange={(e) => props.patch({ auth: emptyAuth(e.currentTarget.value as AuthConfig['mode']) })}>
                <For each={[...AUTH_MODES]}>{(mode) => <option value={mode}>{AUTH_LABEL[mode]}</option>}</For>
              </select>
            </div>
            <div class="api-tab-scroll">
              <AuthFields auth={draft().auth} onChange={(auth) => props.patch({ auth })} />
            </div>
          </Match>
          <Match when={tab() === 'vars'}>
            <div class="api-tab-scroll">
              <p class="api-note">Values here replace the project’s variables for this request only.</p>
              <KeyValueEditor
                label="Variable overrides"
                rows={varRows()}
                toggles={false}
                namePlaceholder="Variable"
                onChange={(rows) => props.patch({ vars: Object.fromEntries(rows.filter((r) => r.name).map((r) => [r.name, r.value])) })}
              />
            </div>
          </Match>
        </Switch>
      </div>
    </div>
  )
}
