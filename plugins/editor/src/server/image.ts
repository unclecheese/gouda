import { readFile, stat } from 'node:fs/promises'
import { HttpError, notFound } from '@gouda/server/http.ts'
import { imageType, MAX_IMAGE_BYTES } from '../contract/image.ts'

export const imageTooLarge = () => new HttpError(422, 'image_too_large', 'This image is too large to preview.')

/** Throws `unsupported_image` unless `path` names a previewable image, and returns the type to serve it as. */
export function previewType(path: string): string {
  const type = imageType(path)
  if (!type) throw new HttpError(422, 'unsupported_image', "This file isn't an image the Editor can preview.")
  return type
}

/** Reads an image's bytes, refusing anything over the cap, even one that grows between the size check and the read. */
export async function readImage(abs: string): Promise<Uint8Array<ArrayBuffer>> {
  const stats = await stat(abs).catch(() => null)
  if (!stats?.isFile()) throw notFound('Image')
  if (stats.size > MAX_IMAGE_BYTES) throw imageTooLarge()
  const bytes = await readFile(abs).catch(() => {
    throw notFound('Image')
  })
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw imageTooLarge()
  return bytes
}
