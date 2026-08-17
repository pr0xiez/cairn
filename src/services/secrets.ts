import type { AppContext } from '../context.ts'
import { decryptSecret, encryptSecret } from '../lib/crypto.ts'
import { validation } from '../lib/errors.ts'
import type { RepoWithOwner, SecretRow } from './types.ts'

export type SecretScope = { kind: 'repo'; id: number } | { kind: 'owner'; id: number }

export const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,199}$/

export async function setSecret(
  ctx: AppContext,
  scope: SecretScope,
  name: string,
  value: string,
  userId: number | null,
): Promise<void> {
  const n = name.trim()
  if (!SECRET_NAME_RE.test(n))
    throw validation('Secret names must be valid environment variable names')
  if (/^(CAIRN|GITHUB)_/i.test(n))
    throw validation('Secret names may not start with CAIRN_ or GITHUB_')
  await ctx.db.query(
    `insert into secrets (scope_kind, scope_id, name, ciphertext, created_by) values ($1,$2,$3,$4,$5)
     on conflict (scope_kind, scope_id, name) do update set ciphertext = excluded.ciphertext, updated_at = now()`,
    [scope.kind, scope.id, n, encryptSecret(ctx.config.secretKey, value), userId],
  )
}

export async function listSecrets(
  ctx: AppContext,
  scope: SecretScope,
): Promise<Omit<SecretRow, 'ciphertext'>[]> {
  return ctx.db.many(
    'select id, scope_kind, scope_id, name, created_by, created_at, updated_at from secrets where scope_kind = $1 and scope_id = $2 order by name',
    [scope.kind, scope.id],
  )
}

export async function deleteSecret(
  ctx: AppContext,
  scope: SecretScope,
  name: string,
): Promise<void> {
  await ctx.db.query('delete from secrets where scope_kind = $1 and scope_id = $2 and name = $3', [
    scope.kind,
    scope.id,
    name,
  ])
}

/** Owner-level secrets overridden by repo-level ones, decrypted — only for handing to an assigned runner. */
export async function resolveSecretsForRepo(
  ctx: AppContext,
  repo: RepoWithOwner,
): Promise<Record<string, string>> {
  const rows = await ctx.db.many<SecretRow>(
    `select * from secrets where (scope_kind = 'owner' and scope_id = $1) or (scope_kind = 'repo' and scope_id = $2)
     order by case scope_kind when 'owner' then 0 else 1 end`,
    [repo.owner_id, repo.id],
  )
  const out: Record<string, string> = {}
  for (const r of rows) {
    try {
      out[r.name] = decryptSecret(ctx.config.secretKey, r.ciphertext)
    } catch (err) {
      ctx.log.error('failed to decrypt secret (was CAIRN_SECRET_KEY rotated?)', {
        name: r.name,
        err,
      })
    }
  }
  return out
}
