import { createResource, createSignal, Show } from 'solid-js'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { ListedPull, PullListPage } from '@gouda/plugin-github/contract.ts'
import { Button, Dialog, Icon, Label, Spinner } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { openNewWorktree } from '../state/worktrees.ts'
import { SearchPicker } from './SearchPicker.tsx'
import { relativeTime } from './time.ts'

/** Reviews' new worktree: someone else's open pull request, checked out on its branch. */
export function ReviewWorktreeDialog(props: { project: Project; onClose(): void }) {
  const app = useApp()
  const [picked, setPicked] = createSignal<ListedPull | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [loaded] = createResource(() => app.api.get<PullListPage>(`/v1/projects/${props.project.id}/pulls?state=open&filter=others`))
  const pulls = () => (loaded.error ? undefined : loaded()?.pulls.filter((pull) => !pull.worktreeId))
  const loadError = () => (loaded.error ? `Couldn't load pull requests: ${loaded.error instanceof Error ? loaded.error.message : loaded.error}` : null)

  const submit = async (event?: Event) => {
    event?.preventDefault()
    const pull = picked()
    if (!pull || busy()) return
    setBusy(true)
    try {
      const worktree = await app.api.post<Worktree>(`/v1/projects/${props.project.id}/pulls/${pull.number}/checkout`, {})
      openNewWorktree(app, worktree)
      props.onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Review a pull request"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>cancel</Button>
          <Button variant="filled" disabled={!picked() || busy()} onClick={() => void submit()}>create</Button>
        </>
      }
    >
      <form onSubmit={submit} style={{ display: 'contents' }}>
        <Show when={loadError()}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
        <Show when={pulls()} fallback={<Show when={!loadError()}><Spinner /></Show>}>
          {(open) => (
            <div class="g-field">
              <Label>Pull request</Label>
              <SearchPicker
                items={open()}
                fields={(pull) => [`#${pull.number}`, pull.title, pull.headRef, pull.author ?? '']}
                row={(pull) => (
                  <>
                    <Icon name="pr" size={13} />
                    <span class="pick-name">#{pull.number} {pull.title}</span>
                    <span class="pick-meta">{[pull.author, pull.headRef, relativeTime(pull.updatedAt)].filter(Boolean).join(' · ')}</span>
                  </>
                )}
                picked={picked()}
                onPick={(pull) => { setPicked(pull); setError(null) }}
                placeholder="Search by number, title, branch or author"
                none="No one else has an open pull request without a worktree."
                noMatch={(query) => `No pull request matches “${query}”.`}
              />
            </div>
          )}
        </Show>
        <Show when={picked()?.fork}>
          <span class="g-field-hint">It comes from a fork, so it checks out read-only: Gouda can’t push to the fork’s branch.</span>
        </Show>
        <Show when={error()}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
        <button type="submit" hidden />
      </form>
    </Dialog>
  )
}
