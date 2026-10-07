// Raster formats only: SVG can carry script, so it opens as text. The route and the tabs share this
// list so a tab never asks for bytes the route won't serve.
const TYPES: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
}

export const MAX_IMAGE_BYTES = 32 * 1024 * 1024

/** The content type `GET …/editor/image` serves `path` with, or null when it isn't a previewable image. */
export function imageType(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? (TYPES[name.slice(dot + 1).toLowerCase()] ?? null) : null
}
