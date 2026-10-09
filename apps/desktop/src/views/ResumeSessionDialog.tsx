import { createResource, createSignal, For, Match, Show, Switch } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ExternalSession } from '@gouda/plugin-agents/contract/external.ts'
import { Button, Dialog } from '@gouda/ui/kit.tsx'
import { formatCost } from '@gouda/ui/usage.tsx'
import { useApp } from '../state/app.tsx'
import { resumeSession } from '../state/sessions.ts'
import { relativeTime } from './time.ts'

export function ResumeSessionDialog(props: { worktree: Worktree; onClose(): void }) {
  const app = useApp()
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal<string | null>(null)
  const [sessions] = createResource(() => app.api.get<ExternalSession[]>(`/v1/worktrees/${props.worktree.id}/claude-sessions`))

  const resume = async (session: ExternalSession) => {
    if (busy()) return
    setBusy(session.id)
    setError(null)
    try {
      await resumeSession(app, props.worktree, session.id)
      props.onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog title="Resume session" width={520} onClose={props.onClose} footer={<Button onClick={props.onClose}>cancel</Button>}>
      <span class="g-field-hint">Claude Code sessions started in <code>{props.worktree.path}</code>. Quit it in the terminal first, so two Claudes aren't writing the same session.</span>
      <Switch>
        <Match when={sessions.error}>
          {(e) => <span class="g-field-error">Couldn't read Claude Code's sessions: {e() instanceof Error ? (e() as Error).message : String(e())}</span>}
        </Match>
        <Match when={sessions.loading}><span class="g-field-hint">Loading…</span></Match>
        <Match when={sessions()?.length === 0}><span class="g-field-hint">No Claude Code sessions in this folder yet.</span></Match>
        <Match when={sessions()}>
          {(list) => (
            <div class="resume-list">
              <For each={list()}>
                {(session) => (
                  <button type="button" class="resume-row" disabled={busy() != null} title={session.title} onClick={() => void resume(session)}>
                    <span class="resume-title">{session.title}</span>
                    <span class="resume-meta">{[relativeTime(session.updatedAt), session.gitBranch, session.costUsd != null && formatCost(session.costUsd)].filter(Boolean).join(' · ')}</span>
                  </button>
                )}
              </For>
            </div>
          )}
        </Match>
      </Switch>
      <Show when={error()}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
    </Dialog>
  )
}
