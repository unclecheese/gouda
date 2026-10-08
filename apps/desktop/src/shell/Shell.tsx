import { createSignal, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { ContextMenu, ToastStack, type ContextMenuItem } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { addProject as pickProject, removeProject, reorderProjects } from '../state/projects.ts'
import { SettingsDialog } from '../views/SettingsDialog.tsx'
import { NewWorktreeDialog } from '../views/NewWorktreeDialog.tsx'
import { ProjectSettingsDialog } from '../views/ProjectSettingsDialog.tsx'
import { ResumeSessionDialog } from '../views/ResumeSessionDialog.tsx'
import { ArchiveView } from '../views/ArchiveView.tsx'
import { ArchiveDialog } from '../views/ArchiveDialog.tsx'
import { worktreeMenu } from '../state/worktrees.ts'
import { Agent, createAgentTranscripts } from './Agent.tsx'
import { Changes } from './Changes.tsx'
import { Context } from './Context.tsx'
import { Database } from './Database.tsx'
import { Docker, DockerTool } from './Docker.tsx'
import { Editor, EditorCommands } from './Editor.tsx'
import { Notes } from './Notes.tsx'
import { PullRequest } from './PullRequest.tsx'
import { Terminal } from './Terminal.tsx'
import { Workflows, WorkflowsTool } from './Workflows.tsx'
import { GitHubSettings } from '@gouda/plugin-github/client/GitHubSettings.tsx'
import { DockerStatus } from '@gouda/plugin-docker/client/DockerStatus.tsx'
import { DatabaseSettings } from '@gouda/plugin-database/client/DatabaseSettings.tsx'
import { openExternal } from '../state/dialogs.ts'
import { Footer } from './Footer.tsx'
import { MainPanel } from './MainPanel.tsx'
import { Palette } from './Palette.tsx'
import { CollapsedProject, ProjectsRail } from './ProjectsRail.tsx'
import { SectionsRail } from './SectionsRail.tsx'
import { Sidebar } from './Sidebar.tsx'
import { TitleBar } from './TitleBar.tsx'
import { ToolsRail } from './ToolsRail.tsx'
import { UsageMeter } from './UsageMeter.tsx'
import './shell.css'

export function Shell() {
  const app = useApp()
  const [menu, setMenu] = createSignal<{ x: number; y: number; items: ContextMenuItem[] } | null>(null)
  const [creating, setCreating] = createSignal(false)
  const [resuming, setResuming] = createSignal<Worktree | null>(null)
  const transcripts = createAgentTranscripts()
  const addProject = () => void pickProject(app)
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
        <Sidebar onNewWorktree={() => setCreating(true)} onProjectSettings={(project) => app.setUi('projectSettingsId', project.id)} onAddProject={addProject} onWorktreeContextMenu={(worktree, e) => setMenu({ x: e.clientX, y: e.clientY, items: worktreeMenu(app, worktree) })} />
        <MainPanel
          agent={() => <Agent transcripts={transcripts} />}
          changes={() => <Changes />}
          context={() => <Context />}
          editor={() => <Editor />}
          notes={() => <Notes />}
          pullRequest={() => <PullRequest />}
          terminal={() => <Terminal />}
          archive={() => <ArchiveView />}
          docker={() => <Docker />}
          dockerTool={() => <DockerTool />}
          database={() => <Database />}
          workflows={() => <Workflows />}
          workflowsTool={() => <WorkflowsTool transcripts={transcripts} />}
          usage={() => <UsageMeter limits={app.limits()} />}
          onResumeSession={setResuming}
        />
        <ToolsRail />
      </div>
      <Footer />
      <Show when={menu()}>{(m) => <ContextMenu x={m().x} y={m().y} items={m().items} onClose={() => setMenu(null)} />}</Show>
      <ToastStack toasts={app.toasts()} onDismiss={app.dismiss} />
      <ArchiveDialog />
      <Palette />
      <EditorCommands />
      <Show when={creating() && app.project()}>
        {(project) => <NewWorktreeDialog project={project()} onClose={() => setCreating(false)} />}
      </Show>
      <Show when={app.data.projects.find((p) => p.id === app.ui.projectSettingsId)}>
        {(project) => (
          <ProjectSettingsDialog
            project={project()}
            onClose={() => app.setUi('projectSettingsId', null)}
            database={(register) => <DatabaseSettings api={app.api} projectId={project().id} register={register} />}
          />
        )}
      </Show>
      <Show when={resuming()}>{(worktree) => <ResumeSessionDialog worktree={worktree()} onClose={() => setResuming(null)} />}</Show>
      <Show when={app.ui.settingsOpen}>
        <SettingsDialog
          github={() => <GitHubSettings api={app.api} onOpen={(url) => void openExternal(url).catch(app.fail)} onError={app.fail} />}
          docker={() => <DockerStatus api={app.api} />}
        />
      </Show>
    </div>
  )
}
