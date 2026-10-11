import { EncryptJWT, jwtDecrypt } from 'jose'

function keyBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('GOUDA_DATA_KEY must be 64 hex chars (32 bytes).')
  return Uint8Array.from(Buffer.from(hex, 'hex'))
}

export async function encryptSecret(plaintext: string, hexKey: string): Promise<string> {
  return new EncryptJWT({ s: plaintext }).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' }).encrypt(keyBytes(hexKey))
}

/** Null on a bad key or tampered ciphertext: callers treat either as "no secret". */
export async function decryptSecret(jwt: string, hexKey: string): Promise<string | null> {
  try {
    const { s } = (await jwtDecrypt(jwt, keyBytes(hexKey))).payload as { s?: string }
    return s ?? null
  } catch {
    return null
  }
}
