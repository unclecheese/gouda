import { createEffect, createMemo, createSignal, For, onMount, Show } from 'solid-js'
import { BYPASS_PERMISSIONS, BYPASS_WARNING, permissionModeName, STEP_SETTINGS_FIXED, type PermissionMode, type RemoteControl, type SessionChoice } from '@gouda/protocol/domain.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import type { AgentCommand } from '../contract/events.ts'
import { fromBlob, fromPath, isImage, withFiles, type DraftFile } from './promptFiles.ts'
import { RemotePill } from './RemotePill.tsx'
import { createSetting, CyclePill, MenuPill, type SettingKey } from './SessionSettings.tsx'

export type ComposerHandle = { focus(): void }

export function Composer(props: {
  placeholder: string
  closed?: boolean
  running: boolean
  commands?: AgentCommand[]
  /** The text being written, when the caller keeps it, e.g. so it outlives the composer. */
  draft?: string
  onDraft?(text: string): void
  /** The files to send with the text, when the caller keeps them. */
  files?: DraftFile[]
  onFiles?(files: DraftFile[]): void
  /** Picks files to attach by their paths. Absent picks them in the browser's own picker, which sends their bytes. */
  pickFiles?(): Promise<string[] | null>
  /** The permission mode Claude runs the session in, and the ones it offers. */
  mode?: string
  modes?: PermissionMode[]
  /** The model Claude runs the session on, and the ones it offers. */
  model?: string
  models?: SessionChoice[]
  /** The effort Claude puts into a turn, and the levels the model offers. */
  effort?: string
  efforts?: SessionChoice[]
  /** Where claude.ai has the session while Remote Control shares it. */
  remote?: RemoteControl
  /** Shares the session through Remote Control, or stops. Absent leaves Remote Control out. */
  onRemote?(enabled: boolean): Promise<void>
  onOpenRemote?(url: string): void
  /** Absent shows the settings without letting them change; false when one didn't change, which puts it back. */
  onSetting?(key: SettingKey, value: string): Promise<boolean> | boolean
  onSend(text: string, files: DraftFile[]): Promise<boolean> | boolean
  /** Sends into the turn under way, for Claude to read at its next step, with ⌘⏎ while it runs. Absent sends as ⏎ does. */
  onSendNow?(text: string, files: DraftFile[]): Promise<boolean> | boolean
  /** Starts what's written in a new session carrying on from this one, resolving true once it's taken. Absent leaves branching out. */
  onBranch?(text: string, files: DraftFile[]): Promise<boolean>
  onInterrupt(): void
  ref?: (handle: ComposerHandle) => void
  /** Takes focus when it appears, unless a dialog is open. */
  autofocus?: boolean
}) {
  const [local, setLocal] = createSignal('')
  const draft = () => props.draft ?? local()
  const setDraft = (text: string) => (props.onDraft ? props.onDraft(text) : setLocal(text))
  const [localFiles, setLocalFiles] = createSignal<DraftFile[]>([])
  const files = () => props.files ?? localFiles()
  const setFiles = (list: DraftFile[]) => (props.onFiles ? props.onFiles(list) : setLocalFiles(list))
  const attach = (added: DraftFile[]) => added.length && setFiles(withFiles(files(), added))
  let picker: HTMLInputElement | undefined
  const [active, setActive] = createSignal(0)
  const [dismissed, setDismissed] = createSignal(false)
  let textarea: HTMLTextAreaElement | undefined
  props.ref?.({ focus: () => textarea?.focus() })
  onMount(() => {
    if (!props.autofocus) return
    requestAnimationFrame(() => {
      if (!textarea || document.querySelector('.g-overlay')) return
      textarea.focus()
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })
  })

  const resize = () => {
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`
  }
  createEffect(() => {
    draft()
    resize()
  })

  const matches = createMemo(() => {
    const typed = /^\/(\S*)$/.exec(draft())?.[1]
    if (typed == null || dismissed()) return []
    const query = typed.toLowerCase()
    const all = props.commands ?? []
    return [
      ...all.filter((c) => c.name.toLowerCase().startsWith(query)),
      ...all.filter((c) => !c.name.toLowerCase().startsWith(query) && c.name.toLowerCase().includes(query)),
    ]
  })

  const complete = (command: AgentCommand | undefined) => {
    if (!command || !textarea) return
    const text = `/${command.name} `
    setDraft(text)
    textarea.value = text
    textarea.setSelectionRange(text.length, text.length)
    textarea.focus()
  }

  const edit = (value: string) => {
    setDraft(value)
    setActive(0)
    setDismissed(false)
  }

  const blocked = () => (props.closed ? 'This session is closed' : !draft().trim() && !files().length ? 'Type a message' : null)

  const pick = async () => {
    if (!props.pickFiles) return picker?.click()
    const paths = await props.pickFiles()
    if (paths) attach(paths.map(fromPath))
    textarea?.focus()
  }
  const attachBlobs = async (list: File[]) => attach(await Promise.all(list.map(fromBlob)))

  // A copy that carries text as well as files, such as cells from a spreadsheet, pastes as its text.
  const onPaste = (event: ClipboardEvent) => {
    const pasted = [...(event.clipboardData?.files ?? [])]
    if (!pasted.length || event.clipboardData?.getData('text/plain')) return
    event.preventDefault()
    void attachBlobs(pasted)
  }

  const setting = (key: SettingKey, current: () => string | undefined) =>
    createSetting(current, (value) => props.onSetting?.(key, value) ?? false)
  const mode = setting('mode', () => props.mode)
  const model = setting('model', () => props.model)
  const effort = setting('effort', () => props.effort)
  const fixed = () => (props.closed ? 'This session is closed' : props.onSetting ? undefined : STEP_SETTINGS_FIXED)

  /** Hands what's written to `take`, and clears it once taken. */
  const handOver = async (take: (text: string, files: DraftFile[]) => Promise<boolean> | boolean) => {
    const text = draft().trim()
    const sending = files()
    const settling = [model, effort, mode].filter((s) => s.pending())
    if (settling.length) await Promise.all(settling.map((s) => s.flush()))
    if (!(await take(text, sending))) return
    setDraft('')
    const sent = new Set(sending.map((f) => f.key))
    setFiles(files().filter((f) => !sent.has(f.key)))
  }
  const send = async (now = false) => {
    if (blocked()) return
    await handOver(now && props.running && props.onSendNow ? props.onSendNow : props.onSend)
  }
  const [branching, setBranching] = createSignal(false)
  const branch = async () => {
    if (branching() || !props.onBranch) return
    setBranching(true)
    try {
      await handOver(props.onBranch)
    } finally {
      setBranching(false)
    }
  }

  const onKey = (event: KeyboardEvent) => {
    const open = matches().length > 0
    if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((i) => (i + step + matches().length) % matches().length)
      document.querySelectorAll('.command-row')[active()]?.scrollIntoView?.({ block: 'nearest' })
    } else if (open && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.isComposing))) {
      event.preventDefault()
      complete(matches()[active()])
    } else if (open && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setDismissed(true)
    } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      void send(event.metaKey || event.ctrlKey)
    } else if (event.key === 'Escape' && props.running) {
      event.preventDefault()
      props.onInterrupt()
    }
  }

  return (
    <div class="composer-wrap">
      <Show when={matches().length}>
        <div class="command-list" role="listbox" aria-label="Commands">
          <For each={matches()}>
            {(command, i) => (
              <div
                role="option"
                class="command-row"
                aria-selected={i() === active()}
                onMouseEnter={() => setActive(i())}
                onMouseDown={(e) => { e.preventDefault(); complete(command) }}
              >
                <span class="command-name">/{command.name}</span>
                <Show when={command.hint}><span class="command-hint">{command.hint}</span></Show>
                <span class="command-description">{command.description}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
      <div class="composer">
        <Show when={mode.shown() === BYPASS_PERMISSIONS}>
          <div class="mode-warning" role="alert">Bypass permissions: {BYPASS_WARNING}.</div>
        </Show>
        <Show when={files().length}>
          <div class="composer-files">
            <For each={files()}>
              {(file) => (
                <span class="file-chip" title={file.path ?? file.name}>
                  <Show when={file.data && isImage(file)} fallback={<Icon name={isImage(file) ? 'image' : 'file'} size={12} />}>
                    <img src={`data:${file.mimeType};base64,${file.data}`} alt="" />
                  </Show>
                  <span class="file-name">{file.name}</span>
                  <button type="button" class="file-remove" aria-label={`Remove ${file.name}`} title="Remove" onClick={() => setFiles(files().filter((f) => f.key !== file.key))}>
                    <Icon name="x" size={10} stroke={2.4} />
                  </button>
                </span>
              )}
            </For>
          </div>
        </Show>
        <div class="composer-input">
          <span class="glyph">›</span>
          <textarea
            ref={textarea}
            rows={2}
            value={draft()}
            placeholder={props.placeholder}
            disabled={props.closed}
            spellcheck={false}
            aria-label="Prompt"
            onInput={(e) => edit(e.currentTarget.value)}
            onKeyDown={onKey}
            onPaste={onPaste}
          />
        </div>
        <div class="composer-bar">
          <button type="button" class="attach-pill" title="Attach files. Paste or drop them here too" disabled={props.closed} onClick={() => void pick()}>
            <Icon name="paperclip" size={12} stroke={2.2} />attach
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const list = [...(e.currentTarget.files ?? [])]
              e.currentTarget.value = ''
              void attachBlobs(list)
            }}
          />
          <Show when={props.onRemote != null}>
            <RemotePill remote={props.remote} disabled={props.closed} onToggle={(enabled) => props.onRemote!(enabled)} onOpen={(url) => props.onOpenRemote?.(url)} />
          </Show>
          <Show when={props.closed}><span class="composer-hint">This session is closed</span></Show>
          <div class="composer-settings">
            <Show when={props.model && props.models?.length}>
              <MenuPill label="Model" value={model.shown()} choices={props.models!} name={modelName} fixed={fixed()} onPick={model.pick} />
            </Show>
            <Show when={props.effort && props.efforts?.length}>
              <CyclePill label="Effort" value={effort.shown()} choices={props.efforts!} name={(c) => c.name.toLowerCase()} fixed={fixed()} onPick={effort.pick} />
            </Show>
            <Show when={props.mode && props.modes?.length}>
              <CyclePill
                label="Mode"
                value={mode.shown()}
                choices={props.modes!}
                name={permissionModeName}
                fixed={fixed()}
                danger={mode.shown() === BYPASS_PERMISSIONS}
                onPick={mode.pick}
              />
            </Show>
          </div>
          <Show when={props.onBranch}>
            <button
              type="button"
              class="g-button branch"
              data-variant="quiet"
              disabled={props.closed || branching()}
              title={draft().trim() || files().length ? 'Send this to a new session that carries on from this one' : 'Open a new session that carries on from this one'}
              onClick={() => void branch()}
            >
              <Icon name="git-branch" size={12} stroke={2.2} />branch
            </button>
          </Show>
          <button
            type="button"
            class="g-button send"
            data-variant={blocked() ? 'quiet' : 'filled'}
            aria-label="Send"
            aria-disabled={blocked() != null}
            title={blocked() ?? (props.running ? `Send. Claude takes it after this turn${props.onSendNow ? ', or with ⌘⏎ at its next step' : ''}` : 'Send')}
            onClick={() => void send()}
          >
            send <span>⏎</span>
          </button>
        </div>
      </div>
    </div>
  )
}

/** A model as its pill names it, without Claude's recommendation. */
const modelName = (model: SessionChoice): string => model.name.replace(/\s*\(recommended\)$/i, '')
