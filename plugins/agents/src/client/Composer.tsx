import { createSignal } from 'solid-js'
import { Icon } from '@gouda/ui/kit.tsx'

export type ComposerHandle = { focus(): void }

export function Composer(props: {
  placeholder: string
  disabled?: boolean
  running: boolean
  onSend(text: string): Promise<boolean> | boolean
  onInterrupt(): void
  ref?: (handle: ComposerHandle) => void
}) {
  const [draft, setDraft] = createSignal('')
  let textarea: HTMLTextAreaElement | undefined
  props.ref?.({ focus: () => textarea?.focus() })

  const resize = () => {
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`
  }

  const send = async () => {
    const text = draft().trim()
    if (!text || props.disabled || props.running) return
    if (await props.onSend(text)) {
      setDraft('')
      queueMicrotask(resize)
    }
  }

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      void send()
    } else if (event.key === 'Escape' && props.running) {
      event.preventDefault()
      props.onInterrupt()
    }
  }

  const ready = () => draft().trim().length > 0 && !props.disabled && !props.running

  return (
    <div class="composer-wrap">
      <div class="composer">
        <div class="composer-input">
          <span class="glyph">›</span>
          <textarea
            ref={textarea}
            rows={2}
            value={draft()}
            placeholder={props.placeholder}
            disabled={props.disabled}
            spellcheck={false}
            aria-label="Prompt"
            onInput={(e) => { setDraft(e.currentTarget.value); resize() }}
            onKeyDown={onKey}
          />
        </div>
        <div class="composer-bar">
          <button type="button" class="attach-pill" title="Attach files (coming soon)"><Icon name="paperclip" size={12} stroke={2.2} />attach</button>
          <span class="composer-hint">⏎ send · ⇧⏎ newline · esc interrupt</span>
          <button
            type="button"
            class="g-button send"
            data-variant={ready() ? 'filled' : 'quiet'}
            disabled={!ready()}
            title="Send"
            onClick={() => void send()}
          >
            send <span>⏎</span>
          </button>
        </div>
      </div>
    </div>
  )
}
