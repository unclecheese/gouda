import { expect, test } from 'vitest'
import { iconMime, imageSize, pickIcon, type IconCandidate } from './icons.ts'

const png = (w: number, h: number) => {
  const buf = new Uint8Array(33)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(buf.buffer).setUint32(16, w)
  new DataView(buf.buffer).setUint32(20, h)
  return buf
}
const gif = (w: number, h: number) => {
  const buf = new Uint8Array(10)
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  new DataView(buf.buffer).setUint16(6, w, true)
  new DataView(buf.buffer).setUint16(8, h, true)
  return buf
}
const ico = (...sizes: number[]) => {
  const buf = new Uint8Array(6 + sizes.length * 16)
  new DataView(buf.buffer).setUint16(2, 1, true)
  new DataView(buf.buffer).setUint16(4, sizes.length, true)
  sizes.forEach((s, i) => {
    buf[6 + i * 16] = s >= 256 ? 0 : s
    buf[7 + i * 16] = s >= 256 ? 0 : s
  })
  return buf
}
const text = (s: string) => new TextEncoder().encode(s)

test('reads image sizes from headers', () => {
  expect(imageSize('a.png', png(180, 180))).toEqual({ width: 180, height: 180 })
  expect(imageSize('a.gif', gif(16, 16))).toEqual({ width: 16, height: 16 })
  expect(imageSize('a.ico', ico(16, 32, 256))).toEqual({ width: 256, height: 256 })
  expect(imageSize('a.svg', text('<svg width="363.25" height="314.52" viewBox="0 0 363.25 314.52">'))).toEqual({ width: 363.25, height: 314.52 })
  expect(imageSize('a.svg', text('<svg viewBox="0 0 282.47 117.91">'))).toEqual({ width: 282.47, height: 117.91 })
  expect(imageSize('a.png', new Uint8Array())).toBeNull()
  expect(imageSize('a.png', text('not a png at all, really not'))).toBeNull()
})

const candidate = (path: string, width: number, height = width): IconCandidate => ({ path, size: { width, height } })

test("prefers the biggest square app icon, and skips dev variants and tiles (runn's layout)", () => {
  const dir = 'apps/rails/app/assets/images/favicon'
  expect(pickIcon([
    candidate(`${dir}/apple-touch-icon.png`, 180),
    candidate(`${dir}/android-chrome-512x512.png`, 512),
    candidate(`${dir}/dev-favicon.png`, 1024),
    candidate(`${dir}/favicon-16x16.png`, 16),
    candidate(`${dir}/mstile-310x310.png`, 558),
    candidate('apps/rails/public/runn-logo.png', 819),
  ])).toBe(`${dir}/android-chrome-512x512.png`)
})

test("falls back to a square logo when there's no usable app icon (aviagen's layout)", () => {
  expect(pickIcon([
    candidate('public/favicon.gif', 16),
    candidate('public/images/logo.png', 660, 280),
    candidate('app/client/src/img/logo.svg', 282.47, 117.91),
    candidate('app/client/src/icons/logo-mark.svg', 363.25, 314.52),
  ])).toBe('app/client/src/icons/logo-mark.svg')
})

test('nothing usable means no icon', () => {
  expect(pickIcon([candidate('public/favicon.ico', 16), candidate('logo.png', 600, 200), candidate('readme-icon.png', 0)])).toBeNull()
  expect(pickIcon([])).toBeNull()
})

test('ties go to the shallower path', () => {
  expect(pickIcon([candidate('apps/web/public/icon.png', 512), candidate('public/icon.png', 512)])).toBe('public/icon.png')
})

test('only image types a webview can show are icons', () => {
  expect(iconMime('a/b/icon.svg')).toBe('image/svg+xml')
  expect(iconMime('favicon.ICO')).toBe('image/x-icon')
  expect(iconMime('icon.icns')).toBeNull()
})
