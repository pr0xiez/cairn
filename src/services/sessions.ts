import type { AppContext } from '../context.ts'
import { randomToken } from '../lib/crypto.ts'
import type { UserRow } from './types.ts'

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000

export async function createSession(
  ctx: AppContext,
  userId: number,
  meta: { ip?: string | null; userAgent?: string | null } = {},
): Promise<string> {
  const id = randomToken(32)
  await ctx.db.query(
    'insert into sessions (id, user_id, expires_at, ip, user_agent) values ($1,$2,$3,$4,$5)',
    [
      id,
      userId,
      new Date(Date.now() + SESSION_TTL_MS),
      meta.ip ?? null,
      (meta.userAgent ?? '').slice(0, 300) || null,
    ],
  )
  return id
}

export async function getSessionUser(ctx: AppContext, sessionId: string): Promise<UserRow | null> {
  const row = await ctx.db.one<UserRow>(
    `select u.* from sessions s join users u on u.id = s.user_id
     where s.id = $1 and s.expires_at > now() and u.is_active`,
    [sessionId],
  )
  return row
}

export async function deleteSession(ctx: AppContext, sessionId: string): Promise<void> {
  await ctx.db.query('delete from sessions where id = $1', [sessionId])
}

export async function deleteUserSessions(ctx: AppContext, userId: number): Promise<void> {
  await ctx.db.query('delete from sessions where user_id = $1', [userId])
}

export async function purgeExpiredSessions(ctx: AppContext): Promise<void> {
  await ctx.db.query('delete from sessions where expires_at < now()')
}
