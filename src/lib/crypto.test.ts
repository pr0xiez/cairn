import { describe, expect, it } from 'vitest'
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  newToken,
  sign,
  tokenKind,
  verifyPassword,
  verifySignature,
} from './crypto.ts'

describe('crypto', () => {
  it('hashes and verifies passwords with scrypt', async () => {
    const h = await hashPassword('correct horse')
    expect(h.startsWith('scrypt$')).toBe(true)
    expect(await verifyPassword('correct horse', h)).toBe(true)
    expect(await verifyPassword('wrong', h)).toBe(false)
    expect(await verifyPassword('x', null)).toBe(false)
    expect(await verifyPassword('x', 'garbage')).toBe(false)
  })
  it('classifies tokens by prefix', () => {
    expect(tokenKind(newToken('pat'))).toBe('pat')
    expect(tokenKind(newToken('runner'))).toBe('runner')
    expect(tokenKind(newToken('registration'))).toBe('registration')
    expect(tokenKind(newToken('job'))).toBe('job')
    expect(tokenKind('nope')).toBeNull()
  })
  it('encrypts and decrypts secrets with the master key', () => {
    const key = Buffer.alloc(32, 7)
    const ct = encryptSecret(key, 'hello 🌍')
    expect(ct).not.toContain('hello')
    expect(decryptSecret(key, ct)).toBe('hello 🌍')
    expect(() => decryptSecret(Buffer.alloc(32, 8), ct)).toThrow()
    // Different IV each time
    expect(encryptSecret(key, 'a')).not.toBe(encryptSecret(key, 'a'))
  })
  it('signs and verifies', () => {
    const key = Buffer.alloc(32, 1)
    const sig = sign(key, 'csrf', 'abc')
    expect(verifySignature(key, 'csrf', 'abc', sig)).toBe(true)
    expect(verifySignature(key, 'csrf', 'abd', sig)).toBe(false)
    expect(verifySignature(key, 'other', 'abc', sig)).toBe(false)
  })
})
