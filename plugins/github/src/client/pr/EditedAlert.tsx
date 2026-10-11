import { Show } from 'solid-js'
import { Alert, Button } from '@gouda/ui/kit.tsx'
import type { TextEdit } from './edit.ts'

/** What GitHub holds now that an edit found changed under it, with the choice of which to keep. */
export function EditedAlert(props: { edit: TextEdit }) {
  return (
    <Show when={props.edit.theirs()}>
      {(theirs) => (
        <Alert
          tone="warn"
          title="Changed on GitHub since you started"
          actions={
            <>
              <Button disabled={props.edit.saving()} onClick={() => void props.edit.keepMine()}>Keep mine</Button>
              <Button variant="quiet" disabled={props.edit.saving()} onClick={props.edit.useTheirs}>Use theirs</Button>
            </>
          }
        >
          <div class="pr-theirs">{theirs().value || 'Now empty.'}</div>
        </Alert>
      )}
    </Show>
  )
}
