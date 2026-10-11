import { createSignal, Show } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import { Button } from '@gouda/ui/kit.tsx'

type Held = { message: string; verb: string; retry(): void }

export type BusyHold = ReturnType<typeof createBusyHold>

/**
 * An action the server refused with `code`, waiting to be confirmed or cancelled: by default because Claude or a
 * workflow run is working in the worktree. Sending it again with `force` goes ahead.
 */
export function createBusyHold(code = 'worktree_busy') {
  const [held, setHeld] = createSignal<Held | null>(null)
  return {
    held,
    clear: () => setHeld(null),
    /** Holds the action when `error` has the hold's code, and says whether it did. Confirming clears it and runs `retry`, which sends it with `force`. */
    hold(error: unknown, verb: string, retry: () => void): boolean {
      if (!(error instanceof ApiError && error.code === code)) return false
      setHeld({ message: error.message, verb, retry: () => {
        setHeld(null)
        retry()
      } })
      return true
    },
  }
}

/** Asks whether to go ahead anyway with the action `hold` holds, after the server said why it refused. */
export function BusyConfirm(props: { hold: BusyHold }) {
  return (
    <Show when={props.hold.held()}>
      {(held) => (
        <div class="changes-busy" role="alertdialog" aria-label={`${held().verb} anyway?`}>
          <span class="changes-busy-text">{held().message} {held().verb} anyway?</span>
          <Button variant="danger" onClick={() => held().retry()}>{held().verb} anyway</Button>
          <Button variant="quiet" onClick={() => props.hold.clear()}>Cancel</Button>
        </div>
      )}
    </Show>
  )
}
