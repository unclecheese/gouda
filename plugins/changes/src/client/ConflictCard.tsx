import { Show } from 'solid-js'
import type { ConflictKind, ConflictSides } from '@gouda/core/conflicts.ts'
import { Button, ConfirmButton } from '@gouda/ui/kit.tsx'
import type { ConflictFile } from '../contract/changes.ts'

/** What each side did to the file, naming the sides for what they are. */
function kindText(kind: ConflictKind, sides: ConflictSides): string {
  const ours = sides.ours.label
  const theirs = sides.theirs.label
  switch (kind) {
    case 'both-modified':
      return 'Both sides changed this file.'
    case 'both-added':
      return 'Both sides added this file.'
    case 'deleted-by-us':
      return `${ours} deleted this file, and ${theirs} changed it.`
    case 'deleted-by-them':
      return `${theirs} deleted this file, and ${ours} changed it.`
    case 'added-by-us':
      return `Only ${ours} has this file.`
    case 'added-by-them':
      return `Only ${theirs} has this file.`
    case 'both-deleted':
      return 'Both sides deleted this file.'
  }
}

/**
 * A conflicted file in place of git's combined diff: what each side did, which side is which, and how many conflicts
 * are left. A text file both sides have opens in the editor at its first marker, or starts over from fresh markers.
 * Keeping a side resolves the whole file, which is all a binary or delete/modify conflict can do.
 */
export function ConflictCard(props: {
  file: ConflictFile
  sides: ConflictSides
  busy: boolean
  onOpen?(line?: number): void
  onTake(side: keyof ConflictSides): void
  onRestart(): void
}) {
  const mergeable = () => !props.file.binary && !props.file.link && (props.file.kind === 'both-modified' || props.file.kind === 'both-added')
  const markers = () => {
    if (props.file.binary) return 'Binary file: keep one side.'
    if (props.file.link) return 'Symlink: keep one side.'
    if (!mergeable()) return 'Keep one side to resolve it.'
    const count = props.file.markers
    return count ? `${count} conflict${count === 1 ? '' : 's'} left` : 'No conflict markers left. Mark it resolved.'
  }
  const keep = (side: keyof ConflictSides) => (
    <Button title={`Keep ${props.sides[side].label} for the whole file`} disabled={props.busy} onClick={() => props.onTake(side)}>
      {`Keep ${props.sides[side].label}`}
    </Button>
  )
  return (
    <div class="diff">
      <div class="diff-head">
        <span class="diff-path">{props.file.path}</span>
        <span class="diff-side">conflicted</span>
      </div>
      <div class="conflict-card" role="group" aria-label={`Conflict in ${props.file.path}`}>
        <p class="conflict-kind">{kindText(props.file.kind, props.sides)}</p>
        <dl class="conflict-sides">
          <dt>Ours</dt>
          <dd>{props.sides.ours.label}</dd>
          <dt>Theirs</dt>
          <dd>{props.sides.theirs.label}</dd>
        </dl>
        <p class="conflict-markers">{markers()}</p>
        <div class="conflict-actions">
          <Show when={mergeable() && props.onOpen}>
            {(open) => (
              <Button variant="filled" icon="editor" onClick={() => open()(props.file.line ?? undefined)}>
                Resolve in editor
              </Button>
            )}
          </Show>
          {keep('ours')}
          {keep('theirs')}
          <Show when={mergeable()}>
            <ConfirmButton variant="quiet" icon="undo" confirmLabel="Reset conflict? Edits are lost." disabled={props.busy} onConfirm={() => props.onRestart()}>
              Reset conflict…
            </ConfirmButton>
          </Show>
        </div>
      </div>
    </div>
  )
}
