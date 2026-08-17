import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response'
import { Hono } from 'hono'
import { GitRepo } from '../git/repo.ts'
import { type GitService, serveInfoRefs, serveRpc } from '../git/smart-http.ts'
import type { Ctx, Env } from '../http.ts'
import { sha256Hex, tokenKind } from '../lib/crypto.ts'
import { getRepoByPath, permAtLeast, repoPermission, touchPushed } from '../services/repos.ts'
import { authenticateAccessToken } from '../services/tokens.ts'
import type { Permission, RepoWithOwner, UserRow } from '../services/types.ts'
import { authenticatePassword } from '../services/users.ts'

/**
 * Git smart-HTTP transport. Mounted at /:owner/:repo(.git)?/{info/refs,git-upload-pack,git-receive-pack}.
 * Authentication is HTTP Basic with a password or personal access token (username may be
 * anything when a token is used), or a job token issued to a runner for the job's repository.
 */
export const gitRoutes = new Hono<Env>()

interface GitAuth {
  user: UserRow | null
  /** Set when a CI job token authenticated the request (read-only on its own repo). */
  jobRepoId: number | null
}

async function gitAuthenticate(c: Ctx): Promise<GitAuth> {
  const ctx = c.get('ctx')
  const existing = c.get('user')
  if (existing) return { user: existing, jobRepoId: null }
  const header = c.req.header('authorization')
  if (!header) return { user: null, jobRepoId: null }
  const [scheme, value] = header.split(/\s+/, 2)
  if (!scheme || !value) return { user: null, jobRepoId: null }
  let username = ''
  let secret = ''
  if (scheme.toLowerCase() === 'basic') {
    const decoded = Buffer.from(value, 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    username = idx >= 0 ? decoded.slice(0, idx) : decoded
    secret = idx >= 0 ? decoded.slice(idx + 1) : ''
  } else if (scheme.toLowerCase() === 'bearer') {
    secret = value
  }
  if (!secret) return { user: null, jobRepoId: null }
  const kind = tokenKind(secret)
  if (kind === 'pat') {
    const user = await authenticateAccessToken(ctx, secret)
    if (
      user &&
      username &&
      username !== 'x-access-token' &&
      username.toLowerCase() !== user.username
    )
      return { user: null, jobRepoId: null }
    return { user, jobRepoId: null }
  }
  if (kind === 'job') {
    const row = await ctx.db.one<{ repo_id: number }>(
      "select repo_id from jobs where job_token_hash = $1 and status = 'in_progress'",
      [sha256Hex(secret)],
    )
    return { user: null, jobRepoId: row?.repo_id ?? null }
  }
  if (username) return { user: await authenticatePassword(ctx, username, secret), jobRepoId: null }
  return { user: null, jobRepoId: null }
}

function unauthorizedResponse(c: Ctx): Response {
  return c.body('Authentication required', 401, {
    'WWW-Authenticate': 'Basic realm="Cairn", charset="UTF-8"',
    'Content-Type': 'text/plain',
  })
}

async function resolveAccess(
  c: Ctx,
  need: Permission,
): Promise<{ repo: RepoWithOwner; user: UserRow | null } | Response> {
  const ctx = c.get('ctx')
  let name = c.req.param('repo') ?? ''
  if (name.endsWith('.git')) name = name.slice(0, -4)
  const repo = await getRepoByPath(ctx, c.req.param('owner') ?? '', name)
  const auth = await gitAuthenticate(c)
  if (!repo) {
    // Don't leak existence to unauthenticated clients.
    if (!auth.user && auth.jobRepoId === null) return unauthorizedResponse(c)
    return c.text('Repository not found', 404)
  }
  if (auth.jobRepoId !== null && need === 'read') {
    if (auth.jobRepoId === repo.id) return { repo, user: null }
    return c.text('Forbidden', 403)
  }
  const perm = await repoPermission(ctx, repo, auth.user)
  if (!permAtLeast(perm, need)) {
    if (!auth.user) return unauthorizedResponse(c)
    return c.text(
      need === 'write' ? 'Write access required' : 'Repository not found',
      need === 'write' ? 403 : 404,
    )
  }
  return { repo, user: auth.user }
}

gitRoutes.get('/info/refs', async (c) => {
  const ctx = c.get('ctx')
  const service = c.req.query('service') as GitService | undefined
  if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
    return c.text(
      'Dumb HTTP protocol is not supported; use a git client that supports smart HTTP',
      403,
    )
  }
  const access = await resolveAccess(c, service === 'git-receive-pack' ? 'write' : 'read')
  if (access instanceof Response) return access
  const repoPath = ctx.repoDir(access.repo.owner_name, access.repo.name)
  await serveInfoRefs(c.env.incoming, c.env.outgoing, repoPath, service)
  return RESPONSE_ALREADY_SENT
})

gitRoutes.post('/git-upload-pack', async (c) => {
  const ctx = c.get('ctx')
  const access = await resolveAccess(c, 'read')
  if (access instanceof Response) return access
  const repoPath = ctx.repoDir(access.repo.owner_name, access.repo.name)
  await serveRpc(c.env.incoming, c.env.outgoing, repoPath, 'git-upload-pack')
  return RESPONSE_ALREADY_SENT
})

gitRoutes.post('/git-receive-pack', async (c) => {
  const ctx = c.get('ctx')
  const access = await resolveAccess(c, 'write')
  if (access instanceof Response) return access
  const { repo, user } = access
  if (repo.is_archived) return c.text('Repository is archived (read-only)', 403)
  const git = ctx.gitRepo(repo)
  const before = await git.refMap()
  const wasEmpty = before.size === 0
  await serveRpc(
    c.env.incoming,
    c.env.outgoing,
    git.path,
    'git-receive-pack',
    {
      GIT_COMMITTER_NAME: user?.username ?? 'cairn',
      GIT_COMMITTER_EMAIL: user?.email ?? 'cairn@localhost',
    },
    async (code) => {
      if (code !== 0) return
      try {
        const after = await git.refMap()
        const updates = GitRepo.diffRefMaps(before, after)
        if (updates.length === 0) return
        // First push to an empty repo: make the pushed branch the default if the configured one wasn't pushed.
        if (wasEmpty && !after.has(`refs/heads/${repo.default_branch}`)) {
          const firstBranch = updates.find((u) => u.ref.startsWith('refs/heads/'))
          if (firstBranch) {
            const branch = firstBranch.ref.slice('refs/heads/'.length)
            await git.setHeadBranch(branch)
            await ctx.db.query('update repos set default_branch = $2 where id = $1', [
              repo.id,
              branch,
            ])
            repo.default_branch = branch
          }
        }
        await touchPushed(ctx, repo.id)
        await ctx.events.emitAsync('refs:updated', { repo, updates, actor: user, source: 'push' })
      } catch (err) {
        ctx.log.error('post-receive processing failed', { repo: repo.full_name, err })
      }
    },
  )
  return RESPONSE_ALREADY_SENT
})
