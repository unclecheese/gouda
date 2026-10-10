import { createSignal, Show } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import { Button } from '@gouda/ui/kit.tsx'

/** The server refused because Claude or a workflow run is working in the worktree; sending it again with `force` goes ahead. */
const isBusy = (error: unknown): error is ApiError => error instanceof ApiError && error.code === 'worktree_busy'

type Held = { message: string; verb: string; retry(): void }

export type BusyHold = ReturnType<typeof createBusyHold>

/** An action the server held back because something's working in the worktree, waiting to be confirmed or cancelled. */
export function createBusyHold() {
  const [held, setHeld] = createSignal<Held | null>(null)
  return {
    held,
    clear: () => setHeld(null),
    /** Holds the action when `error` says the worktree is busy, and says whether it did. Confirming clears it and runs `retry`, which sends it with `force`. */
    hold(error: unknown, verb: string, retry: () => void): boolean {
      if (!isBusy(error)) return false
      setHeld({ message: error.message, verb, retry: () => {
        setHeld(null)
        retry()
      } })
      return true
    },
  }
}

/** Asks whether to go ahead anyway with the action `hold` holds, after the server said what's working in the worktree. */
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
