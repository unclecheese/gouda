import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { confirmAction } from './dialogs.ts'
import type { Project } from '@gouda/protocol/domain.ts'
import type { App } from './app.tsx'

export async function addProject(app: App): Promise<void> {
  const path = await openDialog({ directory: true, multiple: false, title: 'Add project' })
  if (typeof path !== 'string') return
  try {
    const project = await app.api.post<Project>('/v1/projects', { path })
    app.setUi({ projectId: project.id, section: null })
  } catch (error) {
    app.fail(error)
  }
}

export async function removeProject(app: App, project: Project): Promise<void> {
  const ok = await confirmAction(`Remove ${project.name} from Gouda? Nothing on disk is deleted.`, { title: 'Remove project', okLabel: 'Remove', danger: true })
  if (!ok) return
  try {
    await app.api.del(`/v1/projects/${project.id}`)
  } catch (error) {
    app.fail(error)
  }
}

export async function reorderProjects(app: App, ids: string[]): Promise<void> {
  app.setData('projects', (projects) => ids.map((id) => projects.find((p) => p.id === id)!).filter(Boolean))
  await app.api.post('/v1/projects/order', { ids }).catch(app.fail)
}
