import { DockerSection } from '@gouda/plugin-docker/client/DockerSection.tsx'
import { useApp } from '../state/app.tsx'

export function Docker() {
  const app = useApp()
  const prefs = {
    get confirmDestructive() {
      return app.settings()?.dockerConfirmDestructive !== false
    },
    get showStopped() {
      return app.settings()?.dockerShowStopped !== false
    },
  }
  return <DockerSection api={app.api} prefs={prefs} onNotify={(message) => app.notify('info', message)} />
}
