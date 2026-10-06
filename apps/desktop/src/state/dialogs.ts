import { confirm as tauriConfirm } from '@tauri-apps/plugin-dialog'

const inTauri = () => '__TAURI_INTERNALS__' in window

export async function confirmAction(message: string, options: { title: string; okLabel?: string; danger?: boolean }): Promise<boolean> {
  if (!inTauri()) return window.confirm(`${options.title}\n\n${message}`)
  return tauriConfirm(message, { title: options.title, kind: options.danger ? 'warning' : 'info', okLabel: options.okLabel })
}
