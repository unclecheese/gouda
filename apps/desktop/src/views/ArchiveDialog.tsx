import { createSignal, For, Show } from 'solid-js'
import { Alert, Button, Dialog } from '@gouda/ui/kit.tsx'
import { archivePrompt } from '../state/worktrees.ts'

/** Asks about what archiving would leave running, with the cleanup ticked by default. */
export function ArchiveDialog() {
  return (
    <Show when={archivePrompt()} keyed>
      {(prompt) => {
        const [checked, setChecked] = createSignal(prompt.concern.action.checked)
        const cancel = () => prompt.resolve(null)
        return (
          <Dialog
            title={`Archive ${prompt.worktree.name}?`}
            onClose={cancel}
            footer={
              <>
                <Button onClick={cancel}>cancel</Button>
                <Button variant="filled" icon="archive" onClick={() => prompt.resolve({ stopContainers: checked() })}>archive</Button>
              </>
            }
          >
            <Alert tone="warn">
              {prompt.concern.message}
              <ul class="archive-details">
                <For each={prompt.concern.details}>{(name) => <li>{name}</li>}</For>
                <Show when={prompt.concern.more}><li>and {prompt.concern.more} more</li></Show>
              </ul>
            </Alert>
            <label class="g-check">
              <input type="checkbox" checked={checked()} onChange={(e) => setChecked(e.currentTarget.checked)} />
              {prompt.concern.action.label}
            </label>
          </Dialog>
        )
      }}
    </Show>
  )
}
