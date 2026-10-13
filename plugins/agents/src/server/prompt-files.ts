// Files sent with a prompt. One on disk goes by its path: an image small enough as an image Claude sees straight
// away, anything else, a folder included, as a link Claude reads itself. A pasted one has no path, so it goes as an
// image or as text, or not at all.
import type { ContentBlock } from '@agentclientprotocol/sdk'
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { badRequest } from '@gouda/server/http.ts'
import type { AgentToolImage, PromptFile } from '../contract/events.ts'
import type { ImageBlock } from './attachments.ts'

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
const IMAGE_MIME_TYPES = new Set(Object.values(IMAGE_TYPES))

export const PROMPT_FILE_LIMITS = { files: 10, imageBytes: 5 * 1024 * 1024, textBytes: 256 * 1024 }

/** What a prompt's files add to it: the blocks Claude gets ahead of its text, and the files as the transcript shows them. */
export type PromptFiles = { blocks: ContentBlock[]; shown: PromptFile[] }

type Input = { path: string } | { name: string; mimeType: string; data: string }

const isInput = (value: unknown): value is Input => {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.path === 'string' ? !!v.path : typeof v.name === 'string' && !!v.name && typeof v.mimeType === 'string' && typeof v.data === 'string'
}

const megabytes = (bytes: number) => `${bytes / (1024 * 1024)} MB`

/** Reads what a request asked to attach. `saveImage` keeps an image for the transcript to draw. */
export async function promptFiles(inputs: unknown, saveImage: (image: ImageBlock) => AgentToolImage | null): Promise<PromptFiles> {
  if (!Array.isArray(inputs) || !inputs.every(isInput)) throw badRequest('invalid_files', 'Each file to attach needs its path, or a name, type and data.')
  if (inputs.length > PROMPT_FILE_LIMITS.files) throw badRequest('too_many_files', `Attach at most ${PROMPT_FILE_LIMITS.files} files to a prompt.`)
  const files = await Promise.all(inputs.map((input) => ('path' in input ? fromDisk(input.path, saveImage) : pasted(input, saveImage))))
  return { blocks: files.map((f) => f.block), shown: files.map((f) => f.shown) }
}

type File = { block: ContentBlock; shown: PromptFile }

async function fromDisk(given: string, saveImage: (image: ImageBlock) => AgentToolImage | null): Promise<File> {
  const name = basename(given)
  if (!isAbsolute(given)) throw badRequest('relative_path', `Can't attach ${name} without its full path.`)
  const path = resolve(given)
  const found = await stat(path).catch(() => null)
  if (!found) throw badRequest('file_missing', `Can't find ${name} to attach.`)
  const mimeType = IMAGE_TYPES[extname(path).toLowerCase()]
  if (found.isFile() && mimeType && found.size <= PROMPT_FILE_LIMITS.imageBytes) {
    const data = (await readFile(path)).toString('base64')
    const image = saveImage({ data, mimeType })
    return { block: { type: 'image', data, mimeType }, shown: { name, size: found.size, mimeType, path, ...(image ? { image } : {}) } }
  }
  const link: ContentBlock = { type: 'resource_link', uri: pathToFileURL(path).href, name }
  return { block: link, shown: found.isDirectory() ? { name, path, folder: true } : { name, size: found.size, path } }
}

function pasted(input: { name: string; mimeType: string; data: string }, saveImage: (image: ImageBlock) => AgentToolImage | null): File {
  const bytes = Buffer.from(input.data, 'base64')
  const { name, mimeType } = input
  if (IMAGE_MIME_TYPES.has(mimeType)) {
    if (bytes.length > PROMPT_FILE_LIMITS.imageBytes) throw badRequest('image_too_big', `${name} is over ${megabytes(PROMPT_FILE_LIMITS.imageBytes)}, too big to send as an image.`)
    const data = bytes.toString('base64')
    const image = saveImage({ data, mimeType })
    return { block: { type: 'image', data, mimeType }, shown: { name, size: bytes.length, mimeType, ...(image ? { image } : {}) } }
  }
  const text = mimeType.startsWith('text/') || mimeType === 'application/json' ? bytes.toString('utf8') : null
  if (text == null || text.includes('\0')) throw badRequest('cannot_paste', `${name} can't be pasted. Attach it from disk instead.`)
  if (bytes.length > PROMPT_FILE_LIMITS.textBytes) throw badRequest('text_too_big', `${name} is over ${PROMPT_FILE_LIMITS.textBytes / 1024} KB, too much to paste. Attach it from disk instead.`)
  return { block: { type: 'resource', resource: { uri: `attachment:${name}`, mimeType, text } }, shown: { name, size: bytes.length, mimeType } }
}
