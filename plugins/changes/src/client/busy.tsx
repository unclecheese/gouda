import { ApiError } from '@gouda/ui/errors.ts'
import { Button } from '@gouda/ui/kit.tsx'

/** The server refused because Claude or a workflow run is working in the worktree; sending it again with `force` goes ahead. */
export const isBusy = (error: unknown): error is ApiError => error instanceof ApiError && error.code === 'worktree_busy'

/** Asks whether to `verb` anyway, after the server said what's working in the worktree. */
export function BusyConfirm(props: { message: string; verb: string; onConfirm(): void; onCancel(): void }) {
  return (
    <div class="changes-busy" role="alertdialog" aria-label={`${props.verb} anyway?`}>
      <span class="changes-busy-text">{props.message} {props.verb} anyway?</span>
      <Button variant="danger" onClick={() => props.onConfirm()}>{props.verb} anyway</Button>
      <Button variant="quiet" onClick={() => props.onCancel()}>Cancel</Button>
    </div>
  )
}
