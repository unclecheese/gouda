import { createSignal, Show } from 'solid-js'
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { adjacentConflict, keepAllConflicts, type ConflictBlock, type ConflictLabels, type ConflictSide } from '@gouda/ui/code-editor/conflicts.ts'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import { Alert, Button, IconButton } from '@gouda/ui/kit.tsx'

/**
 * The head of a conflicted file: how many conflicts are left, moving between them, keeping one side throughout, asking
 * Claude, and marking it resolved, which turns primary once none are left. A file that still has markers asks before
 * it's marked resolved anyway.
 */
export function ConflictBar(props: {
  document: CodeDocument
  blocks: readonly ConflictBlock[]
  sides: ConflictLabels
  onAskClaude(): void
  onMarkResolved(force: boolean): Promise<void>
}) {
  const [refusal, setRefusal] = createSignal<{ message: string; markers: boolean } | null>(null)
  const [marking, setMarking] = createSignal(false)
  const left = () => props.blocks.length
  const move = (direction: 1 | -1) => {
    const { state } = props.document
    const block = adjacentConflict(state, state.selection.main.head, direction)
    if (block) props.document.revealLine(block.open)
  }
  const keepAll = (side: ConflictSide) => {
    if (!props.document.state.readOnly) props.document.dispatch(keepAllConflicts(props.document.state, side))
  }
  // What's on screen is saved first, so the marker check reads the text as it is.
  const markResolved = async (force: boolean) => {
    setRefusal(null)
    setMarking(true)
    try {
      await props.document.flush()
      await props.onMarkResolved(force)
    } catch (error) {
      setRefusal({ message: messageOf(error), markers: error instanceof ApiError && error.code === 'conflict_markers' })
    } finally {
      setMarking(false)
    }
  }
  return (
    <>
      <div class="editor-conflict" role="toolbar" aria-label="Merge conflict">
        <span class="editor-conflict-count">Merge conflict · {left()} left</span>
        <IconButton icon="chevron-up" size={13} title="Previous conflict (⇧F7)" disabled={!left()} onClick={() => move(-1)} />
        <IconButton icon="chevron-down" size={13} title="Next conflict (F7)" disabled={!left()} onClick={() => move(1)} />
        <Button variant="quiet" disabled={!left()} onClick={() => keepAll('ours')}>Keep all {props.sides.ours}</Button>
        <Button variant="quiet" disabled={!left()} onClick={() => keepAll('theirs')}>Keep all {props.sides.theirs}</Button>
        <span class="editor-conflict-end">
          <Button variant="quiet" icon="send" onClick={() => props.onAskClaude()}>Ask Claude to resolve</Button>
          <Button variant={left() ? 'outline' : 'filled'} icon="check" disabled={marking()} onClick={() => void markResolved(false)}>Mark resolved</Button>
        </span>
      </div>
      <Show when={refusal()}>
        {(refused) => (
          <div class="editor-alert">
            <Alert
              actions={
                <>
                  <Show when={refused().markers}>
                    <Button variant="danger" disabled={marking()} onClick={() => void markResolved(true)}>Mark resolved anyway</Button>
                  </Show>
                  <Button variant="quiet" onClick={() => setRefusal(null)}>{refused().markers ? 'Cancel' : 'Dismiss'}</Button>
                </>
              }
            >
              {refused().message}
            </Alert>
          </div>
        )}
      </Show>
    </>
  )
}
