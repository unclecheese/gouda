import { createSavedViews } from '@gouda/ui/saved-views.tsx'
import type { PullView } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'

/** The PR list's saved views, as the service keeps them for every project, and the one picked in each project. */
export const createPullViews = (api: GitHubApi, projectId: () => string) =>
  createSavedViews<PullView>({ api, path: '/v1/github/views', channel: 'github:views', storageKey: 'gouda.github.views', place: projectId })
