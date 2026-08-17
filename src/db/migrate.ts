import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Logger } from '../lib/log.ts'
import type { Db } from './index.ts'

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations')

export function listMigrations(dir = MIGRATIONS_DIR): { name: string; sql: string }[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ name: f, sql: readFileSync(path.join(dir, f), 'utf8') }))
}

export async function migrate(db: Db, log?: Logger, dir = MIGRATIONS_DIR): Promise<string[]> {
  await db.exec(
    'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
  )
  const applied = new Set(
    (await db.many<{ name: string }>('select name from schema_migrations')).map((r) => r.name),
  )
  const ran: string[] = []
  for (const m of listMigrations(dir)) {
    if (applied.has(m.name)) continue
    log?.info('applying migration', { name: m.name })
    await db.tx(async (tx) => {
      await tx.exec(m.sql)
      await tx.query('insert into schema_migrations (name) values ($1)', [m.name])
    })
    ran.push(m.name)
  }
  return ran
}
