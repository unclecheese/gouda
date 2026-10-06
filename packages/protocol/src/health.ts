export type Health = { ok: true; version: string; dataDir: string }

export type Handshake = { port: number; token: string }

export const HANDSHAKE_PREFIX = 'GOUDA_SERVICE_READY '
