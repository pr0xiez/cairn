import { Hono } from 'hono'
import { html } from 'hono/html'
import { assertPerm, requireUser, setFlash } from '../auth/middleware.ts'
import { latestRunsForSha } from '../ci/runs.ts'
import { diffStat, parseUnifiedDiff } from '../git/diff.ts'
import type { Ctx, Env } from '../http.ts'
import { HttpError, notFound } from '../lib/errors.ts'
import { listLabels, listTimeline } from '../services/issues.ts'
import { comparePull, createPull, getPull, mergePull } from '../services/pulls.ts'
import type { PullWithIssue } from '../services/types.ts'
import {
  avatar,
  csrfField,
  diffView,
  effectiveStatus,
  icons,
  shortSha,
  statusIcon,
  statusLabel,
  time,
  userLink,
} from './components.ts'
import { issueListPage, labelSidebar, md, timelineHtml } from './issues.ts'
import { repoBase as base, encRef, repoPage } from './repo-shared.ts'

export const pullsRoutes = new Hono<Env>()

pullsRoutes.get('/', (c) => issueListPage(c, 'pull'))

pullsRoutes.post('/', requireUser, async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  try {
    const pr = await createPull(ctx, repo, {
      title: String(body.title ?? ''),
      body: String(body.body ?? ''),
      base: String(body.base ?? ''),
      head: String(body.head ?? ''),
      author: c.get('user')!,
    })
    return c.redirect(`${base(repo)}/pulls/${pr.number}`)
  } catch (err) {
    if (err instanceof HttpError) {
      setFlash(c, 'error', err.message)
      return c.redirect(
        `${base(repo)}/compare/${encodeURIComponent(String(body.base ?? ''))}...${encodeURIComponent(String(body.head ?? ''))}`,
      )
    }
    throw err
  }
})

async function loadPr(c: Ctx): Promise<PullWithIssue> {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const pr = await getPull(ctx, repo.id, Number(c.req.param('number')))
  if (!pr) throw notFound('Pull request not found')
  return pr
}

function prState(pr: PullWithIssue) {
  if (pr.merged_at) return { cls: 'merged', label: 'Merged', icon: icons.merge }
  if (pr.state === 'open') return { cls: 'open', label: 'Open', icon: icons.pull }
  return { cls: 'closed', label: 'Closed', icon: icons.pull }
}

async function prHeader(
  c: Ctx,
  pr: PullWithIssue,
  tab: 'conversation' | 'commits' | 'files',
  counts: { commits: number; files: number },
) {
  const repo = c.get('repo')
  const b = base(repo)
  const url = `${b}/pulls/${pr.number}`
  const st = prState(pr)
  const user = c.get('user')
  const canEdit = !!user && (c.get('perm') !== 'read' || user.id === pr.author_id)
  return html`<div class="issue-head">
    <div class="flex"><h1 class="grow">${pr.title} <span class="num">#${pr.number}</span></h1>${canEdit && !repo.is_archived ? html`<a class="btn sm" href="${b}/issues/${pr.number}/edit">Edit</a>` : ''}</div>
    <div class="meta"><span class="state ${st.cls}">${st.icon} ${st.label}</span>
      <span>${userLink(pr.author_name)} ${pr.merged_at ? html`merged ${counts.commits} commit${counts.commits === 1 ? '' : 's'} into` : 'wants to merge'} <code>${pr.base_branch}</code> from <code>${pr.head_branch}</code> ${time(pr.merged_at ?? pr.created_at)}</span></div>
  </div>
  <div class="pr-tabs">
    <a class="${tab === 'conversation' ? 'active' : ''}" href="${url}">Conversation <span class="counter">${pr.comment_count}</span></a>
    <a class="${tab === 'commits' ? 'active' : ''}" href="${url}/commits">Commits <span class="counter">${counts.commits}</span></a>
    <a class="${tab === 'files' ? 'active' : ''}" href="${url}/files">Files changed <span class="counter">${counts.files}</span></a>
  </div>`
}

pullsRoutes.get('/:number{[0-9]+}', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const pr = await loadPr(c)
  const git = ctx.gitRepo(repo)
  const cmp = await comparePull(ctx, repo, pr)
  const files = cmp
    ? parseUnifiedDiff(await git.rangeDiffText(cmp.mergeBase ?? cmp.baseSha, cmp.headSha))
    : []
  const items = await listTimeline(ctx, pr.id)
  const labels = await listLabels(ctx, repo.id)
  const b = base(repo)
  const url = `${b}/pulls/${pr.number}`
  const user = c.get('user')
  const canWrite = c.get('perm') !== 'read'
  const canClose = !!user && (canWrite || user.id === pr.author_id)
  const runs = cmp ? await latestRunsForSha(ctx, repo.id, cmp.headSha) : []
  const checksOk = runs.every(
    (r) => r.status === 'completed' && (r.conclusion === 'success' || r.conclusion === 'skipped'),
  )
  const checksPending = runs.some((r) => r.status !== 'completed')
  let mergeable: 'clean' | 'conflict' | 'unknown' = 'unknown'
  if (pr.state === 'open' && cmp)
    mergeable = await git.canMerge(pr.base_branch, cmp.headSha, ctx.config.tmpDir)
  const anyRunning = runs.some((r) => r.status !== 'completed')
  const mergeBox =
    pr.state === 'open' && cmp
      ? html`<div class="merge-box">
        ${
          runs.length
            ? html`<div class="checks">${runs.map((r) => html`<div class="check">${statusIcon(r)}<span class="name"><a href="${b}/actions/runs/${r.number}"><strong>${r.workflow_name}</strong></a> <span class="muted">— ${statusLabel(effectiveStatus(r))}</span></span></div>`)}</div>`
            : ''
        }
        <div class="merge-status">
          ${
            mergeable === 'clean'
              ? html`<span class="icon ok">${icons.check}</span><div><strong>This branch has no conflicts with the base branch</strong><div class="muted small">${checksPending ? 'Checks are still running.' : checksOk ? 'Merging can be performed automatically.' : 'Some checks were not successful.'}</div></div>`
              : mergeable === 'conflict'
                ? html`<span class="icon bad">${icons.x}</span><div><strong>This branch has conflicts that must be resolved</strong><div class="muted small">Merge <code>${pr.base_branch}</code> into <code>${pr.head_branch}</code> locally, resolve the conflicts, and push.</div></div>`
                : html`<span class="icon warn">?</span><div><strong>Mergeability could not be determined</strong></div>`
          }
        </div>
        ${
          canWrite && !repo.is_archived
            ? html`<div class="merge-actions"><form method="post" action="${url}/merge" class="flex wrap">${csrfField(c.get('csrf'))}
              <select name="method" style="width:auto"><option value="merge">Create a merge commit</option><option value="squash">Squash and merge</option></select>
              <button class="btn primary" ${mergeable === 'conflict' ? 'disabled' : ''}>Merge pull request</button>
              <details><summary class="muted small">Custom commit message</summary><textarea name="message" placeholder="Leave empty for the default message" style="margin-top:8px"></textarea></details>
            </form></div>`
            : ''
        }
      </div>`
      : pr.merged_at
        ? html`<div class="merge-box"><div class="merge-status"><span class="icon" style="background:var(--done)">${icons.merge}</span><div><strong>Pull request successfully merged and closed</strong><div class="muted small">${userLink(pr.merged_by_name)} merged commit <a class="mono" href="${b}/commit/${pr.merge_commit_sha}">${shortSha(pr.merge_commit_sha)}</a> into <code>${pr.base_branch}</code> ${time(pr.merged_at)}.</div></div></div></div>`
        : html`<div class="merge-box"><div class="merge-status"><span class="icon bad">${icons.x}</span><div><strong>Closed with unmerged commits</strong><div class="muted small">This pull request was closed without being merged.</div></div></div></div>`
  const content = html`${await prHeader(c, pr, 'conversation', { commits: cmp?.commits.length ?? 0, files: files.length })}
    <div class="two-col">
      <div class="timeline">
        <div class="comment"><div class="comment-header">${avatar(pr.author_name)} <strong>${pr.author_name ?? 'ghost'}</strong> commented ${time(pr.created_at)}</div><div class="comment-body markdown-body">${md(pr.body)}</div></div>
        ${timelineHtml(items, c, repo, url, canWrite)}
        ${mergeBox}
        ${
          user && !repo.is_archived
            ? html`<div class="new-comment"><form method="post" action="${b}/issues/${pr.number}/comments">${csrfField(c.get('csrf'))}
              <div class="field"><textarea name="body" placeholder="Leave a comment" required></textarea></div>
              <div class="form-actions" style="justify-content:flex-end">
                ${canClose && !pr.merged_at ? html`<button class="btn" name="action" value="${pr.state === 'open' ? 'close' : 'reopen'}" formaction="${b}/issues/${pr.number}/state" formnovalidate>${pr.state === 'open' ? 'Close pull request' : 'Reopen pull request'}</button>` : ''}
                <button class="btn primary">Comment</button></div></form></div>`
            : ''
        }
      </div>
      <aside>
        ${labelSidebar(c, repo, pr, labels, canWrite, `${b}/issues/${pr.number}`)}
        ${cmp ? html`<div class="side-section"><h4>Branches</h4><div><code>${pr.head_branch}</code> → <code>${pr.base_branch}</code></div><div class="muted mt-1">${cmp.ahead} commit${cmp.ahead === 1 ? '' : 's'} ahead${cmp.behind ? html`, ${cmp.behind} behind` : ''}</div></div>` : ''}
      </aside>
    </div>`
  return repoPage(c, 'pulls', `${pr.title} · #${pr.number}`, content, {
    refreshMs: anyRunning ? 15000 : undefined,
  })
})

pullsRoutes.get('/:number{[0-9]+}/commits', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const pr = await loadPr(c)
  const git = ctx.gitRepo(repo)
  const cmp = await comparePull(ctx, repo, pr)
  const files = cmp
    ? parseUnifiedDiff(await git.rangeDiffText(cmp.mergeBase ?? cmp.baseSha, cmp.headSha))
    : []
  const b = base(repo)
  const commits = cmp?.commits ?? []
  return repoPage(
    c,
    'pulls',
    `Commits · #${pr.number}`,
    html`${await prHeader(c, pr, 'commits', { commits: commits.length, files: files.length })}
      <div class="box">${commits.length ? commits.map((cm) => html`<div class="box-row commit-row"><div class="grow"><a class="title" href="${b}/commit/${cm.sha}">${cm.subject}</a><div class="meta">${avatar(cm.authorName)} ${cm.authorName} committed ${time(cm.authorDate)}</div></div><a class="sha" href="${b}/commit/${cm.sha}">${shortSha(cm.sha)}</a></div>`) : html`<div class="empty">No commits (branch may have been deleted).</div>`}</div>`,
  )
})

pullsRoutes.get('/:number{[0-9]+}/files', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const pr = await loadPr(c)
  const git = ctx.gitRepo(repo)
  const cmp = await comparePull(ctx, repo, pr)
  const files = cmp
    ? parseUnifiedDiff(await git.rangeDiffText(cmp.mergeBase ?? cmp.baseSha, cmp.headSha))
    : []
  const stat = diffStat(files)
  return repoPage(
    c,
    'pulls',
    `Files · #${pr.number}`,
    html`${await prHeader(c, pr, 'files', { commits: cmp?.commits.length ?? 0, files: files.length })}
      <div class="diff-stat">Showing <strong>${stat.files}</strong> changed file${stat.files === 1 ? '' : 's'} with <span class="add">${stat.additions} additions</span> and <span class="del">${stat.deletions} deletions</span>.</div>
      ${diffView(files)}`,
  )
})

pullsRoutes.post('/:number{[0-9]+}/merge', requireUser, async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const pr = await loadPr(c)
  const body = await c.req.parseBody()
  const method = body.method === 'squash' ? 'squash' : 'merge'
  const result = await mergePull(ctx, repo, pr, c.get('user')!, method, String(body.message ?? ''))
  if (result.ok)
    setFlash(c, 'success', `Pull request #${pr.number} merged (${shortSha(result.sha)}).`)
  else setFlash(c, 'error', result.reason)
  return c.redirect(`${base(repo)}/pulls/${pr.number}`)
})

export { encRef }
