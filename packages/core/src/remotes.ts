/** Remote URLs Gouda will add: `https://`, `ssh://`, `git://`, scp-style `user@host:path`, and absolute local paths. */
const ALLOWED_REMOTE_URL = [/^(https|ssh|git):\/\/[^\s]+$/i, /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/, /^\/[^\s]*$/]

/** Git's `<transport>::<address>` form, which hands the URL to a helper such as `ext::`, which runs a command. */
const TRANSPORT_HELPER = /^[A-Za-z0-9+.-]+::/

export function isAllowedRemoteUrl(url: string): boolean {
  if (url.startsWith('-') || TRANSPORT_HELPER.test(url) || /[\x00-\x1f\x7f]/.test(url)) return false
  return ALLOWED_REMOTE_URL.some((pattern) => pattern.test(url))
}

/** A remote name that's safe as a ref path component and as an argument: no slashes, no leading dash or dot, no `..`. */
export function isSafeRemoteName(name: string): boolean {
  return name.length > 0 && name.length <= 100 && /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name) && !name.includes('..') && !name.endsWith('.lock')
}

/** A remote URL with its password or token replaced by `***`. An `ssh://` user name is kept, since it's not a secret. */
export function maskCredentials(url: string): string {
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/@]*)@/i.exec(url)
  if (!match) return url
  const [whole, scheme = '', userinfo = ''] = match
  const kept = /^ssh:/i.test(scheme) ? userinfo.replace(/:.*$/, ':***') : '***'
  return `${scheme}${kept}@${url.slice(whole.length)}`
}
