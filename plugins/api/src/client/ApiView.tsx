import { createSignal, For, onCleanup, Show } from 'solid-js'
import { Alert, Badge, Button, IconButton, PanelResize } from '@gouda/ui/kit.tsx'
import { HTTP_METHODS } from '../contract.ts'
import { looksLikeCurl } from '../model.ts'
import type { ApiToolApi } from './api.ts'
import { apiPanel, type ApiPanel } from './panel.ts'
import { RequestList } from './RequestList.tsx'
import { RequestTabs } from './RequestTabs.tsx'
import { ResponseView } from './ResponseView.tsx'
import { SaveRequestDialog } from './SaveRequestDialog.tsx'
import { VariablesView } from './VariablesView.tsx'
import './api.css'

function RequestBar(props: { panel: ApiPanel }) {
  const entry = () => props.panel.active()
  const draft = () => entry().draft()
  /** A curl command typed or pasted into the URL fills the whole request in instead. */
  const commit = (value: string) => looksLikeCurl(value) && props.panel.importCurl(value)
  return (
    <div class="api-bar">
      <select class="g-input api-method-select" aria-label="Method" data-method={draft().method} value={draft().method} onChange={(e) => props.panel.patch({ method: e.currentTarget.value })}>
        <For each={[...HTTP_METHODS]}>{(m) => <option value={m}>{m}</option>}</For>
      </select>
      <input
        class="g-input api-url"
        aria-label="URL"
        placeholder="{{BASE_URL}}/users, or paste a curl command"
        spellcheck={false}
        autocomplete="off"
        value={draft().url}
        onInput={(e) => props.panel.patch({ url: e.currentTarget.value })}
        onPaste={(e) => {
          const text = e.clipboardData?.getData('text/plain') ?? ''
          if (looksLikeCurl(text) && props.panel.importCurl(text)) e.preventDefault()
        }}
        onBlur={(e) => commit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.metaKey) return
          e.preventDefault()
          if (!commit(e.currentTarget.value)) void props.panel.send()
        }}
      />
      <Show
        when={entry().sending()}
        fallback={<Button variant="filled" icon="send" title="Send ⌘↵" onClick={() => void props.panel.send()}>Send</Button>}
      >
        <Button icon="square" title="Stop the send" onClick={() => props.panel.cancel()}>Cancel</Button>
      </Show>
    </div>
  )
}

function MetaBar(props: { panel: ApiPanel; onRename(): void }) {
  const entry = () => props.panel.active()
  const draft = () => entry().draft()
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  const copy = () =>
    void navigator.clipboard?.writeText(props.panel.curl()).then(() => {
      setCopied(true)
      clearTimeout(timer)
      timer = setTimeout(() => setCopied(false), 1500)
    })
  return (
    <div class="api-meta">
      <button type="button" class="api-name" title={entry().id() ? 'Rename or move' : 'Name and save'} onClick={() => props.onRename()}>
        <Show when={draft().scope === 'project' && draft().folder}><span class="api-name-folder">{draft().folder}/</span></Show>
        {draft().name}
      </button>
      <Show when={entry().id() && draft().scope === 'worktree'}><Badge title="Only this worktree lists it">This worktree</Badge></Show>
      <Show when={entry().dirty()}><Badge tone="accent">{entry().id() ? 'Unsaved changes' : 'Not saved'}</Badge></Show>
      <span class="spacer" />
      <IconButton icon={copied() ? 'check' : 'copy'} size={13} title={copied() ? 'Copied' : 'Copy as curl'} onClick={copy} />
      <Button disabled={props.panel.saving() || (!!entry().id() && !entry().dirty())} title="Save ⌘S" onClick={() => void props.panel.saveOrAsk()}>
        {entry().id() ? 'Save' : 'Save…'}
      </Button>
    </div>
  )
}

/**
 * A worktree's API tool: the requests it can open on the left, and the one on screen beside them, its
 * URL bar over what it sends and what came back. Sending happens in the service, so a request reaches
 * whatever the worktree's own processes can, with the project's variables filled in.
 */
export function ApiView(props: { api: ApiToolApi; worktreeId: string; projectId: string }) {
  const panel = apiPanel(props.api, props.worktreeId, props.projectId)
  const entry = () => panel.active()
  const keys = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !e.metaKey || panel.view() !== 'requests') return
    if (e.key === 'Enter') {
      e.preventDefault()
      void panel.send()
    } else if (e.key === 's' && !e.shiftKey) {
      e.preventDefault()
      void panel.saveOrAsk()
    }
  }
  return (
    <div class="api" onKeyDown={keys}>
      <RequestList panel={panel} />
      <PanelResize id="api-list" label="Resize the request list" min={180} />
      <div class="api-detail">
        <Show when={panel.view() === 'requests'} fallback={<VariablesView panel={panel} />}>
          <RequestBar panel={panel} />
          <MetaBar panel={panel} onRename={() => panel.setSaveOpen(true)} />
          <Show when={panel.notice()}>
            {(message) => <div class="api-notice"><Alert actions={<Button onClick={() => panel.setNotice(null)}>Dismiss</Button>}>{message()}</Alert></div>}
          </Show>
          <Show when={entry().id() && panel.lists().project.concat(panel.lists().worktree).find((r) => r.id === entry().id())?.unreadable}>
            <div class="api-notice"><Alert tone="warn">This request’s saved details couldn’t be decrypted, because Gouda’s data key changed. Fill it in again and save it.</Alert></div>
          </Show>
          <div class="api-split">
            <RequestTabs entry={entry()} patch={panel.patch} onSend={() => void panel.send()} />
            <PanelResize id="api-request" label="Resize the request and response" min={260} />
            <ResponseView entry={entry()} />
          </div>
        </Show>
      </div>
      <Show when={panel.saveOpen()}>
        <SaveRequestDialog
          target={{ name: entry().draft().name, folder: entry().draft().folder, scope: entry().draft().scope }}
          folders={panel.folders()}
          save={(target) => panel.save(target)}
          onClose={() => panel.setSaveOpen(false)}
        />
      </Show>
    </div>
  )
}
