import { confirm as tauriConfirm } from '@tauri-apps/plugin-dialog'
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'

/** Whether this window runs in the app, rather than in a browser against the dev server. */
export const inTauri = () => '__TAURI_INTERNALS__' in window

export async function confirmAction(message: string, options: { title: string; okLabel?: string; danger?: boolean }): Promise<boolean> {
  if (!inTauri()) return window.confirm(`${options.title}\n\n${message}`)
  return tauriConfirm(message, { title: options.title, kind: options.danger ? 'warning' : 'info', okLabel: options.okLabel })
}

export async function openExternal(url: string): Promise<void> {
  if (inTauri()) await openUrl(url)
  else window.open(url, '_blank', 'noopener')
}

/** Shows `path` selected in Finder. Outside the desktop app there's no file manager to reach. */
export async function revealFile(path: string): Promise<void> {
  if (inTauri()) await revealItemInDir(path)
}
