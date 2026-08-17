import type { AppContext } from '../context.ts'
import { type Commit, isSafeRefName, type RefUpdate, ZERO_SHA } from '../git/repo.ts'
import { conflict, notFound, validation } from '../lib/errors.ts'
import { addIssueEvent, attachLabels, insertIssue, setIssueState } from './issues.ts'
import type { IssueRow, PullWithIssue, RepoWithOwner, UserRow } from './types.ts'

const PULL_SELECT = `select i.*, a.username as author_name, p.base_branch, p.head_branch, p.head_sha, p.base_sha,
    p.merged_at, p.merged_by, p.merge_commit_sha, p.merge_method, mb.username as merged_by_name
  from issues i join pull_requests p on p.issue_id = i.id
  left join users a on a.id = i.author_id left join users mb on mb.id = p.merged_by`

export async function getPull(
  ctx: AppContext,
  repoId: number,
  number: number,
): Promise<PullWithIssue | null> {
  const row = await ctx.db.one<PullWithIssue>(
    `${PULL_SELECT} where i.repo_id = $1 and i.number = $2 and i.kind = 'pull'`,
    [repoId, number],
  )
  if (!row) return null
  return (await attachLabels(ctx, [row]))[0] ?? null
}

export async function getPullByIssueId(
  ctx: AppContext,
  issueId: number,
): Promise<PullWithIssue | null> {
  const row = await ctx.db.one<PullWithIssue>(`${PULL_SELECT} where i.id = $1`, [issueId])
  if (!row) return null
  return (await attachLabels(ctx, [row]))[0] ?? null
}

export async function listOpenPullsForHead(
  ctx: AppContext,
  repoId: number,
  headBranch: string,
): Promise<PullWithIssue[]> {
  const rows = await ctx.db.many<PullWithIssue>(
    `${PULL_SELECT} where i.repo_id = $1 and p.head_branch = $2 and i.state = 'open'`,
    [repoId, headBranch],
  )
  return attachLabels(ctx, rows)
}

export async function listOpenPullsForBase(
  ctx: AppContext,
  repoId: number,
  baseBranch: string,
): Promise<PullWithIssue[]> {
  const rows = await ctx.db.many<PullWithIssue>(
    `${PULL_SELECT} where i.repo_id = $1 and p.base_branch = $2 and i.state = 'open'`,
    [repoId, baseBranch],
  )
  return attachLabels(ctx, rows)
}

export async function findOpenPull(
  ctx: AppContext,
  repoId: number,
  base: string,
  head: string,
): Promise<PullWithIssue | null> {
  const row = await ctx.db.one<PullWithIssue>(
    `${PULL_SELECT} where i.repo_id = $1 and p.base_branch = $2 and p.head_branch = $3 and i.state = 'open'`,
    [repoId, base, head],
  )
  return row
}

export interface CreatePullInput {
  title: string
  body?: string
  base: string
  head: string
  author: UserRow
}

export async function createPull(
  ctx: AppContext,
  repo: RepoWithOwner,
  input: CreatePullInput,
): Promise<PullWithIssue> {
  if (!isSafeRefName(input.base) || !isSafeRefName(input.head))
    throw validation('Invalid branch name')
  if (input.base === input.head) throw validation('Base and head branches must differ')
  const git = ctx.gitRepo(repo)
  const baseSha = await git.resolve(`refs/heads/${input.base}`)
  const headSha = await git.resolve(`refs/heads/${input.head}`)
  if (!baseSha) throw validation(`Base branch "${input.base}" does not exist`)
  if (!headSha) throw validation(`Head branch "${input.head}" does not exist`)
  if (await findOpenPull(ctx, repo.id, input.base, input.head))
    throw conflict('An open pull request already exists for these branches')
  const { ahead } = await git.aheadBehind(baseSha, headSha)
  if (ahead === 0)
    throw validation(
      `There isn't anything to compare — ${input.head} has no commits ahead of ${input.base}`,
    )
  const issue = await ctx.db.tx(async (tx) => {
    const issue = await insertIssue(tx, repo.id, {
      title: input.title,
      body: input.body,
      authorId: input.author.id,
      kind: 'pull',
    })
    await tx.query(
      `insert into pull_requests (issue_id, repo_id, base_branch, head_branch, head_sha, base_sha) values ($1,$2,$3,$4,$5,$6)`,
      [issue.id, repo.id, input.base, input.head, headSha, baseSha],
    )
    return issue
  })
  const pr = (await getPull(ctx, repo.id, issue.number)) as PullWithIssue
  await ctx.events.emitAsync('pull:updated', {
    repo,
    number: pr.number,
    action: 'opened',
    actor: input.author,
  })
  return pr
}

export interface PullCompare {
  baseSha: string
  headSha: string
  mergeBase: string | null
  ahead: number
  behind: number
  commits: Commit[]
}

export async function comparePull(
  ctx: AppContext,
  repo: RepoWithOwner,
  pr: PullWithIssue,
): Promise<PullCompare | null> {
  const git = ctx.gitRepo(repo)
  // Merged/closed PRs freeze at their recorded shas so the diff stays meaningful after branch deletion.
  const headSha =
    pr.state === 'open' ? await git.resolve(`refs/heads/${pr.head_branch}`) : pr.head_sha
  const baseSha =
    pr.state === 'open'
      ? await git.resolve(`refs/heads/${pr.base_branch}`)
      : (pr.merge_commit_sha ?? pr.base_sha)
  if (!headSha || !baseSha) return null
  const mergeBase =
    pr.merged_at && pr.merge_commit_sha ? pr.base_sha : await git.mergeBase(baseSha, headSha)
  const { ahead, behind } = await git.aheadBehind(baseSha, headSha)
  const commits = pr.merged_at
    ? await git.log({ ref: headSha, range: `${pr.base_sha}..${headSha}`, limit: 250 })
    : await git.log({ ref: headSha, range: `${baseSha}..${headSha}`, limit: 250 })
  return { baseSha, headSha, mergeBase, ahead, behind, commits }
}

/** Refresh head/base shas of open PRs after refs moved; returns PR numbers whose head changed. */
export async function syncPullsAfterRefUpdates(
  ctx: AppContext,
  repo: RepoWithOwner,
  updates: RefUpdate[],
  actor: UserRow | null,
): Promise<{ synchronized: number[]; closed: number[] }> {
  const synchronized: number[] = []
  const closed: number[] = []
  for (const u of updates) {
    if (!u.ref.startsWith('refs/heads/')) continue
    const branch = u.ref.slice('refs/heads/'.length)
    if (u.newSha === ZERO_SHA) {
      // Head branch deleted → close its open PRs (like GitHub).
      for (const pr of await listOpenPullsForHead(ctx, repo.id, branch)) {
        await setIssueState(ctx, pr, 'closed', actor?.id ?? null)
        await addIssueEvent(ctx, pr.id, actor?.id ?? null, 'head_ref_deleted', { branch })
        closed.push(pr.number)
      }
      continue
    }
    for (const pr of await listOpenPullsForHead(ctx, repo.id, branch)) {
      if (pr.head_sha !== u.newSha) {
        await ctx.db.query('update pull_requests set head_sha = $2 where issue_id = $1', [
          pr.id,
          u.newSha,
        ])
        await ctx.db.query('update issues set updated_at = now() where id = $1', [pr.id])
        await addIssueEvent(ctx, pr.id, actor?.id ?? null, 'head_ref_force_pushed', {
          before: pr.head_sha,
          after: u.newSha,
          forced: false,
        })
        synchronized.push(pr.number)
      }
    }
    for (const pr of await listOpenPullsForBase(ctx, repo.id, branch)) {
      await ctx.db.query('update pull_requests set base_sha = $2 where issue_id = $1', [
        pr.id,
        u.newSha,
      ])
    }
  }
  return { synchronized, closed }
}

export type MergeMethod = 'merge' | 'squash'

export async function mergePull(
  ctx: AppContext,
  repo: RepoWithOwner,
  pr: PullWithIssue,
  user: UserRow,
  method: MergeMethod,
  messageOverride?: string,
): Promise<{ ok: true; sha: string } | { ok: false; reason: string; detail?: string }> {
  if (pr.state !== 'open') return { ok: false, reason: 'Pull request is not open' }
  const git = ctx.gitRepo(repo)
  const headSha = await git.resolve(`refs/heads/${pr.head_branch}`)
  if (!headSha) return { ok: false, reason: `Head branch ${pr.head_branch} no longer exists` }
  const baseShaBefore = await git.resolve(`refs/heads/${pr.base_branch}`)
  if (!baseShaBefore) return { ok: false, reason: `Base branch ${pr.base_branch} no longer exists` }
  const email = user.email ?? `${user.username}@users.noreply.cairn`
  const author = { name: user.display_name || user.username, email }
  const message =
    messageOverride?.trim() ||
    (method === 'squash'
      ? `${pr.title} (#${pr.number})${pr.body ? `\n\n${pr.body}` : ''}`
      : `Merge pull request #${pr.number} from ${pr.head_branch}\n\n${pr.title}`)
  const result = await git.merge({
    baseBranch: pr.base_branch,
    headSha,
    method,
    message,
    author,
    tmpDir: ctx.config.tmpDir,
  })
  if (!result.ok) {
    if (result.reason === 'conflict')
      return {
        ok: false,
        reason: 'This branch has conflicts that must be resolved',
        detail: result.detail,
      }
    if (result.reason === 'stale')
      return {
        ok: false,
        reason: 'The base branch moved while merging — try again',
        detail: result.detail,
      }
    return { ok: false, reason: 'Merge failed', detail: result.detail }
  }
  await ctx.db.tx(async (tx) => {
    await tx.query(
      `update pull_requests set merged_at = now(), merged_by = $2, merge_commit_sha = $3, merge_method = $4, head_sha = $5, base_sha = $6 where issue_id = $1`,
      [pr.id, user.id, result.sha, method, headSha, baseShaBefore],
    )
    await tx.query(
      `update issues set state = 'closed', closed_at = now(), closed_by = $2, updated_at = now() where id = $1`,
      [pr.id, user.id],
    )
    await tx.query(
      'insert into issue_events (issue_id, actor_id, kind, data) values ($1,$2,$3,$4)',
      [pr.id, user.id, 'merged', JSON.stringify({ sha: result.sha, method })],
    )
  })
  await ctx.events.emitAsync('refs:updated', {
    repo,
    updates: [{ ref: `refs/heads/${pr.base_branch}`, oldSha: baseShaBefore, newSha: result.sha }],
    actor: user,
    source: 'merge',
  })
  await ctx.events.emitAsync('pull:updated', {
    repo,
    number: pr.number,
    action: 'merged',
    actor: user,
  })
  return { ok: true, sha: result.sha }
}

export async function closePull(
  ctx: AppContext,
  repo: RepoWithOwner,
  pr: PullWithIssue,
  actor: UserRow,
): Promise<void> {
  await setIssueState(ctx, pr as IssueRow, 'closed', actor.id)
  await ctx.events.emitAsync('pull:updated', { repo, number: pr.number, action: 'closed', actor })
}

export async function reopenPull(
  ctx: AppContext,
  repo: RepoWithOwner,
  pr: PullWithIssue,
  actor: UserRow,
): Promise<void> {
  if (pr.merged_at) throw conflict('Merged pull requests cannot be reopened')
  const git = ctx.gitRepo(repo)
  const headSha = await git.resolve(`refs/heads/${pr.head_branch}`)
  if (!headSha) throw notFound(`Head branch ${pr.head_branch} no longer exists`)
  await ctx.db.query('update pull_requests set head_sha = $2 where issue_id = $1', [pr.id, headSha])
  await setIssueState(ctx, pr as IssueRow, 'open', actor.id)
  await ctx.events.emitAsync('pull:updated', { repo, number: pr.number, action: 'reopened', actor })
}
