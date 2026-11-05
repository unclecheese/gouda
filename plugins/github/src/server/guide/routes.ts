import { badRequest } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { ProgressMark } from '../../guide/model.ts'
import { bodyOf } from '../routes.ts'
import type { Guides } from './guides.ts'

/** The Guide tab's routes. Each answers the whole view. */
export function guideRoutes(app: ServiceContext['app'], guides: Guides) {
  const base = '/v1/worktrees/:id/guide'
  app.get(base, async (c) => c.json(await guides.view(c.req.param('id'))))
  app.post(`${base}/generate`, async (c) => {
    const { focus } = await bodyOf(c)
    if (focus != null && typeof focus !== 'string') throw badRequest('bad_focus', 'Say what the guide should focus on as text.')
    return c.json(await guides.generate(c.req.param('id'), { focus: focus ?? undefined }))
  })
  app.post(`${base}/stop`, async (c) => {
    guides.stop(c.req.param('id'))
    return c.json(await guides.view(c.req.param('id')))
  })
  app.post(`${base}/progress`, async (c) => {
    const { page, note, done } = await bodyOf(c)
    if (typeof done !== 'boolean') throw badRequest('bad_mark', 'Say whether it is done.')
    const mark: ProgressMark | null = typeof page === 'string' && note === undefined ? { page, done } : typeof note === 'string' && page === undefined ? { note, done } : null
    if (!mark) throw badRequest('bad_mark', 'Mark one page or one note.')
    return c.json(await guides.mark(c.req.param('id'), mark))
  })
}
