import { Show } from 'solid-js'
import { ComingSoon, EmptyState } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { SettingsDialog } from '../views/SettingsDialog.tsx'
import { Footer } from './Footer.tsx'
import { MainPanel } from './MainPanel.tsx'
import { CollapsedProject, ProjectsRail } from './ProjectsRail.tsx'
import { SectionsRail } from './SectionsRail.tsx'
import { Sidebar } from './Sidebar.tsx'
import { TitleBar } from './TitleBar.tsx'
import { ToolsRail } from './ToolsRail.tsx'
import { UsageMeter } from './UsageMeter.tsx'
import './shell.css'

export function Shell() {
  const app = useApp()
  const addProject = () => {}
  return (
    <div class="app">
      <TitleBar attentionCount={app.attentionCount()} />
      <div class="app-body">
        <Show when={!app.ui.railCollapsed}>
          <ProjectsRail onAdd={addProject} onReorder={() => {}} onContextMenu={() => {}} />
        </Show>
        <SectionsRail top={app.ui.railCollapsed ? <CollapsedProject onAdd={addProject} /> : undefined} />
        <Sidebar onNewWorktree={() => {}} onAddProject={addProject} onWorktreeContextMenu={() => {}} />
        <MainPanel
          agent={() => <EmptyState icon="agent" title="No sessions" body="Start a Claude session in this worktree with new." />}
          changes={() => <ComingSoon icon="changes" title="Changes" />}
          terminal={() => <ComingSoon icon="terminal" title="Terminal" />}
          archive={() => <ComingSoon icon="archive" title="Archive" />}
          usage={() => <UsageMeter percent={null} title="Usage (coming soon)" />}
          onNewSession={() => {}}
        />
        <ToolsRail />
      </div>
      <Footer />
      <Show when={app.ui.settingsOpen}>
        <SettingsDialog github={() => <span class="g-field-hint">Coming soon.</span>} />
      </Show>
    </div>
  )
}
