import { createMemo, createSignal, Show } from 'solid-js'
import { same } from '@gouda/core/values.ts'
import { ContextMenu, PanelResize, ToastStack, type ContextMenuItem } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { addProject as pickProject, removeProject, reorderProjects } from '../state/projects.ts'
import { SettingsDialog } from '../views/SettingsDialog.tsx'
import { NewWorktreeDialog } from '../views/NewWorktreeDialog.tsx'
import { ReviewWorktreeDialog } from '../views/ReviewWorktreeDialog.tsx'
import { ProjectSettingsDialog } from '../views/ProjectSettingsDialog.tsx'
import { ResumeSessionDialog } from '../views/ResumeSessionDialog.tsx'
import { DelegateDialog } from '../views/DelegateDialog.tsx'
import { ArchiveView } from '../views/ArchiveView.tsx'
import { ArchiveDialog } from '../views/ArchiveDialog.tsx'
import { showCreatedPull } from '../state/pulls.ts'
import { UnreadSync } from '../state/unread.ts'
import { worktreeMenu } from '../state/worktrees.ts'
import { Agent, createAgentTranscripts } from './Agent.tsx'
import { TitleBarBadges } from './Badges.tsx'
import { Changes } from './Changes.tsx'
import { Context } from './Context.tsx'
import { Api } from './Api.tsx'
import { Database } from './Database.tsx'
import { DevServer } from './DevServer.tsx'
import { Logs } from './Logs.tsx'
import { Docker } from './Docker.tsx'
import { Editor } from './Editor.tsx'
import { GitHub } from './GitHub.tsx'
import { Issues, WorktreeIssue } from './Issues.tsx'
import { Preview } from './Preview.tsx'
import { PullRequest } from './PullRequest.tsx'
import { TerminalPanel } from './Terminal.tsx'
import { Workflows, WorkflowsCommands, WorkflowsTool } from './Workflows.tsx'
import { CreatePullDialog } from '@gouda/plugin-github/client/CreatePullDialog.tsx'
import { GitHubSettings } from '@gouda/plugin-github/client/GitHubSettings.tsx'
import { ServicesSettings } from '@gouda/plugin-sources/client/ServicesSettings.tsx'
import { SourcesSettings } from '@gouda/plugin-sources/client/SourcesSettings.tsx'
import { DockerStatus } from '@gouda/plugin-docker/client/DockerStatus.tsx'
import { DatabaseSettings } from '@gouda/plugin-database/client/DatabaseSettings.tsx'
import { DevServerSettings } from '@gouda/plugin-terminal/client/DevServerSettings.tsx'
import { PreviewSettings } from '@gouda/plugin-preview/client/PreviewSettings.tsx'
import { BadgeSettings } from '@gouda/plugin-badges/client/BadgeSettings.tsx'
import { StackMeasureSettings } from '@gouda/plugin-github/client/stacks/StackMeasureSettings.tsx'
import { openExternal, revealFile } from '../state/dialogs.ts'
import { Footer } from './Footer.tsx'
import { Home } from './Home.tsx'
import { createHome } from '../state/home.ts'
import { MainPanel } from './MainPanel.tsx'
import { Palette } from './Palette.tsx'
import { CollapsedProject, ProjectsRail } from './ProjectsRail.tsx'
import { SectionsRail } from './SectionsRail.tsx'
import { Sidebar, sidebarMode } from './Sidebar.tsx'
import { TitleBar } from './TitleBar.tsx'
import { UsageMeter } from './UsageMeter.tsx'
import './shell.css'

export function Shell() {
  const app = useApp()
  const home = createHome(app)
  const [menu, setMenu] = createSignal<{ x: number; y: number; items: ContextMenuItem[] } | null>(null)
  const transcripts = createAgentTranscripts()
  const addProject = () => void pickProject(app)
  const pullTarget = createMemo(() => {
    const worktree = app.data.worktrees.find((w) => w.id === app.ui.createPullWorktreeId)
    const project = worktree && app.data.projects.find((p) => p.id === worktree.projectId)
    return worktree && project?.githubRepo ? { worktreeId: worktree.id, repo: project.githubRepo, defaultBase: project.defaultBranch } : null
  }, null, { equals: same })
  return (
    <div class="app">
      <TitleBar attentionCount={app.attentionCount()} />
      <div class="app-body">
        <Show when={!app.ui.railCollapsed}>
          <ProjectsRail
            onAdd={addProject}
            onReorder={(ids) => void reorderProjects(app, ids)}
            onContextMenu={(project, e) => setMenu({ x: e.clientX, y: e.clientY, items: [
              { label: 'Project settings…', icon: 'settings', onSelect: () => app.setUi('projectSettingsId', project.id) },
              'separator',
              { label: 'Remove project', icon: 'trash', danger: true, onSelect: () => void removeProject(app, project) },
            ] })}
          />
        </Show>
        <SectionsRail top={app.ui.railCollapsed ? <CollapsedProject onAdd={addProject} /> : undefined} />
        <Show when={!app.ui.home} fallback={<Home model={home} />}>
          <Sidebar onNewWorktree={(project) => app.setUi('newWorktreeProjectId', project.id)} onProjectSettings={(project) => app.setUi('projectSettingsId', project.id)} onAddProject={addProject} onWorktreeContextMenu={(worktree, e, stackHome) => { const items = worktreeMenu(app, worktree, stackHome); if (items.length) setMenu({ x: e.clientX, y: e.clientY, items }) }} />
          <PanelResize id="sidebar" label="Resize the sidebar" min={220} />
          <MainPanel
            agent={() => <Agent transcripts={transcripts} />}
            changes={() => <Changes />}
            context={() => <Context />}
            editor={() => <Editor />}
            github={() => <GitHub />}
            issues={() => <Issues />}
            issue={() => <WorktreeIssue />}
            pullRequest={() => <PullRequest />}
            terminal={() => <TerminalPanel />}
            archive={() => <ArchiveView />}
            docker={() => <Docker />}
            database={() => <Database />}
            api={() => <Api />}
            devServer={() => <DevServer />}
            logs={() => <Logs />}
            badges={() => <TitleBarBadges />}
            preview={() => <Preview />}
            workflows={() => <Workflows />}
            workflowsTool={() => <WorkflowsTool transcripts={transcripts} />}
            usage={() => <UsageMeter limits={app.limits()} window={app.ui.usageWindow} onWindow={(usageWindow) => app.setUi({ usageWindow })} />}
          />
        </Show>
      </div>
      <Footer home={home} />
      <Show when={menu()}>{(m) => <ContextMenu x={m().x} y={m().y} items={m().items} onClose={() => setMenu(null)} />}</Show>
      <ToastStack toasts={app.toasts()} onDismiss={app.dismiss} />
      <ArchiveDialog />
      <Palette />
      <UnreadSync />
      <WorkflowsCommands />
      <Show when={app.data.projects.find((p) => p.id === app.ui.newWorktreeProjectId)}>
        {(project) => (
          <Show
            when={sidebarMode(app, project()) === 'reviews' && !app.ui.newWorktreeFrom}
            fallback={
              <NewWorktreeDialog
                project={project()}
                from={app.data.worktrees.find((w) => w.id === app.ui.newWorktreeFrom && w.projectId === project().id)}
                onClose={() => app.setUi({ newWorktreeProjectId: null, newWorktreeFrom: null })}
              />
            }
          >
            <ReviewWorktreeDialog project={project()} onClose={() => app.setUi('newWorktreeProjectId', null)} />
          </Show>
        )}
      </Show>
      <Show when={app.data.projects.find((p) => p.id === app.ui.projectSettingsId)}>
        {(project) => (
          <ProjectSettingsDialog
            project={project()}
            page={app.ui.projectSettingsPage}
            onClose={() => app.setUi({ projectSettingsId: null, projectSettingsPage: null })}
            devServer={(register) => <DevServerSettings api={app.api} projectId={project().id} register={register} />}
            preview={(register) => <PreviewSettings api={app.api} projectId={project().id} register={register} />}
            database={(register) => <DatabaseSettings api={app.api} projectId={project().id} register={register} focus={app.ui.projectSettingsPage === 'database'} />}
            sources={(register) => <SourcesSettings api={app.api} projectId={project().id} register={register} />}
            badges={() => <BadgeSettings api={app.api} projectId={project().id} onReveal={revealFile} />}
            stacks={(register) => <StackMeasureSettings api={app.api} projectId={project().id} register={register} />}
          />
        )}
      </Show>
      <Show when={app.data.worktrees.find((w) => w.id === app.ui.resumeWorktreeId)}>
        {(worktree) => <ResumeSessionDialog worktree={worktree()} onClose={() => app.setUi('resumeWorktreeId', null)} />}
      </Show>
      <Show when={app.data.worktrees.find((w) => w.id === app.ui.delegateWorktreeId)} keyed>
        {(worktree) => <DelegateDialog worktree={worktree} onClose={() => app.setUi('delegateWorktreeId', null)} />}
      </Show>
      <Show when={pullTarget()} keyed>
        {(target) => (
          <CreatePullDialog
            api={app.api}
            {...target}
            onClose={() => app.setUi('createPullWorktreeId', null)}
            onCreated={(pr) => showCreatedPull(app, target.worktreeId, pr)}
          />
        )}
      </Show>
      <Show when={app.ui.settingsOpen}>
        <SettingsDialog
          github={() => <GitHubSettings api={app.api} onOpen={(url) => void openExternal(url).catch(app.fail)} onError={app.fail} />}
          services={() => <ServicesSettings api={app.api} onError={app.fail} />}
          docker={() => <DockerStatus api={app.api} />}
        />
      </Show>
    </div>
  )
}
