import { createSignal, onCleanup } from 'solid-js'
import type { DockerChanged, DockerContainerSummary, DockerInfo } from '../contract.ts'
import { errorText, type DockerApi } from './api.ts'

/** Daemon availability and the container list, reloaded whenever the service says containers changed. */
export function createDockerList(api: DockerApi) {
  const [info, setInfo] = createSignal<DockerInfo | null>(null)
  const [containers, setContainers] = createSignal<DockerContainerSummary[]>([])
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  let generation = 0

  const refresh = async () => {
    const mine = ++generation
    setLoading(true)
    try {
      const next = await api.get<DockerInfo>('/v1/docker/info')
      if (mine !== generation) return
      setInfo(next)
      if (next.available) {
        const list = await api.get<DockerContainerSummary[]>('/v1/docker/containers')
        if (mine !== generation) return
        setContainers(list)
      }
      setError('')
    } catch (e) {
      if (mine === generation) setError(errorText(e))
    } finally {
      if (mine === generation) setLoading(false)
    }
  }
  void refresh()
  onCleanup(api.on('docker:changed', (payload: DockerChanged) => {
    if (payload.scopes.includes('containers')) void refresh()
  }))

  return { info, containers, loading, error, refresh }
}

export type DockerList = ReturnType<typeof createDockerList>
