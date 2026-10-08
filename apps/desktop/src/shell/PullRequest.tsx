import { onCleanup, Show } from 'solid-js'
import { EmptyState } from '@gouda/ui/kit.tsx'
import { githubCommands } from '@gouda/plugin-github/client/commands.ts'
import { PullRequestView } from '@gouda/plugin-github/client/pr/PullRequestView.tsx'
import { openExternal } from '../state/dialogs.ts'
import { useApp, type ShellContext } from '../state/app.tsx'
import { openInEditor } from '../state/editor.ts'

export function PullRequest() {
  const app = useApp()
  const target = () => {
    const worktree = app.worktree()
    const pr = worktree ? app.data.prs[worktree.id] : undefined
    const repo = app.project()?.githubRepo
    return pr && repo ? { repo, number: pr.number, key: `${repo}#${pr.number}` } : null
  }
  return (
    <Show when={target()} keyed fallback={<EmptyState icon="pr" title="No pull request for this branch" />}>
      {(t) => (
        <PullRequestView
          api={app.api}
          repo={t.repo}
          number={t.number}
          onOpen={(url) => void openExternal(url).catch(app.fail)}
          onReconnect={() => app.setUi('settingsOpen', true)}
          onOpenInEditor={(path, line, from) => openInEditor(app, { path, line }, from)}
        />
      )}
    </Show>
  )
}

export function PullRequestCommands() {
  const app = useApp()
  onCleanup(app.commands.register(...githubCommands<ShellContext>({
    linked: (ctx) => ctx.app.data.prs[ctx.worktree!.id] != null,
    open: (ctx) => ctx.app.setUi({ tool: 'pr', section: null }),
  })))
  return null
}
