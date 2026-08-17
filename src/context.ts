import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { Config } from './config.ts'
import { type Db, openDb } from './db/index.ts'
import { migrate } from './db/migrate.ts'
import { GitRepo, type RefUpdate } from './git/repo.ts'
import { createLogger, type Logger } from './lib/log.ts'
import type { RepoWithOwner, UserRow } from './services/types.ts'
import { createStorage, type Storage } from './storage/index.ts'

export interface RefsUpdatedPayload {
  repo: RepoWithOwner
  updates: RefUpdate[]
  actor: UserRow | null
  /** 'push' for git pushes, otherwise the UI/API action that moved refs. */
  source: 'push' | 'merge' | 'branch' | 'api'
}

export interface CairnEvents {
  'refs:updated': (payload: RefsUpdatedPayload) => void | Promise<void>
  'pull:updated': (payload: {
    repo: RepoWithOwner
    number: number
    action: 'opened' | 'synchronize' | 'reopened' | 'closed' | 'merged'
    actor: UserRow | null
  }) => void | Promise<void>
  'jobs:queued': (payload: { repoId: number; jobIds: number[] }) => void
  'job:update': (payload: { jobId: number; runId: number; repoId: number }) => void
  'job:log': (payload: { jobId: number; seq: number; content: string }) => void
  'run:update': (payload: { runId: number; repoId: number }) => void
}

export class TypedEmitter {
  private ee = new EventEmitter()
  private log: Logger
  constructor(log: Logger) {
    this.log = log
    this.ee.setMaxListeners(0)
  }
  on<K extends keyof CairnEvents>(event: K, fn: CairnEvents[K]): () => void {
    this.ee.on(event, fn as (...args: unknown[]) => void)
    return () => this.ee.off(event, fn as (...args: unknown[]) => void)
  }
  /** Fire-and-forget; async listener rejections are logged, never thrown. */
  emit<K extends keyof CairnEvents>(event: K, ...args: Parameters<CairnEvents[K]>): void {
    for (const l of this.ee.listeners(event)) {
      try {
        const r = (l as (...a: unknown[]) => unknown)(...args)
        if (r instanceof Promise)
          r.catch((err) => this.log.error(`listener for ${event} failed`, { err }))
      } catch (err) {
        this.log.error(`listener for ${event} threw`, { err })
      }
    }
  }
  /** Awaits every listener (settled), so callers can rely on side effects having happened. */
  async emitAsync<K extends keyof CairnEvents>(
    event: K,
    ...args: Parameters<CairnEvents[K]>
  ): Promise<void> {
    const results = await Promise.allSettled(
      this.ee.listeners(event).map(async (l) => (l as (...a: unknown[]) => unknown)(...args)),
    )
    for (const r of results)
      if (r.status === 'rejected') this.log.error(`listener for ${event} failed`, { err: r.reason })
  }
}

export interface AppContext {
  config: Config
  db: Db
  storage: Storage
  log: Logger
  events: TypedEmitter
  repoDir(ownerName: string, repoName: string): string
  gitRepo(repo: { owner_name: string; name: string }): GitRepo
  close(): Promise<void>
}

export interface CreateContextOptions {
  config: Config
  log?: Logger
  /** Force an in-memory PGlite regardless of config (tests). */
  memoryDb?: boolean
}

export async function createContext(opts: CreateContextOptions): Promise<AppContext> {
  const { config } = opts
  const log = opts.log ?? createLogger(config.logLevel)
  for (const dir of [config.dataDir, config.reposDir, config.tmpDir])
    mkdirSync(dir, { recursive: true })
  const db = await openDb({
    databaseUrl: opts.memoryDb ? null : config.databaseUrl,
    pgliteDir: opts.memoryDb ? null : path.join(config.dataDir, 'pglite'),
    azureAdAuth: config.databaseAzureAdAuth,
    sslRejectUnauthorized: config.databaseSslRejectUnauthorized,
    log,
  })
  await migrate(db, log)
  const storage = await createStorage(config.storage, log)
  const ctx: AppContext = {
    config,
    db,
    storage,
    log,
    events: new TypedEmitter(log),
    repoDir: (ownerName, repoName) =>
      path.join(config.reposDir, ownerName.toLowerCase(), `${repoName.toLowerCase()}.git`),
    gitRepo: (repo) => new GitRepo(ctx.repoDir(repo.owner_name, repo.name)),
    close: async () => {
      await db.close()
    },
  }
  return ctx
}

export type { RepoWithOwner }
