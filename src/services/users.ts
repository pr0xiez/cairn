import type { AppContext } from '../context.ts'
import { hashPassword, verifyPassword } from '../lib/crypto.ts'
import { conflict, validation } from '../lib/errors.ts'
import type { PublicUser, UserRow } from './types.ts'

export const RESERVED_NAMES = new Set([
  'admin',
  'api',
  'login',
  'logout',
  'register',
  'new',
  'orgs',
  'org',
  'settings',
  'static',
  'explore',
  'healthz',
  'readyz',
  'metrics',
  'about',
  'search',
  'notifications',
  'users',
  'user',
  'runners',
  'assets',
  'favicon.ico',
  'robots.txt',
])

export const USERNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38})$/

export function normalizeUsername(name: string): string {
  return name.trim().toLowerCase()
}

export function validateUsername(name: string): string | null {
  if (!USERNAME_RE.test(name))
    return 'Usernames are 1–39 lowercase letters, digits, or hyphens and must start alphanumeric'
  if (RESERVED_NAMES.has(name)) return 'That name is reserved'
  if (name.endsWith('.git') || name.includes('--')) return 'Invalid username'
  return null
}

export function publicUser(u: UserRow): PublicUser {
  const { password_hash: _ph, ...rest } = u
  return rest
}

export async function findUserById(ctx: AppContext, id: number): Promise<UserRow | null> {
  return ctx.db.one<UserRow>('select * from users where id = $1', [id])
}

export async function findUserByUsername(
  ctx: AppContext,
  username: string,
): Promise<UserRow | null> {
  return ctx.db.one<UserRow>('select * from users where username = $1', [
    normalizeUsername(username),
  ])
}

export async function findUserByEmail(ctx: AppContext, email: string): Promise<UserRow | null> {
  return ctx.db.one<UserRow>('select * from users where email = $1', [email.trim().toLowerCase()])
}

export async function findUserByExternal(
  ctx: AppContext,
  provider: string,
  externalId: string,
): Promise<UserRow | null> {
  return ctx.db.one<UserRow>(
    'select * from users where external_provider = $1 and external_id = $2',
    [provider, externalId],
  )
}

export async function countUsers(ctx: AppContext): Promise<number> {
  const r = await ctx.db.one<{ n: number }>(
    "select count(*)::int as n from users where kind = 'user'",
  )
  return r?.n ?? 0
}

export interface CreateUserInput {
  username: string
  email?: string | null
  password?: string | null
  displayName?: string | null
  isAdmin?: boolean
  external?: { provider: string; id: string } | null
  kind?: 'user' | 'org'
}

export async function createUser(ctx: AppContext, input: CreateUserInput): Promise<UserRow> {
  const username = normalizeUsername(input.username)
  const err = validateUsername(username)
  if (err) throw validation(err)
  if (input.password !== undefined && input.password !== null && input.password.length < 8) {
    throw validation('Password must be at least 8 characters')
  }
  const email = input.email ? input.email.trim().toLowerCase() : null
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw validation('Invalid email address')
  const hash = input.password ? await hashPassword(input.password) : null
  const existing = await findUserByUsername(ctx, username)
  if (existing) throw conflict('Username is already taken')
  if (email && (await findUserByEmail(ctx, email))) throw conflict('Email is already registered')
  const row = await ctx.db.one<UserRow>(
    `insert into users (kind, username, email, password_hash, display_name, is_admin, external_provider, external_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
    [
      input.kind ?? 'user',
      username,
      email,
      hash,
      input.displayName?.trim() || null,
      input.isAdmin ?? false,
      input.external?.provider ?? null,
      input.external?.id ?? null,
    ],
  )
  return row as UserRow
}

export async function authenticatePassword(
  ctx: AppContext,
  username: string,
  password: string,
): Promise<UserRow | null> {
  const user = username.includes('@')
    ? await findUserByEmail(ctx, username)
    : await findUserByUsername(ctx, username)
  if (user?.kind !== 'user' || !user.is_active) return null
  if (!(await verifyPassword(password, user.password_hash))) return null
  return user
}

export async function setPassword(
  ctx: AppContext,
  userId: number,
  password: string,
): Promise<void> {
  if (password.length < 8) throw validation('Password must be at least 8 characters')
  await ctx.db.query('update users set password_hash = $2, updated_at = now() where id = $1', [
    userId,
    await hashPassword(password),
  ])
}

export async function updateUser(
  ctx: AppContext,
  userId: number,
  patch: {
    displayName?: string | null
    email?: string | null
    bio?: string | null
    isAdmin?: boolean
    isActive?: boolean
  },
): Promise<UserRow> {
  const sets: string[] = []
  const params: unknown[] = [userId]
  const add = (col: string, val: unknown) => {
    params.push(val)
    sets.push(`${col} = $${params.length}`)
  }
  if (patch.displayName !== undefined) add('display_name', patch.displayName?.trim() || null)
  if (patch.email !== undefined) {
    const email = patch.email ? patch.email.trim().toLowerCase() : null
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
      throw validation('Invalid email address')
    add('email', email)
  }
  if (patch.bio !== undefined) add('bio', patch.bio?.trim() || null)
  if (patch.isAdmin !== undefined) add('is_admin', patch.isAdmin)
  if (patch.isActive !== undefined) add('is_active', patch.isActive)
  if (sets.length === 0) return (await findUserById(ctx, userId)) as UserRow
  sets.push('updated_at = now()')
  const row = await ctx.db.one<UserRow>(
    `update users set ${sets.join(', ')} where id = $1 returning *`,
    params,
  )
  return row as UserRow
}

export async function listUsers(
  ctx: AppContext,
  kind: 'user' | 'org' | 'all' = 'user',
): Promise<UserRow[]> {
  if (kind === 'all') return ctx.db.many<UserRow>('select * from users order by username')
  return ctx.db.many<UserRow>('select * from users where kind = $1 order by username', [kind])
}

export async function deleteUser(ctx: AppContext, userId: number): Promise<void> {
  await ctx.db.query('delete from users where id = $1', [userId])
}

/** Creates the bootstrap admin from CAIRN_ADMIN_* if it does not exist yet. */
export async function ensureBootstrapAdmin(ctx: AppContext): Promise<void> {
  const admin = ctx.config.admin
  if (!admin) return
  const existing = await findUserByUsername(ctx, admin.username)
  if (existing) {
    if (!existing.is_admin) await updateUser(ctx, existing.id, { isAdmin: true })
    return
  }
  await createUser(ctx, {
    username: admin.username,
    email: admin.email,
    password: admin.password,
    isAdmin: true,
  })
  ctx.log.info('created bootstrap admin user', { username: admin.username })
}

/** Derive a free username from an email/display name for SSO auto-provisioning. */
export async function suggestUsername(ctx: AppContext, seed: string): Promise<string> {
  let base = seed
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/--+/g, '-')
    .slice(0, 30)
  if (!base || !USERNAME_RE.test(base) || RESERVED_NAMES.has(base))
    base = `user-${base || 'sso'}`.slice(0, 30)
  let candidate = base
  for (let i = 2; i < 1000; i++) {
    if (!(await findUserByUsername(ctx, candidate))) return candidate
    candidate = `${base}-${i}`
  }
  throw new Error('could not find a free username')
}
