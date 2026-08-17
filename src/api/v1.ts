import type { MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { withRepo } from '../auth/middleware.ts'
import { readJobLog } from '../ci/logs.ts'
import { cancelRun, getJob, getRun, listJobs, listRuns, rerun } from '../ci/runs.ts'
import { dispatchWorkflow } from '../ci/trigger.ts'
import type { Ctx, Env } from '../http.ts'
import { badRequest, forbidden, notFound, unauthorized } from '../lib/errors.ts'
import {
  addComment,
  createIssue,
  getIssue,
  listIssues,
  listTimeline,
  setIssueState,
  updateIssue,
} from '../services/issues.ts'
import { getOrg, orgRole } from '../services/orgs.ts'
import { comparePull, createPull, getPull, mergePull } from '../services/pulls.ts'
import {
  createRepo,
  deleteRepo,
  listUserRepos,
  permAtLeast,
  updateRepo,
} from '../services/repos.ts'
import { createRegistrationToken, listRunners, listRunnersForRepo } from '../services/runners.ts'
import type {
  IssueWithAuthor,
  JobRow,
  PullWithIssue,
  RepoWithOwner,
  RunnerRow,
  UserRow,
  WorkflowRunRow,
} from '../services/types.ts'
import { createUser, publicUser } from '../services/users.ts'

export const apiV1 = new Hono<Env>()

/** Cookie sessions may only read; writes need a token so cross-site forms can't drive the API. */
const apiGuard: MiddlewareHandler<Env> = async (c, next) => {
  if (c.req.method !== 'GET' && c.get('authMethod') === 'session')
    throw unauthorized('Use a personal access token for write requests')
  await next()
}
apiV1.use('*', apiGuard)

const requireApiUser: MiddlewareHandler<Env> = async (c, next) => {
  if (!c.get('user'))
    throw unauthorized(
      'Authentication required: send Authorization: Bearer <personal access token>',
    )
  await next()
}

const userJson = (u: UserRow | null) =>
  u
    ? {
        id: u.id,
        login: u.username,
        type: u.kind === 'org' ? 'Organization' : 'User',
        name: u.display_name,
        email: u.email,
        site_admin: u.is_admin,
        created_at: u.created_at,
      }
    : null

function repoJson(c: Ctx, r: RepoWithOwner) {
  const base = c.get('ctx').config.baseUrl
  return {
    id: r.id,
    name: r.name,
    full_name: r.full_name,
    owner: {
      login: r.owner_name,
      type: r.owner_kind === 'org' ? 'Organization' : 'User',
      id: r.owner_id,
    },
    description: r.description,
    private: r.is_private,
    archived: r.is_archived,
    default_branch: r.default_branch,
    html_url: `${base}/${r.full_name}`,
    clone_url: `${base}/${r.full_name}.git`,
    created_at: r.created_at,
    updated_at: r.updated_at,
    pushed_at: r.pushed_at,
  }
}

function issueJson(c: Ctx, repo: RepoWithOwner, i: IssueWithAuthor) {
  const base = c.get('ctx').config.baseUrl
  return {
    id: i.id,
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    user: i.author_name ? { login: i.author_name } : null,
    labels: i.labels.map((l) => ({
      id: l.id,
      name: l.name,
      color: l.color.replace('#', ''),
      description: l.description,
    })),
    comments: i.comment_count,
    created_at: i.created_at,
    updated_at: i.updated_at,
    closed_at: i.closed_at,
    html_url: `${base}/${repo.full_name}/${i.kind === 'pull' ? 'pulls' : 'issues'}/${i.number}`,
    pull_request:
      i.kind === 'pull'
        ? { url: `${base}/api/v1/repos/${repo.full_name}/pulls/${i.number}` }
        : undefined,
  }
}

function pullJson(c: Ctx, repo: RepoWithOwner, p: PullWithIssue) {
  return {
    ...issueJson(c, repo, p),
    merged: !!p.merged_at,
    merged_at: p.merged_at,
    merged_by: p.merged_by_name ? { login: p.merged_by_name } : null,
    merge_commit_sha: p.merge_commit_sha,
    base: { ref: p.base_branch, sha: p.base_sha },
    head: { ref: p.head_branch, sha: p.head_sha },
  }
}

function runJson(c: Ctx, repo: RepoWithOwner, r: WorkflowRunRow) {
  const base = c.get('ctx').config.baseUrl
  return {
    id: r.id,
    run_number: r.number,
    name: r.workflow_name,
    path: r.workflow_path,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    head_branch: r.head_branch,
    head_sha: r.sha,
    ref: r.ref,
    actor: r.actor_name ? { login: r.actor_name } : null,
    pull_number: r.pull_number,
    created_at: r.created_at,
    started_at: r.started_at,
    completed_at: r.completed_at,
    html_url: `${base}/${repo.full_name}/actions/runs/${r.number}`,
  }
}

function jobJson(j: JobRow) {
  return {
    id: j.id,
    run_id: j.run_id,
    name: j.name,
    key: j.key,
    status: j.status,
    conclusion: j.conclusion,
    labels: j.runs_on,
    needs: j.needs,
    runner_name: j.runner_name ?? null,
    steps: j.step_results,
    started_at: j.started_at,
    completed_at: j.completed_at,
  }
}

const runnerJson = (r: RunnerRow) => ({
  id: r.id,
  name: r.name,
  status: r.status,
  labels: r.labels,
  scope: r.scope_kind,
  os: r.os,
  arch: r.arch,
  version: r.version,
  last_seen_at: r.last_seen_at,
})

apiV1.get('/', (c) =>
  c.json({
    name: 'Cairn API',
    version: 'v1',
    docs: `${c.get('ctx').config.baseUrl}/docs/api`,
    authentication: 'Authorization: Bearer <personal access token>  (or Basic user:token)',
  }),
)

apiV1.get('/user', requireApiUser, (c) => c.json(userJson(c.get('user'))))
apiV1.get('/user/repos', requireApiUser, async (c) =>
  c.json((await listUserRepos(c.get('ctx'), c.get('user')!.id)).map((r) => repoJson(c, r))),
)

async function createRepoFromBody(c: Ctx, ownerId: number) {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  if (!body.name) throw badRequest('name is required')
  const repo = await createRepo(ctx, {
    ownerId,
    name: String(body.name),
    description: body.description ? String(body.description) : '',
    isPrivate: body.private === undefined ? true : !!body.private,
    defaultBranch: body.default_branch ? String(body.default_branch) : 'main',
    initReadme: !!body.auto_init,
    creator: {
      name: user.display_name || user.username,
      email: user.email ?? `${user.username}@users.noreply.cairn`,
    },
  })
  const { seedDefaultLabels } = await import('../services/issues.ts')
  await seedDefaultLabels(ctx, repo.id)
  return c.json(repoJson(c, repo), 201)
}

apiV1.post('/user/repos', requireApiUser, (c) => createRepoFromBody(c, c.get('user')!.id))

apiV1.post('/orgs/:org/repos', requireApiUser, async (c) => {
  const ctx = c.get('ctx')
  const org = await getOrg(ctx, c.req.param('org'))
  if (!org) throw notFound('Organization not found')
  const role = await orgRole(ctx, org.id, c.get('user')!.id)
  if (!role && !c.get('user')!.is_admin) throw forbidden('Not a member of this organization')
  return createRepoFromBody(c, org.id)
})

apiV1.post('/orgs/:org/actions/runners/registration-token', requireApiUser, async (c) => {
  const ctx = c.get('ctx')
  const org = await getOrg(ctx, c.req.param('org'))
  if (!org) throw notFound('Organization not found')
  const role = await orgRole(ctx, org.id, c.get('user')!.id)
  if (role !== 'owner' && !c.get('user')!.is_admin) throw forbidden('Organization owner required')
  const reg = await createRegistrationToken(ctx, { kind: 'owner', id: org.id }, c.get('user')!.id)
  return c.json({ token: reg.token, expires_at: reg.expiresAt }, 201)
})

apiV1.get('/orgs/:org/actions/runners', requireApiUser, async (c) => {
  const ctx = c.get('ctx')
  const org = await getOrg(ctx, c.req.param('org'))
  if (!org) throw notFound('Organization not found')
  const role = await orgRole(ctx, org.id, c.get('user')!.id)
  if (!role && !c.get('user')!.is_admin) throw forbidden()
  return c.json((await listRunners(ctx, { kind: 'owner', id: org.id })).map(runnerJson))
})

apiV1.post('/user/actions/runners/registration-token', requireApiUser, async (c) => {
  const reg = await createRegistrationToken(
    c.get('ctx'),
    { kind: 'owner', id: c.get('user')!.id },
    c.get('user')!.id,
  )
  return c.json({ token: reg.token, expires_at: reg.expiresAt }, 201)
})

// ---- admin ----
const requireApiAdmin: MiddlewareHandler<Env> = async (c, next) => {
  if (!c.get('user')) throw unauthorized()
  if (!c.get('user')!.is_admin) throw forbidden('Administrator required')
  await next()
}
apiV1.post('/admin/runners/registration-token', requireApiAdmin, async (c) => {
  const reg = await createRegistrationToken(
    c.get('ctx'),
    { kind: 'site', id: null },
    c.get('user')!.id,
  )
  return c.json({ token: reg.token, expires_at: reg.expiresAt }, 201)
})
apiV1.post('/admin/users', requireApiAdmin, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const u = await createUser(c.get('ctx'), {
    username: String(body.login ?? body.username ?? ''),
    email: body.email ? String(body.email) : null,
    password: body.password ? String(body.password) : null,
    isAdmin: !!body.site_admin,
  })
  return c.json(userJson(u), 201)
})

// ---- repositories ----
const repos = new Hono<Env>()
repos.use('*', withRepo('read'))

const needWrite: MiddlewareHandler<Env> = async (c, next) => {
  if (!c.get('user')) throw unauthorized()
  if (!permAtLeast(c.get('perm'), 'write')) throw forbidden('Write access required')
  await next()
}
const needAdmin: MiddlewareHandler<Env> = async (c, next) => {
  if (!c.get('user')) throw unauthorized()
  if (!permAtLeast(c.get('perm'), 'admin')) throw forbidden('Admin access required')
  await next()
}

repos.get('/', (c) =>
  c.json({
    ...repoJson(c, c.get('repo')),
    permissions: {
      admin: c.get('perm') === 'admin',
      push: permAtLeast(c.get('perm'), 'write'),
      pull: true,
    },
  }),
)

repos.patch('/', needAdmin, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  await updateRepo(ctx, repo.id, {
    description: body.description !== undefined ? String(body.description) : undefined,
    isPrivate: body.private !== undefined ? !!body.private : undefined,
    defaultBranch: body.default_branch !== undefined ? String(body.default_branch) : undefined,
    isArchived: body.archived !== undefined ? !!body.archived : undefined,
  })
  const { getRepoById } = await import('../services/repos.ts')
  return c.json(repoJson(c, (await getRepoById(ctx, repo.id)) as RepoWithOwner))
})

repos.delete('/', needAdmin, async (c) => {
  await deleteRepo(c.get('ctx'), c.get('repo'))
  return c.body(null, 204)
})

repos.get('/branches', async (c) => {
  const git = c.get('ctx').gitRepo(c.get('repo'))
  const branches = await git.listBranches()
  return c.json(
    branches.map((b) => ({
      name: b.name,
      commit: { sha: b.sha, message: b.subject, date: b.date },
      default: b.name === c.get('repo').default_branch,
    })),
  )
})

repos.get('/tags', async (c) => {
  const git = c.get('ctx').gitRepo(c.get('repo'))
  return c.json((await git.listTags()).map((t) => ({ name: t.name, commit: { sha: t.sha } })))
})

repos.get('/commits', async (c) => {
  const repo = c.get('repo')
  const git = c.get('ctx').gitRepo(repo)
  const sha = c.req.query('sha') || repo.default_branch
  const perPage = Math.min(Number(c.req.query('per_page') ?? 30) || 30, 100)
  const pageNo = Math.max(1, Number(c.req.query('page') ?? 1) || 1)
  const commits = await git.log({
    ref: sha,
    limit: perPage,
    skip: (pageNo - 1) * perPage,
    path: c.req.query('path') || undefined,
  })
  return c.json(
    commits.map((cm) => ({
      sha: cm.sha,
      parents: cm.parents.map((p) => ({ sha: p })),
      commit: {
        message: cm.body ? `${cm.subject}\n\n${cm.body}` : cm.subject,
        author: { name: cm.authorName, email: cm.authorEmail, date: cm.authorDate },
        committer: { name: cm.committerName, email: cm.committerEmail, date: cm.committerDate },
      },
    })),
  )
})

repos.get('/commits/:sha', async (c) => {
  const git = c.get('ctx').gitRepo(c.get('repo'))
  const cm = await git.getCommit(c.req.param('sha'))
  if (!cm) throw notFound('Commit not found')
  const { parseUnifiedDiff } = await import('../git/diff.ts')
  const files = parseUnifiedDiff(await git.commitDiff(cm.sha))
  return c.json({
    sha: cm.sha,
    parents: cm.parents.map((p) => ({ sha: p })),
    commit: {
      message: cm.body ? `${cm.subject}\n\n${cm.body}` : cm.subject,
      author: { name: cm.authorName, email: cm.authorEmail, date: cm.authorDate },
    },
    files: files.map((f) => ({
      filename: f.newPath,
      previous_filename: f.status === 'renamed' ? f.oldPath : undefined,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
    })),
  })
})

repos.get('/contents/*', async (c) => {
  const repo = c.get('repo')
  const git = c.get('ctx').gitRepo(repo)
  const parts = c.req.path.split('/').filter(Boolean)
  const filePath = parts.slice(parts.indexOf('contents') + 1).join('/')
  const ref = c.req.query('ref') || repo.default_branch
  const sha = await git.resolve(ref)
  if (!sha) throw notFound('Ref not found')
  const type = await git.objectType(sha, filePath)
  if (type === 'tree') {
    const entries = await git.lsTree(sha, filePath)
    return c.json(
      entries.map((e) => ({
        name: e.name,
        path: e.path,
        type: e.type === 'tree' ? 'dir' : 'file',
        sha: e.sha,
        size: e.size,
      })),
    )
  }
  if (type === 'blob') {
    const buf = await git.readBlob(sha, filePath, 10 * 1024 * 1024)
    if (!buf) throw notFound()
    return c.json({
      name: filePath.split('/').pop(),
      path: filePath,
      type: 'file',
      size: buf.length,
      encoding: 'base64',
      content: buf.toString('base64'),
    })
  }
  throw notFound('Path not found')
})

repos.get('/issues', async (c) => {
  const repo = c.get('repo')
  const { items } = await listIssues(c.get('ctx'), repo.id, {
    kind: 'issue',
    state: (c.req.query('state') as 'open' | 'closed' | 'all') || 'open',
    label: c.req.query('labels') || undefined,
    page: Number(c.req.query('page') ?? 1) || 1,
    perPage: Number(c.req.query('per_page') ?? 30) || 30,
  })
  return c.json(items.map((i) => issueJson(c, repo, i)))
})

repos.post('/issues', async (c) => {
  if (!c.get('user')) throw unauthorized()
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const issue = await createIssue(ctx, repo.id, {
    title: String(body.title ?? ''),
    body: body.body ? String(body.body) : '',
    authorId: c.get('user')!.id,
  })
  return c.json(
    issueJson(c, repo, (await getIssue(ctx, repo.id, issue.number)) as IssueWithAuthor),
    201,
  )
})

repos.get('/issues/:number{[0-9]+}', async (c) => {
  const issue = await getIssue(c.get('ctx'), c.get('repo').id, Number(c.req.param('number')))
  if (!issue) throw notFound('Issue not found')
  return c.json(issueJson(c, c.get('repo'), issue))
})

repos.patch('/issues/:number{[0-9]+}', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const user = c.get('user')
  if (!user) throw unauthorized()
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!issue) throw notFound('Issue not found')
  if (!permAtLeast(c.get('perm'), 'write') && issue.author_id !== user.id) throw forbidden()
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  if (body.title !== undefined || body.body !== undefined)
    await updateIssue(ctx, issue.id, {
      title: body.title as string | undefined,
      body: body.body as string | undefined,
    })
  if (body.state === 'open' || body.state === 'closed') {
    if (issue.kind === 'pull') {
      const { closePull, reopenPull } = await import('../services/pulls.ts')
      const pr = (await getPull(ctx, repo.id, issue.number)) as PullWithIssue
      if (body.state === 'closed') await closePull(ctx, repo, pr, user)
      else await reopenPull(ctx, repo, pr, user)
    } else await setIssueState(ctx, issue, body.state, user.id)
  }
  return c.json(issueJson(c, repo, (await getIssue(ctx, repo.id, issue.number)) as IssueWithAuthor))
})

repos.get('/issues/:number{[0-9]+}/comments', async (c) => {
  const ctx = c.get('ctx')
  const issue = await getIssue(ctx, c.get('repo').id, Number(c.req.param('number')))
  if (!issue) throw notFound('Issue not found')
  const items = await listTimeline(ctx, issue.id)
  return c.json(
    items
      .filter((i) => i.type === 'comment')
      .map((i) =>
        i.type === 'comment'
          ? {
              id: i.comment.id,
              body: i.comment.body,
              user: { login: i.comment.author_name },
              created_at: i.comment.created_at,
              updated_at: i.comment.updated_at,
            }
          : null,
      ),
  )
})

repos.post('/issues/:number{[0-9]+}/comments', async (c) => {
  if (!c.get('user')) throw unauthorized()
  const ctx = c.get('ctx')
  const issue = await getIssue(ctx, c.get('repo').id, Number(c.req.param('number')))
  if (!issue) throw notFound('Issue not found')
  const body = (await c.req.json().catch(() => ({}))) as { body?: string }
  const cm = await addComment(ctx, issue.id, c.get('user')!.id, String(body.body ?? ''))
  return c.json({ id: cm.id, body: cm.body, created_at: cm.created_at }, 201)
})

repos.get('/pulls', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const { items } = await listIssues(ctx, repo.id, {
    kind: 'pull',
    state: (c.req.query('state') as 'open' | 'closed' | 'all') || 'open',
    page: Number(c.req.query('page') ?? 1) || 1,
    perPage: Number(c.req.query('per_page') ?? 30) || 30,
  })
  const out = []
  for (const i of items)
    out.push(pullJson(c, repo, (await getPull(ctx, repo.id, i.number)) as PullWithIssue))
  return c.json(out)
})

repos.post('/pulls', needWrite, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const pr = await createPull(ctx, repo, {
    title: String(body.title ?? ''),
    body: body.body ? String(body.body) : '',
    base: String(body.base ?? repo.default_branch),
    head: String(body.head ?? ''),
    author: c.get('user')!,
  })
  return c.json(pullJson(c, repo, pr), 201)
})

repos.get('/pulls/:number{[0-9]+}', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const pr = await getPull(ctx, repo.id, Number(c.req.param('number')))
  if (!pr) throw notFound('Pull request not found')
  const cmp = await comparePull(ctx, repo, pr)
  return c.json({
    ...pullJson(c, repo, pr),
    commits: cmp?.commits.length ?? 0,
    ahead: cmp?.ahead,
    behind: cmp?.behind,
  })
})

repos.post('/pulls/:number{[0-9]+}/merge', needWrite, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const pr = await getPull(ctx, repo.id, Number(c.req.param('number')))
  if (!pr) throw notFound('Pull request not found')
  const body = (await c.req.json().catch(() => ({}))) as {
    merge_method?: string
    commit_message?: string
  }
  const result = await mergePull(
    ctx,
    repo,
    pr,
    c.get('user')!,
    body.merge_method === 'squash' ? 'squash' : 'merge',
    body.commit_message,
  )
  if (!result.ok) return c.json({ merged: false, message: result.reason }, 405)
  return c.json({ merged: true, sha: result.sha, message: 'Pull Request successfully merged' })
})

repos.get('/actions/runs', async (c) => {
  const repo = c.get('repo')
  const { items, total } = await listRuns(c.get('ctx'), repo.id, {
    branch: c.req.query('branch') || undefined,
    event: c.req.query('event') || undefined,
    status: c.req.query('status') || undefined,
    workflowPath: c.req.query('workflow') || undefined,
    page: Number(c.req.query('page') ?? 1) || 1,
    perPage: Number(c.req.query('per_page') ?? 30) || 30,
  })
  return c.json({ total_count: total, workflow_runs: items.map((r) => runJson(c, repo, r)) })
})

repos.get('/actions/runs/:number{[0-9]+}', async (c) => {
  const run = await getRun(c.get('ctx'), c.get('repo').id, Number(c.req.param('number')))
  if (!run) throw notFound('Run not found')
  return c.json(runJson(c, c.get('repo'), run))
})

repos.get('/actions/runs/:number{[0-9]+}/jobs', async (c) => {
  const ctx = c.get('ctx')
  const run = await getRun(ctx, c.get('repo').id, Number(c.req.param('number')))
  if (!run) throw notFound('Run not found')
  const jobs = await listJobs(ctx, run.id)
  return c.json({ total_count: jobs.length, jobs: jobs.map(jobJson) })
})

repos.post('/actions/runs/:number{[0-9]+}/cancel', needWrite, async (c) => {
  const ctx = c.get('ctx')
  const run = await getRun(ctx, c.get('repo').id, Number(c.req.param('number')))
  if (!run) throw notFound('Run not found')
  await cancelRun(ctx, run)
  return c.body(null, 202)
})

repos.post('/actions/runs/:number{[0-9]+}/rerun', needWrite, async (c) => {
  const ctx = c.get('ctx')
  const run = await getRun(ctx, c.get('repo').id, Number(c.req.param('number')))
  if (!run) throw notFound('Run not found')
  const nr = await rerun(ctx, run, c.get('user'))
  return c.json(runJson(c, c.get('repo'), nr), 201)
})

repos.get('/actions/jobs/:id{[0-9]+}', async (c) => {
  const job = await getJob(c.get('ctx'), Number(c.req.param('id')))
  if (!job || job.repo_id !== c.get('repo').id) throw notFound('Job not found')
  return c.json(jobJson(job))
})

repos.get('/actions/jobs/:id{[0-9]+}/logs', async (c) => {
  const ctx = c.get('ctx')
  const job = await getJob(ctx, Number(c.req.param('id')))
  if (!job || job.repo_id !== c.get('repo').id) throw notFound('Job not found')
  return c.text(await readJobLog(ctx, job), 200, { 'content-type': 'text/plain; charset=utf-8' })
})

repos.post('/actions/workflows/:path{.+}/dispatches', needWrite, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = (await c.req.json().catch(() => ({}))) as {
    ref?: string
    inputs?: Record<string, string>
  }
  let wfPath = c.req.param('path')
  if (!wfPath.includes('/')) {
    // Accept a bare filename and look it up in the workflow directories.
    const git = ctx.gitRepo(repo)
    const sha = await git.resolve(body.ref ?? repo.default_branch)
    const { loadWorkflows } = await import('../ci/trigger.ts')
    const found = sha
      ? (await loadWorkflows(ctx, git, sha)).find((w) => w.path.endsWith(`/${wfPath}`))
      : undefined
    if (found) wfPath = found.path
  }
  const run = await dispatchWorkflow(
    ctx,
    repo,
    wfPath,
    body.ref ?? repo.default_branch,
    c.get('user')!,
    body.inputs ?? {},
  )
  return c.json(runJson(c, repo, run), 201)
})

repos.get('/actions/runners', async (c) =>
  c.json((await listRunnersForRepo(c.get('ctx'), c.get('repo'))).map(runnerJson)),
)

repos.post('/actions/runners/registration-token', needAdmin, async (c) => {
  const reg = await createRegistrationToken(
    c.get('ctx'),
    { kind: 'repo', id: c.get('repo').id },
    c.get('user')!.id,
  )
  return c.json({ token: reg.token, expires_at: reg.expiresAt }, 201)
})

apiV1.route('/repos/:owner/:repo', repos)

export { publicUser }
