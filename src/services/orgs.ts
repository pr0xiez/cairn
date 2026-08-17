import type { AppContext } from '../context.ts'
import { conflict, notFound, validation } from '../lib/errors.ts'
import type { UserRow } from './types.ts'
import { createUser, findUserByUsername } from './users.ts'

export type OrgRole = 'owner' | 'member'

export async function createOrg(
  ctx: AppContext,
  input: {
    name: string
    displayName?: string | null
    description?: string | null
    creatorId: number
  },
): Promise<UserRow> {
  const org = await createUser(ctx, {
    kind: 'org',
    username: input.name,
    displayName: input.displayName ?? null,
  })
  if (input.description)
    await ctx.db.query('update users set bio = $2 where id = $1', [org.id, input.description])
  await ctx.db.query("insert into org_members (org_id, user_id, role) values ($1,$2,'owner')", [
    org.id,
    input.creatorId,
  ])
  return org
}

export async function getOrg(ctx: AppContext, name: string): Promise<UserRow | null> {
  const u = await findUserByUsername(ctx, name)
  return u && u.kind === 'org' ? u : null
}

export async function orgRole(
  ctx: AppContext,
  orgId: number,
  userId: number | null | undefined,
): Promise<OrgRole | null> {
  if (!userId) return null
  const r = await ctx.db.one<{ role: OrgRole }>(
    'select role from org_members where org_id = $1 and user_id = $2',
    [orgId, userId],
  )
  return r?.role ?? null
}

export async function listUserOrgs(
  ctx: AppContext,
  userId: number,
): Promise<(UserRow & { role: OrgRole })[]> {
  return ctx.db.many(
    `select u.*, m.role from org_members m join users u on u.id = m.org_id
     where m.user_id = $1 order by u.username`,
    [userId],
  )
}

export async function listOrgMembers(
  ctx: AppContext,
  orgId: number,
): Promise<(UserRow & { role: OrgRole })[]> {
  return ctx.db.many(
    `select u.*, m.role from org_members m join users u on u.id = m.user_id
     where m.org_id = $1 order by m.role, u.username`,
    [orgId],
  )
}

export async function addOrgMember(
  ctx: AppContext,
  orgId: number,
  username: string,
  role: OrgRole,
): Promise<void> {
  const user = await findUserByUsername(ctx, username)
  if (user?.kind !== 'user') throw notFound(`No user named ${username}`)
  if (!['owner', 'member'].includes(role)) throw validation('Invalid role')
  const existing = await orgRole(ctx, orgId, user.id)
  if (existing) {
    await ctx.db.query('update org_members set role = $3 where org_id = $1 and user_id = $2', [
      orgId,
      user.id,
      role,
    ])
    return
  }
  await ctx.db.query('insert into org_members (org_id, user_id, role) values ($1,$2,$3)', [
    orgId,
    user.id,
    role,
  ])
}

export async function removeOrgMember(
  ctx: AppContext,
  orgId: number,
  userId: number,
): Promise<void> {
  const owners = await ctx.db.one<{ n: number }>(
    "select count(*)::int as n from org_members where org_id = $1 and role = 'owner'",
    [orgId],
  )
  const role = await orgRole(ctx, orgId, userId)
  if (role === 'owner' && (owners?.n ?? 0) <= 1)
    throw conflict('An organisation needs at least one owner')
  await ctx.db.query('delete from org_members where org_id = $1 and user_id = $2', [orgId, userId])
}

export async function updateOrg(
  ctx: AppContext,
  orgId: number,
  patch: { displayName?: string | null; description?: string | null },
): Promise<void> {
  await ctx.db.query(
    'update users set display_name = coalesce($2, display_name), bio = coalesce($3, bio), updated_at = now() where id = $1',
    [
      orgId,
      patch.displayName === undefined ? null : patch.displayName,
      patch.description === undefined ? null : patch.description,
    ],
  )
}
