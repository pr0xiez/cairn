import { rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { AppContext } from '../context.ts'
import { GitRepo, isSafeRefName } from '../git/repo.ts'
import { conflict, validation } from '../lib/errors.ts'
import type { Permission, RepoRow, RepoWithOwner, UserRow } from './types.ts'
import { normalizeUsername } from './users.ts'

export const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/

export function validateRepoName(name: string): string | null {
  if (!REPO_NAME_RE.test(name))
    return 'Repository names may contain letters, digits, ., - and _ (max 100)'
  if (name === '.' || name === '..' || name.endsWith('.git') || name.startsWith('.'))
    return 'Invalid repository name'
  return null
}

const REPO_SELECT = `select r.*, u.username as owner_name, u.kind as owner_kind, (u.username || '/' || r.name) as full_name
  from repos r join users u on u.id = r.owner_id`

export async function getRepoByPath(
  ctx: AppContext,
  ownerName: string,
  repoName: string,
): Promise<RepoWithOwner | null> {
  return ctx.db.one<RepoWithOwner>(
    `${REPO_SELECT} where u.username = $1 and lower(r.name) = lower($2)`,
    [normalizeUsername(ownerName), repoName],
  )
}

export async function getRepoById(ctx: AppContext, id: number): Promise<RepoWithOwner | null> {
  return ctx.db.one<RepoWithOwner>(`${REPO_SELECT} where r.id = $1`, [id])
}

export interface CreateRepoInput {
  ownerId: number
  name: string
  description?: string
  isPrivate?: boolean
  defaultBranch?: string
  /** Create an initial commit with a README. */
  initReadme?: boolean
  creator?: { name: string; email: string }
}

export async function createRepo(ctx: AppContext, input: CreateRepoInput): Promise<RepoWithOwner> {
  const nameErr = validateRepoName(input.name)
  if (nameErr) throw validation(nameErr)
  const defaultBranch = input.defaultBranch?.trim() || 'main'
  if (!isSafeRefName(defaultBranch)) throw validation('Invalid default branch name')
  const owner = await ctx.db.one<UserRow>('select * from users where id = $1', [input.ownerId])
  if (!owner) throw validation('Owner not found')
  const dup = await getRepoByPath(ctx, owner.username, input.name)
  if (dup) throw conflict('A repository with that name already exists')
  const row = await ctx.db.one<RepoRow>(
    `insert into repos (owner_id, name, description, is_private, default_branch) values ($1,$2,$3,$4,$5) returning *`,
    [
      input.ownerId,
      input.name,
      (input.description ?? '').trim().slice(0, 500),
      input.isPrivate ?? true,
      defaultBranch,
    ],
  )
  const dir = ctx.repoDir(owner.username, input.name)
  try {
    await GitRepo.init(dir, defaultBranch)
    if (input.initReadme) {
      await createInitialCommit(
        dir,
        defaultBranch,
        input.name,
        input.description ?? '',
        input.creator,
        ctx.config.tmpDir,
      )
    }
  } catch (err) {
    await ctx.db.query('delete from repos where id = $1', [row!.id])
    await rm(dir, { recursive: true, force: true })
    throw err
  }
  return (await getRepoById(ctx, row!.id)) as RepoWithOwner
}

async function createInitialCommit(
  bareDir: string,
  branch: string,
  name: string,
  description: string,
  author: { name: string; email: string } | undefined,
  tmpDir: string,
) {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { git } = await import('../git/exec.ts')
  const work = await mkdtemp(path.join(tmpDir, 'init-'))
  const env = {
    GIT_AUTHOR_NAME: author?.name ?? 'Cairn',
    GIT_AUTHOR_EMAIL: author?.email ?? 'cairn@localhost',
    GIT_COMMITTER_NAME: author?.name ?? 'Cairn',
    GIT_COMMITTER_EMAIL: author?.email ?? 'cairn@localhost',
  }
  try {
    await git(['init', '--quiet', `--initial-branch=${branch}`, work])
    await writeFile(
      path.join(work, 'README.md'),
      `# ${name}\n${description ? `\n${description}\n` : ''}`,
    )
    await git(['add', 'README.md'], { cwd: work })
    await git(['commit', '--quiet', '-m', 'Initial commit'], { cwd: work, env })
    await git(['push', '--quiet', bareDir, `HEAD:refs/heads/${branch}`], { cwd: work })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

export async function updateRepo(
  ctx: AppContext,
  repoId: number,
  patch: {
    description?: string
    isPrivate?: boolean
    defaultBranch?: string
    isArchived?: boolean
  },
): Promise<void> {
  const sets: string[] = ['updated_at = now()']
  const params: unknown[] = [repoId]
  const add = (col: string, v: unknown) => {
    params.push(v)
    sets.push(`${col} = $${params.length}`)
  }
  if (patch.description !== undefined) add('description', patch.description.trim().slice(0, 500))
  if (patch.isPrivate !== undefined) add('is_private', patch.isPrivate)
  if (patch.isArchived !== undefined) add('is_archived', patch.isArchived)
  if (patch.defaultBranch !== undefined) {
    if (!isSafeRefName(patch.defaultBranch)) throw validation('Invalid branch name')
    add('default_branch', patch.defaultBranch)
  }
  await ctx.db.query(`update repos set ${sets.join(', ')} where id = $1`, params)
}

export async function renameRepo(
  ctx: AppContext,
  repo: RepoWithOwner,
  newName: string,
): Promise<void> {
  const err = validateRepoName(newName)
  if (err) throw validation(err)
  if (newName === repo.name) return
  const dup = await getRepoByPath(ctx, repo.owner_name, newName)
  if (dup && dup.id !== repo.id) throw conflict('A repository with that name already exists')
  await rename(ctx.repoDir(repo.owner_name, repo.name), ctx.repoDir(repo.owner_name, newName))
  await ctx.db.query('update repos set name = $2, updated_at = now() where id = $1', [
    repo.id,
    newName,
  ])
}

export async function deleteRepo(ctx: AppContext, repo: RepoWithOwner): Promise<void> {
  await ctx.db.query('delete from repos where id = $1', [repo.id])
  await rm(ctx.repoDir(repo.owner_name, repo.name), { recursive: true, force: true })
}

export async function touchPushed(ctx: AppContext, repoId: number): Promise<void> {
  await ctx.db.query('update repos set pushed_at = now(), updated_at = now() where id = $1', [
    repoId,
  ])
}

/**
 * Effective permission of `user` on `repo`. Site admins and owners get admin; org owners admin,
 * org members write; collaborators as granted; everyone else read on public repos (anonymous only
 * when CAIRN_ALLOW_ANONYMOUS_READ is on).
 */
export async function repoPermission(
  ctx: AppContext,
  repo: RepoWithOwner,
  user: UserRow | null,
): Promise<Permission> {
  if (user?.is_admin) return 'admin'
  if (user && user.id === repo.owner_id) return 'admin'
  let perm: Permission = 'none'
  if (user) {
    if (repo.owner_kind === 'org') {
      const role = await ctx.db.one<{ role: string }>(
        'select role from org_members where org_id = $1 and user_id = $2',
        [repo.owner_id, user.id],
      )
      if (role?.role === 'owner') return 'admin'
      if (role?.role === 'member') perm = 'write'
    }
    const collab = await ctx.db.one<{ permission: Permission }>(
      'select permission from collaborators where repo_id = $1 and user_id = $2',
      [repo.id, user.id],
    )
    if (collab) perm = maxPerm(perm, collab.permission)
    if (!repo.is_private) perm = maxPerm(perm, 'read')
  } else if (!repo.is_private && ctx.config.allowAnonymousRead) {
    perm = 'read'
  }
  return perm
}

const PERM_RANK: Record<Permission, number> = { none: 0, read: 1, write: 2, admin: 3 }
export function maxPerm(a: Permission, b: Permission): Permission {
  return PERM_RANK[a] >= PERM_RANK[b] ? a : b
}
export function permAtLeast(p: Permission, min: Permission): boolean {
  return PERM_RANK[p] >= PERM_RANK[min]
}

/** Repos the viewer can see for a given owner. */
export async function listReposForOwner(
  ctx: AppContext,
  ownerId: number,
  viewer: UserRow | null,
): Promise<RepoWithOwner[]> {
  const rows = await ctx.db.many<RepoWithOwner>(
    `${REPO_SELECT} where r.owner_id = $1 order by coalesce(r.pushed_at, r.updated_at) desc`,
    [ownerId],
  )
  return filterVisible(ctx, rows, viewer)
}

export async function listVisibleRepos(
  ctx: AppContext,
  viewer: UserRow | null,
  limit = 200,
): Promise<RepoWithOwner[]> {
  if (viewer?.is_admin) {
    return ctx.db.many<RepoWithOwner>(
      `${REPO_SELECT} order by coalesce(r.pushed_at, r.updated_at) desc limit $1`,
      [limit],
    )
  }
  if (!viewer) {
    if (!ctx.config.allowAnonymousRead) return []
    return ctx.db.many<RepoWithOwner>(
      `${REPO_SELECT} where not r.is_private order by coalesce(r.pushed_at, r.updated_at) desc limit $1`,
      [limit],
    )
  }
  return ctx.db.many<RepoWithOwner>(
    `${REPO_SELECT}
     where not r.is_private
        or r.owner_id = $1
        or exists (select 1 from collaborators c where c.repo_id = r.id and c.user_id = $1)
        or exists (select 1 from org_members m where m.org_id = r.owner_id and m.user_id = $1)
     order by coalesce(r.pushed_at, r.updated_at) desc limit $2`,
    [viewer.id, limit],
  )
}

/** Repos where the user has at least write access (for dashboards). */
export async function listUserRepos(ctx: AppContext, userId: number): Promise<RepoWithOwner[]> {
  return ctx.db.many<RepoWithOwner>(
    `${REPO_SELECT}
     where r.owner_id = $1
        or exists (select 1 from collaborators c where c.repo_id = r.id and c.user_id = $1)
        or exists (select 1 from org_members m where m.org_id = r.owner_id and m.user_id = $1)
     order by coalesce(r.pushed_at, r.updated_at) desc limit 100`,
    [userId],
  )
}

async function filterVisible(
  ctx: AppContext,
  rows: RepoWithOwner[],
  viewer: UserRow | null,
): Promise<RepoWithOwner[]> {
  const out: RepoWithOwner[] = []
  for (const r of rows) {
    if ((await repoPermission(ctx, r, viewer)) !== 'none') out.push(r)
  }
  return out
}

export interface CollaboratorRow {
  user_id: number
  username: string
  permission: Permission
}

export async function listCollaborators(
  ctx: AppContext,
  repoId: number,
): Promise<CollaboratorRow[]> {
  return ctx.db.many<CollaboratorRow>(
    `select c.user_id, u.username, c.permission from collaborators c join users u on u.id = c.user_id
     where c.repo_id = $1 order by u.username`,
    [repoId],
  )
}

export async function setCollaborator(
  ctx: AppContext,
  repoId: number,
  userId: number,
  permission: Permission,
): Promise<void> {
  if (!['read', 'write', 'admin'].includes(permission)) throw validation('Invalid permission')
  await ctx.db.query(
    `insert into collaborators (repo_id, user_id, permission) values ($1,$2,$3)
     on conflict (repo_id, user_id) do update set permission = excluded.permission`,
    [repoId, userId, permission],
  )
}

export async function removeCollaborator(
  ctx: AppContext,
  repoId: number,
  userId: number,
): Promise<void> {
  await ctx.db.query('delete from collaborators where repo_id = $1 and user_id = $2', [
    repoId,
    userId,
  ])
}

export async function countRepos(ctx: AppContext): Promise<number> {
  const r = await ctx.db.one<{ n: number }>('select count(*)::int as n from repos')
  return r?.n ?? 0
}
