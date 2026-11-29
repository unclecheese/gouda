import type { Context } from 'hono'
import type { WorkflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { ApiBuiltins, ApiRequest, ApiRequests, ApiRequestsChanged, ApiVariable, ApiVariablesChanged, SendResult } from '../contract.ts'
import { builtins, send, SendError } from './send.ts'
import { ApiStore, saveRequestInput, saveVariableInput, specInput } from './store.ts'
import { requestStep, type ApiStepServices } from './workflow-step.ts'

const bodyOf = async (c: Context): Promise<unknown> => c.req.json().catch(() => null)

export type ApiPluginOptions = {
  /** Where `api:request` is offered as a workflow step. */
  workflows?: Pick<WorkflowsPlugin, 'register'>
  /** The URL of a worktree's dev server while it runs, which requests read as `{{devServer}}`. */
  devServerUrl?(worktreeId: string): string | null
}

export function apiPlugin(options: ApiPluginOptions = {}): ServerPlugin {
  let stepServices: ApiStepServices | null = null
  options.workflows?.register('api:request', requestStep(() => stepServices))
  return {
    id: 'api',
    init(ctx) {
      const store = new ApiStore(ctx.dataDir, ctx.dataKey)
      const services = { store, env: ctx.env, processes: ctx.processes, devServerUrl: options.devServerUrl }
      stepServices = { ...services, worktrees: ctx.worktrees, projects: ctx.projects }
      /** Each worktree's send under way. A new one, Cancel, or the worktree going stops it. */
      const sending = new Map<string, AbortController>()
      const stop = (worktreeId: string) => {
        sending.get(worktreeId)?.abort()
        sending.delete(worktreeId)
      }
      ctx.onClose(() => {
        for (const controller of sending.values()) controller.abort()
        sending.clear()
        store.close()
      })
      ctx.onArchive((worktree) => stop(worktree.id))
      ctx.onDelete((worktree) => {
        stop(worktree.id)
        store.forgetWorktree(worktree.id)
      })
      ctx.onRemoveProject((project) => store.forgetProject(project.id))

      const requestsChanged = (projectId: string) => ctx.events.publish('api:requests-changed', { projectId } satisfies ApiRequestsChanged)
      const variablesChanged = (projectId: string) => ctx.events.publish('api:variables-changed', { projectId } satisfies ApiVariablesChanged)
      const worktreeOf = (c: Context) => ctx.worktrees.get(c.req.param('id')!)

      const { app } = ctx
      app.get('/v1/worktrees/:id/api/requests', async (c) => {
        const worktree = worktreeOf(c)
        const [own, project] = await Promise.all([store.requests(worktree.projectId, worktree.id), store.requests(worktree.projectId, null)])
        return c.json({ worktree: own, project } satisfies ApiRequests)
      })
      app.post('/v1/worktrees/:id/api/requests', async (c) => {
        const worktree = worktreeOf(c)
        const saved = await store.create(worktree.projectId, worktree.id, saveRequestInput(await bodyOf(c)))
        requestsChanged(worktree.projectId)
        return c.json(saved satisfies ApiRequest)
      })
      app.put('/v1/worktrees/:id/api/requests/:requestId', async (c) => {
        const worktree = worktreeOf(c)
        const saved = await store.update(worktree.projectId, worktree.id, c.req.param('requestId'), saveRequestInput(await bodyOf(c)))
        requestsChanged(worktree.projectId)
        return c.json(saved satisfies ApiRequest)
      })
      app.delete('/v1/worktrees/:id/api/requests/:requestId', (c) => {
        const worktree = worktreeOf(c)
        store.delete(worktree.projectId, worktree.id, c.req.param('requestId'))
        requestsChanged(worktree.projectId)
        return c.body(null, 204)
      })
      app.get('/v1/worktrees/:id/api/builtins', (c) => {
        const worktree = worktreeOf(c)
        return c.json(builtins(worktree, ctx.projects.get(worktree.projectId), options.devServerUrl?.(worktree.id)) satisfies ApiBuiltins)
      })
      app.post('/v1/worktrees/:id/api/send', async (c) => {
        const worktree = worktreeOf(c)
        const spec = specInput(await bodyOf(c))
        stop(worktree.id)
        const controller = new AbortController()
        sending.set(worktree.id, controller)
        const signal = AbortSignal.any([controller.signal, c.req.raw.signal])
        try {
          return c.json(await send(services, worktree, ctx.projects.get(worktree.projectId), spec, signal) satisfies SendResult)
        } catch (error) {
          if (signal.aborted) throw new HttpError(409, 'send_cancelled', 'The send was stopped.')
          if (error instanceof SendError) throw new HttpError(422, 'send_refused', error.message)
          throw error
        } finally {
          if (sending.get(worktree.id) === controller) sending.delete(worktree.id)
        }
      })
      app.post('/v1/worktrees/:id/api/cancel', (c) => {
        stop(worktreeOf(c).id)
        return c.json({ ok: true })
      })
      app.get('/v1/projects/:id/api/variables', async (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        return c.json((await store.variables(id)) satisfies ApiVariable[])
      })
      app.post('/v1/projects/:id/api/variables', async (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        const saved = await store.saveVariable(id, null, saveVariableInput(await bodyOf(c)))
        variablesChanged(id)
        return c.json(saved satisfies ApiVariable)
      })
      app.put('/v1/projects/:id/api/variables/:variableId', async (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        const saved = await store.saveVariable(id, c.req.param('variableId'), saveVariableInput(await bodyOf(c)))
        variablesChanged(id)
        return c.json(saved satisfies ApiVariable)
      })
      app.delete('/v1/projects/:id/api/variables/:variableId', (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        store.deleteVariable(id, c.req.param('variableId'))
        variablesChanged(id)
        return c.body(null, 204)
      })
    },
  }
}
