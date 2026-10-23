import { createSignal, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, Dialog, Field, Kbd } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { startWithPrompt } from '../state/sessions.ts'
import { delegation } from '../state/stacks.ts'

/** Asks what needs doing on a stack, then starts Claude on it in the stack's home worktree, to put each part on its branch. */
export function DelegateDialog(props: { worktree: Worktree; onClose(): void }) {
  const app = useApp()
  const [task, setTask] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const canStart = () => task().trim().length > 0 && !busy()

  const start = async () => {
    if (!canStart()) return
    setBusy(true)
    setError(null)
    try {
      await startWithPrompt(app, props.worktree, delegation(task()))
      props.onClose()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Delegate to Claude"
      width={520}
      onClose={props.onClose}
      footer={
        <>
          <Button disabled={busy()} onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" icon="agent" disabled={!canStart()} onClick={() => void start()}>{busy() ? 'Starting…' : 'Start'}</Button>
        </>
      }
    >
      <span class="g-field-hint">Claude works in {props.worktree.name}, at the top of the stack, and commits each part of the task to the branch it belongs on.</span>
      <Field label="Task" hint={<><Kbd>⌘⏎</Kbd> to start</>}>
        <textarea
          class="g-input delegate-task"
          aria-label="Task"
          rows={6}
          autofocus
          placeholder="What needs doing?"
          value={task()}
          onInput={(e) => setTask(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
            e.preventDefault()
            void start()
          }}
        />
      </Field>
      <Show when={error()}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
    </Dialog>
  )
}
