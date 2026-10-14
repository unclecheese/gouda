const LOCAL = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|[^/:?#]+\.localhost)(?::\d+)?(?:[/?#]|$)/i
const HOST_PORT = /^[^/:?#]+:\d+(?:[/?#]|$)/

/**
 * The URL an address typed into the bar means, or null when it can't be one Gouda previews. A bare host gets http when
 * it's this machine or names a port, and https otherwise.
 */
export function addressUrl(typed: string): string | null {
  const address = typed.trim()
  if (!address || /\s/.test(address) || address.startsWith('/')) return null
  const candidate = LOCAL.test(address) || HOST_PORT.test(address)
    ? `http://${address}`
    : /^[a-z][a-z\d+.-]*:/i.test(address) ? address : `https://${address}`
  try {
    const url = new URL(candidate)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}
