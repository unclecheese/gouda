import type { PromptFileInput } from '../contract/events.ts'

/** A file waiting to go with a prompt: one on disk by its path, or one pasted or dropped from a browser, its bytes in base64. */
export type DraftFile = { key: string; name: string; path?: string; mimeType?: string; data?: string; size?: number }

/** Where the composer gets files from beyond pasting: a picker, and files dragged onto the window. */
export type FileSource = {
  /** The paths picked, or null when the picker was dismissed. */
  pick(): Promise<string[] | null>
  /** Hears files dragged over the window, at a point in its CSS pixels. Returns how to stop hearing. */
  onDrag(handler: (drag: FileDrag) => void): () => void
}

export type FileDrag = { type: 'over'; x: number; y: number } | { type: 'drop'; x: number; y: number; paths: string[] } | { type: 'leave' }

const IMAGE = /\.(png|jpe?g|gif|webp)$/i

export const fromPath = (path: string): DraftFile => ({ key: path, name: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path, path })

let pasted = 0

export async function fromBlob(file: File): Promise<DraftFile> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  const data = url.slice(url.indexOf(',') + 1)
  return { key: `pasted-${++pasted}`, name: file.name || 'pasted', mimeType: file.type || 'application/octet-stream', data, size: file.size }
}

export const toInput = (file: DraftFile): PromptFileInput => (file.path ? { path: file.path } : { name: file.name, mimeType: file.mimeType!, data: file.data! })

export const isImage = (file: { name: string; mimeType?: string }) => (file.mimeType ? file.mimeType.startsWith('image/') : IMAGE.test(file.name))

/** Adds files to those already waiting, leaving out any already there. */
export const withFiles = (current: DraftFile[], added: DraftFile[]): DraftFile[] => [...current, ...added.filter((f) => !current.some((c) => c.key === f.key))]
