import { HttpError } from '@gouda/server/http.ts'
import type { SourceConnector } from '@gouda/plugin-sources/server/provider.ts'
import { linearQuery } from './client.ts'

const VIEWER_QUERY = 'query Viewer { viewer { name organization { name } } }'

type Viewer = { viewer: { name: string; organization: { name: string } } | null }

export type LinearSourceOptions = {
  apiBase?: string
}

export function linearSource(options: LinearSourceOptions = {}): SourceConnector {
  const apiBase = options.apiBase ?? 'https://api.linear.app'
  return {
    id: 'linear',
    label: 'Linear',
    fields: [{ id: 'key', label: 'Personal API key', placeholder: 'lin_api_…', secret: true }],
    hint: 'Linear → Settings → Security & access → Personal API keys. You can connect more than one workspace.',
    async validate({ key }) {
      const { viewer } = await linearQuery<Viewer>(apiBase, key!, VIEWER_QUERY)
      // An application's token has no viewer.
      if (!viewer) throw new HttpError(422, 'not_personal_key', "That key isn't a person's. Use a personal API key.")
      return { secret: key!, label: `Linear · ${viewer.organization.name}`, account: viewer.name }
    },
  }
}
