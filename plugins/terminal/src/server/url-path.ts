/** `path` starting with a slash, or empty when it is. */
export const leadingSlash = (path: string): string => (path && !path.startsWith('/') ? `/${path}` : path)

/** `path` after `base`, with one slash between them. */
export const joinPath = (base: string, path: string): string => base.replace(/\/$/, '') + leadingSlash(path)
