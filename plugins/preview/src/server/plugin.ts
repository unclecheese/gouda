import { isLive } from '@gouda/protocol/domain.ts'
import { conflict } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { PreviewHome, PreviewSettings, PreviewSettingsChanged } from '../contract.ts'
import { previewHome } from './home.ts'
import { patchPreviewSettings, PreviewStore } from './store.ts'

export type PreviewPluginOptions = {
  /** How long a project's URL command may run, for tests. */
  commandTimeoutMs?: number
}

/** Each project's Preview settings, and the address a worktree's preview opens at. */
export function previewPlugin(options: PreviewPluginOptions = {}): ServerPlugin {
  return {
    id: 'preview',
    init(ctx) {
      const store = new PreviewStore(ctx.dataDir)
      ctx.onClose(() => store.close())
      ctx.onRemoveProject((project) => store.forgetProject(project.id))

      const { app } = ctx
      app.get('/v1/projects/:id/preview/settings', (c) => c.json(store.settings(ctx.projects.get(c.req.param('id')).id) satisfies PreviewSettings))
      app.patch('/v1/projects/:id/preview/settings', async (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        const next = patchPreviewSettings(store.settings(id), await c.req.json())
        store.writeSettings(id, next)
        ctx.events.publish('preview:settings-changed', { projectId: id } satisfies PreviewSettingsChanged)
        return c.json(next satisfies PreviewSettings)
      })
      app.get('/v1/worktrees/:id/preview/home', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
        const home = await previewHome(store.settings(worktree.projectId), worktree, { env: ctx.env, processes: ctx.processes, timeoutMs: options.commandTimeoutMs })
        return c.json(home satisfies PreviewHome)
      })
    },
  }
}
