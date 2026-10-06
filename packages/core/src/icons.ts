export type ImageSize = { width: number; height: number }
export type IconCandidate = { path: string; size: ImageSize }

const MIMES: Record<string, string> = {
  png: 'image/png',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  gif: 'image/gif',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
}

const extension = (path: string) => path.slice(path.lastIndexOf('.') + 1).toLowerCase()

/** The MIME type for an icon file a webview can show, or null. */
export function iconMime(path: string): string | null {
  return MIMES[extension(path)] ?? null
}

const APP_ICON = /^(favicon|apple-touch-icon|apple-icon|android-chrome|app-?icon|icon)([-_.@\d].*)?$/
const LOGO = /(^|[-_])(logo|mark)([-_.].*)?$/
const EXCLUDED = /mstile|safari-pinned|og-image|social|banner|splash/
const VARIANT = /(^|[-_])(dev|development|staging|test|white|reversed|inverse|inverted|dark|light|horizontal|wordmark|text|mono)([-_.]|$)/
const MIN_PIXELS = 64

const stem = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  return name.slice(0, name.lastIndexOf('.') >= 0 ? name.lastIndexOf('.') : undefined)
}

/** Files worth reading the header of: icon- or logo-ish names in a type a webview can show. */
export function looksLikeIcon(path: string): boolean {
  if (!iconMime(path)) return false
  const name = stem(path)
  if (EXCLUDED.test(name)) return false
  return APP_ICON.test(name) || LOGO.test(name) || path.toLowerCase().includes('.appiconset/')
}

/**
 * The best project icon: app icons and favicons before logos, plain before dev/white/wordmark
 * variants, then the largest, then the shallowest path. Only roughly square images of at least
 * 64px count; anything else would look wrong in a square tile.
 */
export function pickIcon(candidates: IconCandidate[]): string | null {
  const usable = candidates.filter(({ path, size }) => {
    if (!looksLikeIcon(path)) return false
    const ratio = size.width / size.height
    const scalable = extension(path) === 'svg'
    return size.width > 0 && size.height > 0 && ratio >= 0.8 && ratio <= 1.25 && (scalable || Math.min(size.width, size.height) >= MIN_PIXELS)
  })
  const rank = ({ path, size }: IconCandidate) => {
    const name = stem(path)
    const appIcon = APP_ICON.test(name) || path.toLowerCase().includes('.appiconset/')
    const pixels = extension(path) === 'svg' ? 512 : Math.min(size.width, size.height)
    return [appIcon ? 0 : 1, VARIANT.test(name) ? 1 : 0, -pixels, path.split('/').length] as const
  }
  usable.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)]
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!
    return a.path.localeCompare(b.path)
  })
  return usable[0]?.path ?? null
}

/** Reads width and height from an image's header bytes. Null when the bytes aren't a readable image. */
export function imageSize(path: string, bytes: Uint8Array): ImageSize | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  switch (extension(path)) {
    case 'png':
      if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null
      return { width: view.getUint32(16), height: view.getUint32(20) }
    case 'gif':
      if (bytes.length < 10 || bytes[0] !== 0x47 || bytes[1] !== 0x49) return null
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
    case 'ico': {
      if (bytes.length < 6 || view.getUint16(2, true) !== 1) return null
      let largest = 0
      for (let i = 0; i < view.getUint16(4, true) && 6 + i * 16 + 1 < bytes.length; i++) {
        largest = Math.max(largest, bytes[6 + i * 16] || 256)
      }
      return largest ? { width: largest, height: largest } : null
    }
    case 'svg':
      return svgSize(new TextDecoder().decode(bytes.subarray(0, 4096)))
    case 'jpg':
    case 'jpeg':
      return jpegSize(bytes, view)
    default:
      return null
  }
}

function svgSize(source: string): ImageSize | null {
  const tag = /<svg\b[^>]*>/i.exec(source)?.[0]
  if (!tag) return null
  const attr = (name: string) => Number.parseFloat(new RegExp(`\\s${name}="([\\d.]+)`).exec(tag)?.[1] ?? '')
  const [width, height] = [attr('width'), attr('height')]
  if (width > 0 && height > 0) return { width, height }
  const box = /viewBox="[\d.\s-]*?([\d.]+)[\s,]+([\d.]+)\s*"/.exec(tag)
  if (box) return { width: Number(box[1]), height: Number(box[2]) }
  return { width: 1, height: 1 }
}

function jpegSize(bytes: Uint8Array, view: DataView): ImageSize | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null
    const marker = bytes[offset + 1]!
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) }
    }
    offset += 2 + view.getUint16(offset + 2)
  }
  return null
}
