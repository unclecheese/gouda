export type Health = { ok: true; version: string; dataDir: string }

export type Handshake = { port: number; token: string }

export const HANDSHAKE_PREFIX = 'GOUDA_SERVICE_READY '

/** Starts the line a service prints, before it exits, when it won't start; the shell shows the rest instead of retrying. */
export const REFUSED_PREFIX = 'GOUDA_SERVICE_REFUSED '
