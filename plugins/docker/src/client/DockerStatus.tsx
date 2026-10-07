import { createResource } from 'solid-js'
import type { DockerInfo } from '../contract.ts'
import type { DockerApi } from './api.ts'

const infoText = (info: DockerInfo): string =>
  info.available ? `Running, version ${info.version} (${info.context ?? 'default'})` : `Docker isn't available: ${info.detail}`

/** The Docker engine's state, for the Settings sheet. */
export function DockerStatus(props: { api: Pick<DockerApi, 'get'> }) {
  const [info] = createResource(() => props.api.get<DockerInfo>('/v1/docker/info'))
  return (
    <span class="g-field-hint">
      Docker engine: {info.state === 'ready' ? infoText(info()) : info.state === 'errored' ? "Couldn't get Docker's status." : 'Checking Docker…'}
    </span>
  )
}
