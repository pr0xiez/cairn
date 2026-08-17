import type { AppContext } from '../context.ts'
import { newToken, sha256Hex } from '../lib/crypto.ts'
import { validation } from '../lib/errors.ts'
import type { AccessTokenRow, UserRow } from './types.ts'

export async function createAccessToken(
  ctx: AppContext,
  userId: number,
  name: string,
  expiresAt: Date | null = null,
): Promise<{ token: string; row: AccessTokenRow }> {
  if (!name.trim()) throw validation('Token name is required')
  const token = newToken('pat')
  const row = await ctx.db.one<AccessTokenRow>(
    `insert into access_tokens (user_id, name, token_hash, token_prefix, expires_at)
     values ($1,$2,$3,$4,$5) returning *`,
    [userId, name.trim().slice(0, 100), sha256Hex(token), token.slice(0, 16), expiresAt],
  )
  return { token, row: row as AccessTokenRow }
}

export async function listAccessTokens(ctx: AppContext, userId: number): Promise<AccessTokenRow[]> {
  return ctx.db.many<AccessTokenRow>(
    'select * from access_tokens where user_id = $1 order by created_at desc',
    [userId],
  )
}

export async function deleteAccessToken(
  ctx: AppContext,
  userId: number,
  tokenId: number,
): Promise<void> {
  await ctx.db.query('delete from access_tokens where id = $1 and user_id = $2', [tokenId, userId])
}

/** Resolve a personal access token to its user; touches last_used_at. */
export async function authenticateAccessToken(
  ctx: AppContext,
  token: string,
): Promise<UserRow | null> {
  const row = await ctx.db.one<UserRow & { token_id: number }>(
    `select u.*, t.id as token_id from access_tokens t join users u on u.id = t.user_id
     where t.token_hash = $1 and (t.expires_at is null or t.expires_at > now()) and u.is_active`,
    [sha256Hex(token)],
  )
  if (!row) return null
  // Fire-and-forget; a failed touch must not fail the request.
  ctx.db
    .query('update access_tokens set last_used_at = now() where id = $1', [row.token_id])
    .catch(() => {})
  const { token_id: _t, ...user } = row
  return user as UserRow
}
