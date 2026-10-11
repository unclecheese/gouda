import { createMemo, createSignal, For, Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Alert, Avatar, Badge, Button, Chip, ConfirmButton, Facts, StatusDot, TextInput, type Fact } from '@gouda/ui/kit.tsx'
import { canMerge, type MergeMethod } from '../../contract.ts'
import { createTextEdit } from './edit.ts'
import { EditedAlert } from './EditedAlert.tsx'
import { ResolveInWorktree, type ResolveInWorktreeHandler } from './ResolveInWorktree.tsx'
import { avatarUrl, checksDot, checksSummary, mergeReason } from './model.ts'
import type { Pull } from './state.ts'

const STATE_WORD: Record<string, string> = { open: 'Open', draft: 'Draft', closed: 'Closed', merged: 'Merged' }

const MERGE_METHOD_LABEL: Record<MergeMethod, string> = { squash: 'Squash and merge', merge: 'Create a merge commit', rebase: 'Rebase and merge' }
const MERGE_METHOD_WORD: Record<MergeMethod, string> = { squash: 'squash', merge: 'merge commit', rebase: 'rebase' }

/**
 * What the pull request is, where it stands, and the verbs that change that. `onArchive` archives its worktree and
 * `onResolve` takes its base in there, when it has one.
 */
export function Overview(props: { pull: Pull; onReconnect(): void; onArchive?(): void; onResolve?: ResolveInWorktreeHandler }) {
  const pull = () => props.pull.pull()
  const busy = () => props.pull.busy() != null
  const state = () => (pull()?.draft ? 'draft' : pull()?.state ?? 'open')
  const stateTone = () => (state() === 'open' ? 'ok' : state() === 'draft' ? 'neutral' : 'accent')

  const reviewFact = () => {
    const decision = props.pull.reviewDecision()
    if (decision.state === 'none') return <span class="muted">No reviews</span>
    const changes = decision.state === 'changes-requested'
    return (
      <Badge tone={changes ? 'danger' : 'ok'} title={`${changes ? 'Changes requested by' : 'Approved by'} ${decision.reviewers.join(', ')}`}>
        {changes ? 'Changes requested' : 'Approved'}
      </Badge>
    )
  }
  const checksFact = () => {
    const checks = props.pull.detail()?.checks ?? []
    if (!checks.length) return <span class="muted">No checks</span>
    return (
      <>
        <StatusDot {...checksDot(checks)} />
        <span>{checksSummary(checks)}</span>
      </>
    )
  }
  const facts = createMemo((): Fact[] => {
    const p = pull()
    const age = relativeAge(p?.updatedAt ?? null)
    return [
      { label: 'State', value: <Badge tone={stateTone()}>{STATE_WORD[state()] ?? state()}</Badge> },
      ...(p?.author ? [{ label: 'Author', value: <Chip leading={<Avatar src={avatarUrl(p.author)} alt="" />}>{p.author}</Chip> }] : []),
      {
        label: 'Branch',
        wide: true,
        value: (
          <>
            <Chip title={p?.headRef ?? 'head'}>{p?.headRef ?? 'head'}</Chip>
            <span class="muted">→</span>
            <Chip title={p?.baseRef ?? 'base'}>{p?.baseRef ?? 'base'}</Chip>
          </>
        ),
      },
      { label: 'Review', value: reviewFact() },
      { label: 'Checks', value: checksFact() },
      ...(age ? [{ label: 'Updated', value: <span>{age}</span> }] : []),
    ]
  })

  return (
    <div class="pr-overview">
      <div class="pr-heading">
        <span class="pr-eyebrow">#{props.pull.number}</span>
        <Title pull={props.pull} />
      </div>
      <Facts items={facts()} />
      <Show when={state() !== 'closed' && state() !== 'merged'}>
        <MergeBox pull={props.pull} />
      </Show>
      <Show when={state() === 'closed'}>
        <div class="pr-actions">
          <Button disabled={busy()} onClick={() => void props.pull.run('reopen', () => props.pull.post('/reopen'))}>Reopen</Button>
        </div>
      </Show>
      <Show when={state() === 'merged' && (props.pull.branch()?.deletable || props.onArchive)}>
        <div class="pr-actions">
          <Show when={props.pull.branch()?.deletable}>
            <Button
              disabled={busy()}
              title={`Delete ${props.pull.branch()!.name} on GitHub. The local branch stays.`}
              onClick={() => void props.pull.run('delete-branch', () => props.pull.del('/branch')).then(() => props.pull.reloadBranch())}
            >
              Delete branch
            </Button>
          </Show>
          <Show when={props.onArchive}>
            {(archive) => <Button disabled={busy()} onClick={() => archive()()}>Archive worktree</Button>}
          </Show>
        </div>
      </Show>
      <Show when={props.pull.actionError()}>
        {(text) => (
          <Alert actions={props.pull.actionNeedsReconnect() ? <Button onClick={() => props.onReconnect()}>Reconnect GitHub</Button> : undefined}>
            {text()}
          </Alert>
        )}
      </Show>
      <Show when={props.pull.conflicting()}>
        <Alert
          tone="warn"
          title="This branch has conflicts"
          actions={
            <Show when={props.onResolve && pull()?.baseRef}>
              {(base) => <ResolveInWorktree base={base()} onResolve={props.onResolve!} />}
            </Show>
          }
        >
          <Show
            when={props.pull.conflicts()?.available}
            fallback={props.pull.conflictsLoading() ? 'Checking for conflicting files…' : 'Map this repository to a local checkout to list the conflicting files.'}
          >
            <div class="pr-conflicts" aria-label="Conflicting files">
              <For each={props.pull.conflicts()!.files}>
                {(file) => (
                  <button type="button" class="pr-row" title={file} onClick={() => props.pull.openFile(file)}>
                    <Badge tone="warn">!</Badge>
                    <span class="pr-row-text">{file}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </Alert>
      </Show>
    </div>
  )
}

/** The title, which a click turns into a box to rewrite it in. Enter saves and Escape cancels. */
function Title(props: { pull: Pull }) {
  const edit = createTextEdit(props.pull, 'title', createSignal(''))
  return (
    <Show
      when={edit.editing()}
      fallback={
        <h2 class="pr-title">
          <button type="button" class="pr-title-button" title="Edit title" onClick={edit.start}>{props.pull.pull()?.title}</button>
        </h2>
      }
    >
      <div class="pr-title-edit">
        <TextInput
          aria-label="Title"
          autofocus
          value={edit.value()}
          disabled={edit.saving()}
          onInput={(e) => edit.setValue(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void edit.save()
            else if (e.key === 'Escape') edit.cancel()
            else return
            e.preventDefault()
            e.stopPropagation()
          }}
        />
        <div class="pr-actions">
          <Button variant="filled" aria-label="Save title" disabled={edit.saving() || !edit.value().trim()} onClick={() => void edit.save()}>Save</Button>
          <Button variant="quiet" disabled={edit.saving()} onClick={edit.cancel}>Cancel</Button>
        </div>
        <EditedAlert edit={edit} />
      </div>
    </Show>
  )
}

/** Two rows: the one primary verb for this state, then the quieter ones. A draft can't merge, so its primary is the way out of draft. */
function MergeBox(props: { pull: Pull }) {
  const p = () => props.pull.pull()
  const busy = () => props.pull.busy() != null
  const run = props.pull.run
  const draft = () => p()?.draft === true
  const autoMerge = () => !draft() && p()?.autoMergeEnabled === true
  const status = () => p()?.mergeStateStatus ?? null
  const behind = () => !draft() && !autoMerge() && status() === 'BEHIND'
  const held = () => !draft() && !autoMerge() && (status() === 'BLOCKED' || behind())
  const offerAutoMerge = () => held() && (props.pull.mergeSettings()?.autoMergeAllowed ?? true)
  const reason = () => (autoMerge() ? null : mergeReason(draft() ? 'DRAFT' : status(), p()?.baseRef ?? null))
  const method = props.pull.mergeMethod
  const mergeTitle = () => {
    if (props.pull.conflicting()) return 'Resolve merge conflicts before merging'
    return canMerge(status()) ? undefined : reason()?.text
  }
  return (
    <div class="pr-merge">
      <Show when={reason()}>
        {(r) => <p class="pr-merge-reason" data-tone={r().tone}>{r().text}</p>}
      </Show>
      <div class="pr-actions">
        <Show when={draft()}>
          <Button variant="filled" disabled={busy()} onClick={() => void run('ready', () => props.pull.post('/draft', { draft: false }))}>Ready for review</Button>
        </Show>
        <Show when={autoMerge()}>
          <Button disabled={busy()} onClick={() => void run('auto-merge', () => props.pull.del('/auto-merge'))}>Turn off auto-merge</Button>
          <span class="muted">Merges on its own when checks pass.</span>
        </Show>
        <Show when={behind()}>
          <Button variant="filled" disabled={busy()} onClick={() => void run('update-branch', () => props.pull.post('/update-branch'))}>Update branch</Button>
        </Show>
        <Show when={offerAutoMerge()}>
          <Button disabled={busy()} onClick={() => void run('auto-merge', () => props.pull.post('/auto-merge', { method: method() }))}>
            Enable auto-merge ({MERGE_METHOD_WORD[method()]})
          </Button>
        </Show>
        <Show when={!draft() && !autoMerge() && !held()}>
          <Button
            variant="filled"
            disabled={busy() || props.pull.conflicting() || !canMerge(status())}
            title={mergeTitle()}
            onClick={() => void run('merge', () => props.pull.post('/merge', { method: method() }))}
          >
            Merge
          </Button>
        </Show>
        <Show when={!draft() && !autoMerge()}>
          <select class="g-select" aria-label="Merge method" value={method()} onChange={(e) => props.pull.setMergeMethod(e.currentTarget.value as MergeMethod)}>
            <For each={props.pull.mergeMethods()}>{(m) => <option value={m}>{MERGE_METHOD_LABEL[m]}</option>}</For>
          </select>
        </Show>
      </div>
      <div class="pr-actions">
        <Show when={!draft()}>
          <Button variant="quiet" disabled={busy()} onClick={() => void run('draft', () => props.pull.post('/draft', { draft: true }))}>Convert to draft</Button>
        </Show>
        <ConfirmButton variant="quiet" confirmLabel="Close pull request?" disabled={busy()} onConfirm={() => void run('close', () => props.pull.post('/close'))}>
          Close
        </ConfirmButton>
      </div>
    </div>
  )
}
