import type { ContainerClient } from '@azure/storage-blob'
import type { StorageConfig } from '../config.ts'
import type { Storage } from './index.ts'

/**
 * Azure Blob Storage backend. Authenticates with a connection string when given, otherwise
 * with DefaultAzureCredential (workload identity on AKS, managed identity, az CLI locally).
 */
export class AzureBlobStorage implements Storage {
  kind = 'azure'
  private container: ContainerClient
  private constructor(container: ContainerClient) {
    this.container = container
  }

  static async create(cfg: Extract<StorageConfig, { kind: 'azure' }>): Promise<AzureBlobStorage> {
    const { BlobServiceClient } = await import('@azure/storage-blob')
    let service: InstanceType<typeof BlobServiceClient>
    if (cfg.connectionString) {
      service = BlobServiceClient.fromConnectionString(cfg.connectionString)
    } else {
      if (!cfg.account)
        throw new Error('AZURE_STORAGE_ACCOUNT is required when no connection string is set')
      const { DefaultAzureCredential } = await import('@azure/identity')
      service = new BlobServiceClient(
        `https://${cfg.account}.blob.core.windows.net`,
        new DefaultAzureCredential(),
      )
    }
    const container = service.getContainerClient(cfg.container)
    try {
      await container.createIfNotExists()
    } catch (err) {
      // Data-plane roles may not allow container creation; that's fine if it already exists.
      if (!(await container.exists())) throw err
    }
    return new AzureBlobStorage(container)
  }

  async put(
    key: string,
    data: Buffer | string,
    contentType = 'application/octet-stream',
  ): Promise<void> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    await this.container.getBlockBlobClient(key).uploadData(buf, {
      blobHTTPHeaders: { blobContentType: contentType },
    })
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await this.container.getBlockBlobClient(key).downloadToBuffer()
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return null
      throw err
    }
  }

  async delete(key: string): Promise<void> {
    await this.container.getBlockBlobClient(key).deleteIfExists()
  }

  async exists(key: string): Promise<boolean> {
    return this.container.getBlockBlobClient(key).exists()
  }
}
