import { createSignal, Match, Show, Switch, type JSX } from 'solid-js'
import { isLive } from '@gouda/protocol/domain.ts'
import { openExternal } from '../state/dialogs.ts'
import { Button, ComingSoon, ContextMenu, EmptyState, Icon } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { shownTool, ToolsRail } from './ToolsRail.tsx'
import { Provisioning } from '../views/Provisioning.tsx'
import { restoreWorktree } from '../state/worktrees.ts'

export type MainSlots = {
  agent: () => JSX.Element
  changes: () => JSX.Element
  context: () => JSX.Element
  editor: () => JSX.Element
  github: () => JSX.Element
  issues: () => JSX.Element
  pullRequest: () => JSX.Element
  terminal: () => JSX.Element
  archive: () => JSX.Element
  docker: () => JSX.Element
  dockerTool: () => JSX.Element
  database: () => JSX.Element
  devServer: () => JSX.Element
  devServerPill: () => JSX.Element
  badges: () => JSX.Element
  preview: () => JSX.Element
  workflows: () => JSX.Element
  workflowsTool: () => JSX.Element
  usage: () => JSX.Element
}

export function MainPanel(props: MainSlots) {
  const app = useApp()
  const pr = () => {
    const w = app.worktree()
    return w ? app.data.prs[w.id] : undefined
  }
  const tool = () => shownTool(app)
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)
  const openMenu = (event: MouseEvent) => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    setMenu(menu() ? null : { x: rect.left, y: rect.bottom + 4 })
  }

  return (
    <main class="main">
      <Switch>
        <Match when={app.ui.section === 'archive'}>{props.archive()}</Match>
        <Match when={app.ui.section === 'docker'}>{props.docker()}</Match>
        <Match when={app.ui.section === 'workflows'}>{props.workflows()}</Match>
        <Match when={app.ui.section === 'github'}>{props.github()}</Match>
        <Match when={app.ui.section === 'issues'}>{props.issues()}</Match>
        <Match when={!app.worktree()}>
          <EmptyState icon="git-branch" title="No worktree selected" body="Pick a worktree from the sidebar, or add a project to get started." />
        </Match>
        <Match when={app.worktree()}>
          {(worktree) => (
            <>
              <div class="main-header">
                <button type="button" class="main-title" aria-haspopup="menu" aria-expanded={menu() != null} onClick={openMenu}>
                  {worktree().name}
                  <Icon name="chevron-down" size={11} stroke={2.5} />
                </button>
                <Show when={menu()}>
                  {(at) => (
                    <ContextMenu
                      x={at().x}
                      y={at().y}
                      onClose={() => setMenu(null)}
                      items={[
                        {
                          label: 'Resume session…',
                          icon: 'history',
                          disabled: worktree().provisioning != null || worktree().archivedAt != null,
                          onSelect: () => app.setUi('resumeWorktreeId', worktree().id),
                        },
                      ]}
                    />
                  )}
                </Show>
                <span class="branch-pill" title={worktree().branch}>{worktree().branch}</span>
                <Show when={pr()}>
                  {(p) => (
                    <a class="main-pr" href={p().url} title={p().title} onClick={(e) => { e.preventDefault(); void openExternal(p().url).catch(app.fail) }}>
                      #{p().number} ↗
                    </a>
                  )}
                </Show>
                <div class="main-header-right">
                  <Show when={isLive(worktree())}>{props.badges()}</Show>
                  <Show when={app.devServer(worktree().projectId) && isLive(worktree())}>
                    {props.devServerPill()}
                  </Show>
                  {props.usage()}
                </div>
              </div>
              <div class="main-work">
                <div class="main-tool">
                  <Switch fallback={<ComingSoon icon={tool().icon} title={tool().label} />}>
                    <Match when={worktree().provisioning}><Provisioning worktree={worktree()} /></Match>
                    <Match when={tool().id === 'context'}>{props.context()}</Match>
                    <Match when={worktree().archivedAt != null}>
                      <EmptyState
                        icon="archive"
                        title="Archived"
                        body="This worktree's folder was removed. Restore it to pick the work back up."
                        action={<Button icon="undo" onClick={() => void restoreWorktree(app, worktree())}>restore</Button>}
                      />
                    </Match>
                    <Match when={tool().id === 'agent'}>{props.agent()}</Match>
                    <Match when={tool().id === 'pr'}>{props.pullRequest()}</Match>
                    <Match when={tool().id === 'changes'}>{props.changes()}</Match>
                    <Match when={tool().id === 'editor'}>{props.editor()}</Match>
                    <Match when={tool().id === 'docker'}>{props.dockerTool()}</Match>
                    <Match when={tool().id === 'database'}>{props.database()}</Match>
                    <Match when={tool().id === 'dev-server'}>{props.devServer()}</Match>
                    <Match when={tool().id === 'preview'}>{props.preview()}</Match>
                    <Match when={tool().id === 'workflows'}>{props.workflowsTool()}</Match>
                  </Switch>
                  <Show when={app.ui.terminalOpen && isLive(worktree())}>{props.terminal()}</Show>
                </div>
                <ToolsRail />
              </div>
            </>
          )}
        </Match>
      </Switch>
    </main>
  )
}
