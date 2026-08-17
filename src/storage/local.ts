import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Storage } from './index.ts'

function safeKey(key: string): string {
  const norm = path.posix.normalize(key).replace(/^(\.\.(\/|$))+/, '')
  if (norm.startsWith('/') || norm.includes('..')) throw new Error(`invalid storage key: ${key}`)
  return norm
}

export class LocalStorage implements Storage {
  kind = 'local'
  private root: string
  constructor(root: string) {
    this.root = root
  }

  private full(key: string) {
    return path.join(this.root, safeKey(key))
  }

  async put(key: string, data: Buffer | string): Promise<void> {
    const p = this.full(key)
    await mkdir(path.dirname(p), { recursive: true })
    await writeFile(p, data)
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.full(key))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.full(key), { force: true })
  }

  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.full(key))
      return true
    } catch {
      return false
    }
  }
}
