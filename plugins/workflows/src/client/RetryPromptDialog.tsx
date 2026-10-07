import { createSignal, Show } from 'solid-js'
import { Alert, Button, Dialog, Field } from '@gouda/ui/kit.tsx'
import { errorText } from './api.ts'

/** "Retry with an edited prompt": the step's prompt to rewrite, sent as Claude's next turn in the step's session. */
export function RetryPromptDialog(props: {
  prompt: string
  /** Retries the step with the prompt, throwing when the retry is refused. */
  retry(prompt: string): Promise<void>
  onClose(): void
}) {
  const [prompt, setPrompt] = createSignal(props.prompt)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const close = () => !busy() && props.onClose()

  const submit = async () => {
    if (busy() || !prompt().trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.retry(prompt())
      props.onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const focus = (el: HTMLTextAreaElement) => requestAnimationFrame(() => el.focus())

  return (
    <Dialog
      title="Retry with an edited prompt"
      onClose={close}
      width={560}
      footer={
        <>
          <Button disabled={busy()} onClick={close}>Cancel</Button>
          <Button variant="filled" disabled={busy() || !prompt().trim()} onClick={() => void submit()}>{busy() ? 'Retrying…' : 'Retry'}</Button>
        </>
      }
    >
      <Field label="Prompt">
        <textarea
          ref={focus}
          class="g-input workflows-retry-prompt"
          aria-label="Prompt"
          rows={12}
          spellcheck={false}
          value={prompt()}
          onInput={(e) => setPrompt(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
            e.preventDefault()
            void submit()
          }}
        />
      </Field>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
