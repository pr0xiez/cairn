import { mkdirSync } from 'node:fs'
import type { Logger } from '../lib/log.ts'

export interface QueryResult<T> {
  rows: T[]
  rowCount: number
}

export interface Queryable {
  // biome-ignore lint/suspicious/noExplicitAny: row shape is caller-declared
  query<T = any>(text: string, params?: unknown[]): Promise<QueryResult<T>>
  // biome-ignore lint/suspicious/noExplicitAny: row shape is caller-declared
  one<T = any>(text: string, params?: unknown[]): Promise<T | null>
  // biome-ignore lint/suspicious/noExplicitAny: row shape is caller-declared
  many<T = any>(text: string, params?: unknown[]): Promise<T[]>
  /** Multi-statement execution without parameters (migrations). */
  exec(text: string): Promise<void>
}

export interface Db extends Queryable {
  kind: 'pg' | 'pglite'
  tx<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export interface DbOptions {
  databaseUrl: string | null
  /** Directory for the embedded PGlite database when no databaseUrl is set. null → in-memory. */
  pgliteDir: string | null
  azureAdAuth?: boolean
  sslRejectUnauthorized?: boolean
  log?: Logger
}

function wrap(q: {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount?: number | null; affectedRows?: number }>
  exec(text: string): Promise<unknown>
}): Queryable {
  const query = async <T>(text: string, params?: unknown[]): Promise<QueryResult<T>> => {
    const r = await q.query(text, params)
    return { rows: r.rows as T[], rowCount: r.rowCount ?? r.affectedRows ?? r.rows.length }
  }
  return {
    query,
    async one<T>(text: string, params?: unknown[]) {
      const r = await query<T>(text, params)
      return r.rows[0] ?? null
    },
    async many<T>(text: string, params?: unknown[]) {
      return (await query<T>(text, params)).rows
    },
    async exec(text: string) {
      await q.exec(text)
    },
  }
}

export async function openDb(opts: DbOptions): Promise<Db> {
  if (opts.databaseUrl) return openPg(opts)
  return openPglite(opts)
}

async function openPg(opts: DbOptions): Promise<Db> {
  const { default: pg } = await import('pg')
  const url = new URL(opts.databaseUrl as string)
  // Azure Database for PostgreSQL requires TLS. Honour ?sslmode= if present.
  const sslmode = url.searchParams.get('sslmode')
  let ssl: false | { rejectUnauthorized: boolean } = false
  if (sslmode && sslmode !== 'disable')
    ssl = { rejectUnauthorized: opts.sslRejectUnauthorized !== false }
  url.searchParams.delete('sslmode')

  // biome-ignore lint/suspicious/noExplicitAny: pg PoolConfig
  const poolConfig: any = { connectionString: url.toString(), ssl, max: 10 }
  if (opts.azureAdAuth) {
    // Passwordless auth: the connection user is a Microsoft Entra principal and the
    // password is an access token for the Azure Database for PostgreSQL resource.
    const { DefaultAzureCredential } = await import('@azure/identity')
    const cred = new DefaultAzureCredential()
    let cached: { token: string; expiresOnTimestamp: number } | null = null
    poolConfig.password = async () => {
      if (!cached || cached.expiresOnTimestamp - Date.now() < 5 * 60_000) {
        const t = await cred.getToken('https://ossrdbms-aad.database.windows.net/.default')
        if (!t) throw new Error('Failed to acquire Azure AD token for PostgreSQL')
        cached = t
      }
      return cached.token
    }
  }
  const pool = new pg.Pool(poolConfig)
  pool.on('error', (err: Error) => opts.log?.error('pg pool error', { err }))
  const base = wrap({
    query: (t, p) => pool.query(t, p as never),
    exec: (t) => pool.query(t),
  })
  return {
    ...base,
    kind: 'pg',
    async tx(fn) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const q = wrap({
          query: (t, p) => client.query(t, p as never),
          exec: (t) => client.query(t),
        })
        const result = await fn(q)
        await client.query('COMMIT')
        return result
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {}
        throw err
      } finally {
        client.release()
      }
    },
    async close() {
      await pool.end()
    },
  }
}

async function openPglite(opts: DbOptions): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite')
  if (opts.pgliteDir) mkdirSync(opts.pgliteDir, { recursive: true })
  const pglite = opts.pgliteDir ? new PGlite(opts.pgliteDir) : new PGlite()
  await pglite.waitReady
  const base = wrap({
    query: (t, p) => pglite.query(t, p),
    exec: (t) => pglite.exec(t),
  })
  // PGlite is single-connection: serialise transactions so interleaved awaits from
  // concurrent requests can never observe each other's partial state.
  let chain: Promise<unknown> = Promise.resolve()
  return {
    ...base,
    kind: 'pglite',
    tx<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      const run = () =>
        pglite.transaction(async (t) =>
          fn(wrap({ query: (s, p) => t.query(s, p), exec: (s) => t.exec(s) })),
        )
      const p = chain.then(run, run)
      chain = p.catch(() => {})
      return p as Promise<T>
    },
    async close() {
      await pglite.close()
    },
  }
}
