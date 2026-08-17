import type { StorageConfig } from '../config.ts'
import type { Logger } from '../lib/log.ts'

export interface Storage {
  kind: string
  put(key: string, data: Buffer | string, contentType?: string): Promise<void>
  get(key: string): Promise<Buffer | null>
  delete(key: string): Promise<void>
  exists(key: string): Promise<boolean>
}

export async function createStorage(cfg: StorageConfig, log?: Logger): Promise<Storage> {
  if (cfg.kind === 'local') {
    const { LocalStorage } = await import('./local.ts')
    return new LocalStorage(cfg.dir)
  }
  const { AzureBlobStorage } = await import('./azure.ts')
  const s = await AzureBlobStorage.create(cfg)
  log?.info('using Azure Blob Storage', {
    container: cfg.container,
    account: cfg.account ?? '(connection string)',
  })
  return s
}
