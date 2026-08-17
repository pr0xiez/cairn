import type { AppContext } from '../context.ts'
import { newToken, sha256Hex } from '../lib/crypto.ts'
import { unauthorized, validation } from '../lib/errors.ts'
import type { RepoWithOwner, RunnerRow } from './types.ts'

export type RunnerScope =
  | { kind: 'site'; id: null }
  | { kind: 'owner'; id: number }
  | { kind: 'repo'; id: number }

export const REGISTRATION_TOKEN_TTL_MS = 60 * 60 * 1000

export async function createRegistrationToken(
  ctx: AppContext,
  scope: RunnerScope,
  userId: number | null,
): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken('registration')
  const expiresAt = new Date(Date.now() + REGISTRATION_TOKEN_TTL_MS)
  await ctx.db.query(
    'insert into runner_registration_tokens (scope_kind, scope_id, token_hash, expires_at, created_by) values ($1,$2,$3,$4,$5)',
    [scope.kind, scope.id, sha256Hex(token), expiresAt, userId],
  )
  return { token, expiresAt }
}

export interface RegisterRunnerInput {
  registrationToken: string
  name: string
  labels: string[]
  version?: string
  os?: string
  arch?: string
  hostname?: string
}

export function normalizeLabels(labels: string[]): string[] {
  const set = new Set<string>(['self-hosted'])
  for (const l of labels) {
    const t = l.trim()
    if (!t) continue
    if (t.length > 64 || !/^[A-Za-z0-9._:/-]+$/.test(t)) throw validation(`Invalid label "${t}"`)
    set.add(t)
  }
  return [...set]
}

export async function registerRunner(
  ctx: AppContext,
  input: RegisterRunnerInput,
): Promise<{ runner: RunnerRow; token: string }> {
  const reg = await ctx.db.one<{
    id: number
    scope_kind: RunnerScope['kind']
    scope_id: number | null
    created_by: number | null
  }>(
    'select id, scope_kind, scope_id, created_by from runner_registration_tokens where token_hash = $1 and expires_at > now()',
    [sha256Hex(input.registrationToken)],
  )
  if (!reg) throw unauthorized('Invalid or expired registration token')
  const name = input.name.trim().slice(0, 100)
  if (!name) throw validation('Runner name is required')
  const token = newToken('runner')
  const runner = await ctx.db.one<RunnerRow>(
    `insert into runners (name, scope_kind, scope_id, token_hash, labels, status, last_seen_at, version, os, arch, hostname, created_by)
     values ($1,$2,$3,$4,$5,'online',now(),$6,$7,$8,$9,$10) returning *`,
    [
      name,
      reg.scope_kind,
      reg.scope_id,
      sha256Hex(token),
      normalizeLabels(input.labels),
      input.version ?? null,
      input.os ?? null,
      input.arch ?? null,
      input.hostname ?? null,
      reg.created_by,
    ],
  )
  return { runner: runner as RunnerRow, token }
}

export async function authenticateRunner(
  ctx: AppContext,
  token: string,
): Promise<RunnerRow | null> {
  return ctx.db.one<RunnerRow>('select * from runners where token_hash = $1', [sha256Hex(token)])
}

export async function touchRunner(
  ctx: AppContext,
  runnerId: number,
  status: 'online' | 'busy',
): Promise<void> {
  await ctx.db.query(
    'update runners set last_seen_at = now(), status = $2, updated_at = now() where id = $1',
    [runnerId, status],
  )
}

export async function updateRunnerLabels(
  ctx: AppContext,
  runnerId: number,
  labels: string[],
): Promise<void> {
  await ctx.db.query('update runners set labels = $2, updated_at = now() where id = $1', [
    runnerId,
    normalizeLabels(labels),
  ])
}

export async function listRunners(ctx: AppContext, scope: RunnerScope): Promise<RunnerRow[]> {
  if (scope.kind === 'site')
    return ctx.db.many<RunnerRow>("select * from runners where scope_kind = 'site' order by name")
  return ctx.db.many<RunnerRow>(
    'select * from runners where scope_kind = $1 and scope_id = $2 order by name',
    [scope.kind, scope.id],
  )
}

export async function listAllRunners(
  ctx: AppContext,
): Promise<(RunnerRow & { scope_name: string | null })[]> {
  return ctx.db.many(
    `select r.*, case r.scope_kind when 'owner' then u.username when 'repo' then (ru.username || '/' || rp.name) else null end as scope_name
     from runners r left join users u on r.scope_kind = 'owner' and u.id = r.scope_id
     left join repos rp on r.scope_kind = 'repo' and rp.id = r.scope_id left join users ru on ru.id = rp.owner_id
     order by r.scope_kind, r.name`,
  )
}

/** Runners whose scope covers this repo (site + owner + repo). */
export async function listRunnersForRepo(
  ctx: AppContext,
  repo: RepoWithOwner,
): Promise<RunnerRow[]> {
  return ctx.db.many<RunnerRow>(
    `select * from runners where scope_kind = 'site' or (scope_kind = 'owner' and scope_id = $1) or (scope_kind = 'repo' and scope_id = $2)
     order by scope_kind, name`,
    [repo.owner_id, repo.id],
  )
}

export async function deleteRunner(ctx: AppContext, runnerId: number): Promise<void> {
  await ctx.db.query('delete from runners where id = $1', [runnerId])
}

export async function getRunner(ctx: AppContext, id: number): Promise<RunnerRow | null> {
  return ctx.db.one<RunnerRow>('select * from runners where id = $1', [id])
}

export function runnerScopeCoversRepo(runner: RunnerRow, repo: RepoWithOwner): boolean {
  if (runner.scope_kind === 'site') return true
  if (runner.scope_kind === 'owner') return runner.scope_id === repo.owner_id
  return runner.scope_id === repo.id
}

export async function markStaleRunnersOffline(
  ctx: AppContext,
  olderThanSeconds: number,
): Promise<number> {
  const r = await ctx.db.query(
    `update runners set status = 'offline', updated_at = now()
     where status <> 'offline' and (last_seen_at is null or last_seen_at < now() - ($1::int * interval '1 second'))`,
    [olderThanSeconds],
  )
  return r.rowCount
}

export async function purgeExpiredRegistrationTokens(ctx: AppContext): Promise<void> {
  await ctx.db.query('delete from runner_registration_tokens where expires_at < now()')
}
