import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scrypt(password, salt, 32, SCRYPT)
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`
}

export async function verifyPassword(
  password: string,
  stored: string | null | undefined,
): Promise<boolean> {
  if (!stored) return false
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  const salt = Buffer.from(parts[4] as string, 'base64')
  const expected = Buffer.from(parts[5] as string, 'base64')
  const key = await scrypt(password, salt, expected.length, { N, r, p, maxmem: 64 * 1024 * 1024 })
  return key.length === expected.length && timingSafeEqual(key, expected)
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url')
}

export function randomHex(bytes = 20): string {
  return randomBytes(bytes).toString('hex')
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

/** Token prefixes let us route a bearer token to the right table cheaply. */
export const TOKEN_PREFIX = {
  pat: 'cairn_pat_',
  runner: 'cairn_run_',
  registration: 'cairn_reg_',
  job: 'cairn_job_',
} as const

export function newToken(kind: keyof typeof TOKEN_PREFIX): string {
  return `${TOKEN_PREFIX[kind]}${randomHex(20)}`
}

export function tokenKind(token: string): keyof typeof TOKEN_PREFIX | null {
  for (const [k, p] of Object.entries(TOKEN_PREFIX)) {
    if (token.startsWith(p)) return k as keyof typeof TOKEN_PREFIX
  }
  return null
}

export function hmacHex(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data).digest('hex')
}

export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
  } catch {
    return false
  }
}

function subkey(master: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), purpose, 32))
}

/** AES-256-GCM. Output: base64(iv | tag | ciphertext). */
export function encryptSecret(master: Buffer, plaintext: string): string {
  const key = subkey(master, 'cairn-secrets')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, ct]).toString('base64')
}

export function decryptSecret(master: Buffer, payload: string): string {
  const key = subkey(master, 'cairn-secrets')
  const buf = Buffer.from(payload, 'base64')
  const iv = buf.subarray(0, 12)
  const tag = buf.subarray(12, 28)
  const ct = buf.subarray(28)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}

/** Signs an arbitrary short string (used for CSRF + OIDC state cookies). */
export function sign(master: Buffer, purpose: string, data: string): string {
  return hmacHex(subkey(master, purpose), data)
}

export function verifySignature(
  master: Buffer,
  purpose: string,
  data: string,
  sig: string,
): boolean {
  return safeEqualHex(sign(master, purpose, data), sig)
}
