import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { confirmAction } from './dialogs.ts'
import type { Project } from '@gouda/protocol/domain.ts'
import type { ParentRemote } from '@gouda/plugin-github/contract.ts'
import type { App } from './app.tsx'

export async function addProject(app: App): Promise<void> {
  const path = await openDialog({ directory: true, multiple: false, title: 'Add project' })
  if (typeof path !== 'string') return
  try {
    const project = await app.api.post<Project>('/v1/projects', { path })
    app.setUi({ projectId: project.id, section: null })
    await offerParentRemote(app, project)
  } catch (error) {
    app.fail(error)
  }
}

/**
 * Asks once, as a project is added, whether its pull requests should go to the remote holding the repo origin was
 * forked from. Gouda never switches by itself; the answer can be changed later in Project settings.
 */
export async function offerParentRemote(app: App, project: Project): Promise<void> {
  const { remote } = await app.api.get<ParentRemote>(`/v1/projects/${project.id}/parent-remote`).catch((): ParentRemote => ({ remote: null }))
  if (!remote) return
  const ok = await confirmAction(`${remote} looks like origin's parent. Use it for pull requests?`, { title: 'Pull requests', okLabel: `Use ${remote}` })
  if (ok) await app.api.patch(`/v1/projects/${project.id}`, { baseRemote: remote })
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
