import { Hono } from 'hono'
import { html, raw } from 'hono/html'
import { assertPerm, requireUser, setFlash } from '../auth/middleware.ts'
import type { Ctx, Env } from '../http.ts'
import { forbidden, notFound } from '../lib/errors.ts'
import {
  addComment,
  createIssue,
  createLabel,
  deleteComment,
  deleteLabel,
  getComment,
  getIssue,
  listIssues,
  listLabels,
  listTimeline,
  setIssueLabels,
  setIssueState,
  updateComment,
  updateIssue,
} from '../services/issues.ts'
import type {
  IssueEventRow,
  IssueWithAuthor,
  LabelRow,
  RepoWithOwner,
  UserRow,
} from '../services/types.ts'
import {
  avatar,
  csrfField,
  icons,
  labelChip,
  paginator,
  shortSha,
  time,
  userLink,
} from './components.ts'
import { renderMarkdown } from './markdown.ts'
import { repoBase as base, repoPage } from './repo-shared.ts'

export const issuesRoutes = new Hono<Env>()

async function rp() {
  return repoPage
}

export function md(text: string) {
  return raw(renderMarkdown(text || '*No description provided.*'))
}

export async function issueListPage(c: Ctx, kind: 'issue' | 'pull') {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const state = (c.req.query('state') as 'open' | 'closed' | 'all') || 'open'
  const label = c.req.query('label') || undefined
  const q = c.req.query('q') || undefined
  const pageNo = Math.max(1, Number(c.req.query('page') ?? 1) || 1)
  const perPage = 25
  const { items, total } = await listIssues(ctx, repo.id, {
    kind,
    state,
    label,
    q,
    page: pageNo,
    perPage,
  })
  const counts = {
    open: (await listIssues(ctx, repo.id, { kind, state: 'open', label, q, perPage: 1 })).total,
    closed: (await listIssues(ctx, repo.id, { kind, state: 'closed', label, q, perPage: 1 })).total,
  }
  const b = base(repo)
  const seg = kind === 'issue' ? 'issues' : 'pulls'
  const labels = await listLabels(ctx, repo.id)
  const qs = (s: string) =>
    `${b}/${seg}?state=${s}${label ? `&label=${encodeURIComponent(label)}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`
  const canWrite = c.get('perm') !== 'read'
  const content = html`<div class="subnav">
      <form method="get" action="${b}/${seg}" class="row grow"><input type="hidden" name="state" value="${state}"><input type="text" name="q" value="${q ?? ''}" placeholder="Search ${kind === 'issue' ? 'issues' : 'pull requests'}…"><button class="btn">Search</button></form>
      <a class="btn" href="${b}/labels">Labels <span class="counter">${labels.length}</span></a>
      ${c.get('user') && !repo.is_archived ? (kind === 'issue' ? html`<a class="btn primary" href="${b}/issues/new">New issue</a>` : canWrite ? html`<a class="btn primary" href="${b}/compare">New pull request</a>` : '') : ''}
    </div>
    <div class="box issue-list">
      <div class="box-header"><div class="issue-filters">
        <a class="${state === 'open' ? 'active' : ''}" href="${qs('open')}">${icons.issue} ${counts.open} Open</a>
        <a class="${state === 'closed' ? 'active' : ''}" href="${qs('closed')}">${icons.check} ${counts.closed} Closed</a>
        <a class="${state === 'all' ? 'active' : ''}" href="${qs('all')}">All</a>
      </div><span class="spacer"></span>
      ${label ? html`<span class="muted small">Filtered by label <strong>${label}</strong> · <a href="${b}/${seg}?state=${state}">clear</a></span>` : ''}
      </div>
      ${
        items.length === 0
          ? html`<div class="empty"><h3>No ${state === 'all' ? '' : state} ${kind === 'issue' ? 'issues' : 'pull requests'}${q || label ? ' match your filters' : ''}.</h3></div>`
          : items.map((i) => issueRow(repo, i))
      }
    </div>
    ${paginator(qs(state), pageNo, perPage, total)}`
  return repoPage(
    c,
    kind === 'issue' ? 'issues' : 'pulls',
    kind === 'issue' ? 'Issues' : 'Pull requests',
    content,
  )
}

function issueRow(repo: RepoWithOwner, i: IssueWithAuthor & { merged_at?: Date | null }) {
  const b = base(repo)
  const seg = i.kind === 'issue' ? 'issues' : 'pulls'
  const merged = !!i.merged_at
  const iconCls = merged ? 'text-done' : i.state === 'open' ? 'text-success' : 'text-danger'
  const icon =
    i.kind === 'pull'
      ? merged
        ? icons.merge
        : icons.pull
      : i.state === 'open'
        ? icons.issue
        : icons.check
  return html`<div class="box-row"><span class="icon ${iconCls}" style="color:${merged ? 'var(--done)' : i.state === 'open' ? 'var(--success)' : 'var(--danger)'}">${icon}</span>
    <div class="grow"><a class="title" href="${b}/${seg}/${i.number}">${i.title}</a> ${i.labels.map((l) => labelChip(l, `${b}/${seg}?label=${encodeURIComponent(l.name)}`))}
      <div class="meta">#${i.number} ${i.state === 'open' ? 'opened' : merged ? 'merged' : 'closed'} ${time(i.state === 'open' ? i.created_at : (i.closed_at ?? i.updated_at))} by ${i.author_name ?? 'ghost'}</div></div>
    ${i.comment_count ? html`<span class="comments">💬 ${i.comment_count}</span>` : ''}</div>`
}

issuesRoutes.get('/', (c) => issueListPage(c, 'issue'))

function newIssueForm(
  c: Ctx,
  repo: RepoWithOwner,
  opts: { error?: string; values?: Record<string, string> } = {},
) {
  const v = opts.values ?? {}
  return html`<h2 class="mb-2">New issue</h2>${opts.error ? html`<div class="flash error">${opts.error}</div>` : ''}
    <div class="box"><div class="box-body"><form method="post" action="${base(repo)}/issues">${csrfField(c.get('csrf'))}
      <div class="field"><input type="text" name="title" placeholder="Title" required autofocus value="${v.title ?? ''}"></div>
      <div class="field"><textarea name="body" class="tall" placeholder="Leave a comment — markdown supported">${v.body ?? ''}</textarea></div>
      <div class="form-actions"><button class="btn primary">Submit new issue</button></div>
    </form></div></div>`
}

issuesRoutes.get('/new', requireUser, async (c) => {
  const repo = c.get('repo')
  return (await rp())(c, 'issues', 'New issue', newIssueForm(c, repo))
})

issuesRoutes.post('/', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const user = c.get('user')!
  const body = await c.req.parseBody()
  const issue = await createIssue(ctx, repo.id, {
    title: String(body.title ?? ''),
    body: String(body.body ?? ''),
    authorId: user.id,
  })
  return c.redirect(`${base(repo)}/issues/${issue.number}`)
})

export function timelineHtml(
  items: Awaited<ReturnType<typeof listTimeline>>,
  c: Ctx,
  repo: RepoWithOwner,
  issueUrl: string,
  canWrite: boolean,
) {
  const user = c.get('user')
  const b = base(repo)
  return html`${items.map((it) => {
    if (it.type === 'comment') {
      const cm = it.comment
      const canEdit = !!user && (user.id === cm.author_id || canWrite)
      return html`<div class="comment" id="comment-${cm.id}">
        <div class="comment-header">${avatar(cm.author_name)} <strong>${cm.author_name ?? 'ghost'}</strong> commented ${time(cm.created_at)}${cm.updated_at.getTime() - cm.created_at.getTime() > 2000 ? html` <span class="muted">· edited</span>` : ''}<span class="spacer"></span>
          ${canEdit ? html`<details style="position:relative"><summary class="muted" style="list-style:none;cursor:pointer">···</summary><div class="box" style="position:absolute;right:0;z-index:5;padding:8px;background:var(--bg);width:120px"><a href="${issueUrl}/comments/${cm.id}/edit">Edit</a><br><form method="post" action="${issueUrl}/comments/${cm.id}/delete" data-confirm="Delete this comment?">${csrfField(c.get('csrf'))}<button class="btn link text-danger">Delete</button></form></div></details>` : ''}
        </div>
        <div class="comment-body markdown-body">${md(cm.body)}</div></div>`
    }
    return eventHtml(it.event, b)
  })}`
}

function eventHtml(e: IssueEventRow, b: string) {
  const actor = e.actor_name ?? 'ghost'
  const d = e.data as Record<string, unknown>
  switch (e.kind) {
    case 'closed':
      return html`<div class="event"><span class="icon closed">${icons.x}</span><span>${userLink(actor)} closed this ${time(e.created_at)}</span></div>`
    case 'reopened':
      return html`<div class="event"><span class="icon reopened">${icons.issue}</span><span>${userLink(actor)} reopened this ${time(e.created_at)}</span></div>`
    case 'merged':
      return html`<div class="event"><span class="icon merged">${icons.merge}</span><span>${userLink(actor)} merged commit <a class="mono" href="${b}/commit/${String(d.sha ?? '')}">${shortSha(String(d.sha ?? ''))}</a> ${d.method === 'squash' ? '(squash)' : ''} ${time(e.created_at)}</span></div>`
    case 'labeled': {
      const added = (d.added as string[]) ?? []
      const removed = (d.removed as string[]) ?? []
      return html`<div class="event"><span class="icon">${icons.tag}</span><span>${userLink(actor)} ${added.length ? html`added ${added.map((l) => html`<code>${l}</code> `)}` : ''}${removed.length ? html`${added.length ? 'and ' : ''}removed ${removed.map((l) => html`<code>${l}</code> `)}` : ''}${time(e.created_at)}</span></div>`
    }
    case 'head_ref_force_pushed':
      return html`<div class="event"><span class="icon">${icons.commit}</span><span>${userLink(actor)} pushed <a class="mono" href="${b}/commit/${String(d.after ?? '')}">${shortSha(String(d.after ?? ''))}</a> ${time(e.created_at)}</span></div>`
    case 'head_ref_deleted':
      return html`<div class="event"><span class="icon">${icons.branch}</span><span>the head branch <code>${String(d.branch ?? '')}</code> was deleted ${time(e.created_at)}</span></div>`
    default:
      return html`<div class="event"><span class="icon">•</span><span>${userLink(actor)} ${e.kind} ${time(e.created_at)}</span></div>`
  }
}

export function labelSidebar(
  c: Ctx,
  repo: RepoWithOwner,
  issue: IssueWithAuthor,
  all: LabelRow[],
  canWrite: boolean,
  actionUrl: string,
) {
  const selected = new Set(issue.labels.map((l) => l.id))
  return html`<div class="side-section"><h4>Labels</h4>
    ${issue.labels.length ? html`<div class="flex wrap">${issue.labels.map((l) => labelChip(l))}</div>` : html`<span class="muted">None yet</span>`}
    ${
      canWrite && all.length
        ? html`<details class="mt-1"><summary class="muted">Edit labels</summary><form method="post" action="${actionUrl}/labels">${csrfField(c.get('csrf'))}
          ${all.map((l) => html`<div class="checkbox" style="margin:4px 0"><input type="checkbox" name="label" value="${l.id}" id="lbl-${l.id}" ${selected.has(l.id) ? 'checked' : ''}><label for="lbl-${l.id}" style="font-weight:400">${labelChip(l)}</label></div>`)}
          <button class="btn sm mt-1">Apply</button></form></details>`
        : ''
    }
    ${canWrite && !all.length ? html`<div class="muted small"><a href="${base(repo)}/labels">Create labels</a></div>` : ''}
  </div>`
}

issuesRoutes.get('/:number{[0-9]+}', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!issue) throw notFound('Issue not found')
  const b = base(repo)
  if (issue.kind === 'pull') return c.redirect(`${b}/pulls/${issue.number}`)
  const items = await listTimeline(ctx, issue.id)
  const labels = await listLabels(ctx, repo.id)
  const user = c.get('user')
  const canWrite = c.get('perm') !== 'read'
  const canClose = !!user && (canWrite || user.id === issue.author_id)
  const canEdit = canClose
  const url = `${b}/issues/${issue.number}`
  const content = html`<div class="issue-head">
      <div class="flex"><h1 class="grow">${issue.title} <span class="num">#${issue.number}</span></h1>${canEdit && !repo.is_archived ? html`<a class="btn sm" href="${url}/edit">Edit</a>` : ''}</div>
      <div class="meta"><span class="state ${issue.state}">${issue.state === 'open' ? icons.issue : icons.check} ${issue.state === 'open' ? 'Open' : 'Closed'}</span>
        <span>${userLink(issue.author_name)} opened this issue ${time(issue.created_at)} · ${issue.comment_count} comment${issue.comment_count === 1 ? '' : 's'}</span></div>
    </div>
    <div class="two-col">
      <div class="timeline">
        <div class="comment"><div class="comment-header">${avatar(issue.author_name)} <strong>${issue.author_name ?? 'ghost'}</strong> commented ${time(issue.created_at)}</div><div class="comment-body markdown-body">${md(issue.body)}</div></div>
        ${timelineHtml(items, c, repo, url, canWrite)}
        ${
          user && !repo.is_archived
            ? html`<div class="new-comment"><form method="post" action="${url}/comments">${csrfField(c.get('csrf'))}
              <div class="field"><textarea name="body" placeholder="Leave a comment" required></textarea></div>
              <div class="form-actions" style="justify-content:flex-end">
                ${canClose ? html`<button class="btn" name="action" value="${issue.state === 'open' ? 'close' : 'reopen'}" formaction="${url}/state" formnovalidate>${issue.state === 'open' ? 'Close issue' : 'Reopen issue'}</button>` : ''}
                <button class="btn primary">Comment</button></div></form></div>`
            : user
              ? ''
              : html`<p class="muted"><a href="/login?next=${encodeURIComponent(url)}">Sign in</a> to comment.</p>`
        }
      </div>
      <aside>${labelSidebar(c, repo, issue, labels, canWrite, url)}</aside>
    </div>`
  return (await rp())(c, 'issues', `${issue.title} · #${issue.number}`, content)
})

issuesRoutes.get('/:number{[0-9]+}/edit', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!issue) throw notFound()
  const user = c.get('user')!
  if (c.get('perm') === 'read' && user.id !== issue.author_id) throw forbidden()
  const url = `${base(repo)}/${issue.kind === 'pull' ? 'pulls' : 'issues'}/${issue.number}`
  return (await rp())(
    c,
    issue.kind === 'pull' ? 'pulls' : 'issues',
    `Edit #${issue.number}`,
    html`<h2 class="mb-2">Edit #${issue.number}</h2><div class="box"><div class="box-body"><form method="post" action="${url}/edit">${csrfField(c.get('csrf'))}
      <div class="field"><label>Title</label><input type="text" name="title" value="${issue.title}" required></div>
      <div class="field"><label>Description</label><textarea name="body" class="tall">${issue.body}</textarea></div>
      <div class="form-actions"><button class="btn primary">Save</button><a class="btn" href="${url}">Cancel</a></div></form></div></div>`,
  )
})

async function loadIssueForWrite(c: Ctx, requireWrite = false) {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!issue) throw notFound()
  const user = c.get('user') as UserRow
  if (c.get('perm') === 'read' && (requireWrite || user.id !== issue.author_id)) throw forbidden()
  return {
    ctx,
    repo,
    issue,
    user,
    url: `${base(repo)}/${issue.kind === 'pull' ? 'pulls' : 'issues'}/${issue.number}`,
  }
}

issuesRoutes.post('/:number{[0-9]+}/edit', requireUser, async (c) => {
  const { ctx, issue, url } = await loadIssueForWrite(c)
  const body = await c.req.parseBody()
  await updateIssue(ctx, issue.id, {
    title: String(body.title ?? ''),
    body: String(body.body ?? ''),
  })
  return c.redirect(url)
})

issuesRoutes.post('/:number{[0-9]+}/comments', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!issue) throw notFound()
  const body = await c.req.parseBody()
  const cm = await addComment(ctx, issue.id, c.get('user')!.id, String(body.body ?? ''))
  return c.redirect(
    `${base(repo)}/${issue.kind === 'pull' ? 'pulls' : 'issues'}/${issue.number}#comment-${cm.id}`,
  )
})

issuesRoutes.post('/:number{[0-9]+}/state', requireUser, async (c) => {
  const { ctx, repo, issue, user, url } = await loadIssueForWrite(c)
  const body = await c.req.parseBody()
  const action = String(body.action ?? '')
  const comment = String(body.body ?? '').trim()
  if (comment) await addComment(ctx, issue.id, user.id, comment)
  if (issue.kind === 'pull') {
    const { closePull, getPull, reopenPull } = await import('../services/pulls.ts')
    const pr = await getPull(ctx, repo.id, issue.number)
    if (!pr) throw notFound()
    if (action === 'close') await closePull(ctx, repo, pr, user)
    else if (action === 'reopen') await reopenPull(ctx, repo, pr, user)
  } else if (action === 'close' || action === 'reopen') {
    await setIssueState(ctx, issue, action === 'close' ? 'closed' : 'open', user.id)
  }
  return c.redirect(url)
})

issuesRoutes.post('/:number{[0-9]+}/labels', requireUser, async (c) => {
  const { ctx, issue, user, url } = await loadIssueForWrite(c, true)
  const body = await c.req.parseBody({ all: true })
  const rawIds = body.label
  const ids = (Array.isArray(rawIds) ? rawIds : rawIds ? [rawIds] : [])
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n))
  await setIssueLabels(ctx, issue, ids, user.id)
  return c.redirect(url)
})

issuesRoutes.get('/:number{[0-9]+}/comments/:id/edit', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const cm = await getComment(ctx, Number(c.req.param('id')))
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!cm || !issue || cm.issue_id !== issue.id) throw notFound()
  const user = c.get('user')!
  if (cm.author_id !== user.id && c.get('perm') === 'read') throw forbidden()
  const url = `${base(repo)}/${issue.kind === 'pull' ? 'pulls' : 'issues'}/${issue.number}`
  return (await rp())(
    c,
    issue.kind === 'pull' ? 'pulls' : 'issues',
    'Edit comment',
    html`<h2 class="mb-2">Edit comment</h2><div class="box"><div class="box-body"><form method="post" action="${url}/comments/${cm.id}/edit">${csrfField(c.get('csrf'))}
      <div class="field"><textarea name="body" class="tall" required>${cm.body}</textarea></div>
      <div class="form-actions"><button class="btn primary">Update comment</button><a class="btn" href="${url}">Cancel</a></div></form></div></div>`,
  )
})

issuesRoutes.post('/:number{[0-9]+}/comments/:id/edit', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const cm = await getComment(ctx, Number(c.req.param('id')))
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!cm || !issue || cm.issue_id !== issue.id) throw notFound()
  const user = c.get('user')!
  if (cm.author_id !== user.id && c.get('perm') === 'read') throw forbidden()
  const body = await c.req.parseBody()
  await updateComment(ctx, cm.id, String(body.body ?? ''))
  return c.redirect(
    `${base(repo)}/${issue.kind === 'pull' ? 'pulls' : 'issues'}/${issue.number}#comment-${cm.id}`,
  )
})

issuesRoutes.post('/:number{[0-9]+}/comments/:id/delete', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const cm = await getComment(ctx, Number(c.req.param('id')))
  const issue = await getIssue(ctx, repo.id, Number(c.req.param('number')))
  if (!cm || !issue || cm.issue_id !== issue.id) throw notFound()
  const user = c.get('user')!
  if (cm.author_id !== user.id && c.get('perm') === 'read') throw forbidden()
  await deleteComment(ctx, cm)
  return c.redirect(`${base(repo)}/${issue.kind === 'pull' ? 'pulls' : 'issues'}/${issue.number}`)
})

// ---- labels management (mounted at /:owner/:repo/labels via repo.ts) ----
export const labelsRoutes = new Hono<Env>()

labelsRoutes.get('/', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const labels = await listLabels(ctx, repo.id)
  const b = base(repo)
  const canWrite = c.get('perm') !== 'read'
  return (await rp())(
    c,
    'issues',
    'Labels',
    html`<div class="flex mb-2"><h2 class="grow">Labels</h2></div>
      ${
        canWrite
          ? html`<div class="box mb-2"><div class="box-body"><form method="post" action="${b}/labels" class="row">${csrfField(c.get('csrf'))}<input type="text" name="name" placeholder="Label name" required><input type="text" name="description" placeholder="Description"><input type="color" name="color" value="#0075ca" style="width:48px;height:32px;padding:2px"><button class="btn primary">Create label</button></form></div></div>`
          : ''
      }
      <div class="box">${labels.length ? labels.map((l) => html`<div class="box-row"><span style="width:200px">${labelChip(l, `${b}/issues?label=${encodeURIComponent(l.name)}`)}</span><span class="grow muted">${l.description}</span>${canWrite ? html`<form method="post" action="${b}/labels/${l.id}/delete" data-confirm="Delete label ${l.name}?">${csrfField(c.get('csrf'))}<button class="btn sm danger">Delete</button></form>` : ''}</div>`) : html`<div class="empty">No labels yet.</div>`}</div>`,
  )
})

labelsRoutes.post('/', requireUser, async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  await createLabel(ctx, repo.id, {
    name: String(body.name ?? ''),
    color: String(body.color ?? ''),
    description: String(body.description ?? ''),
  })
  setFlash(c, 'success', 'Label created.')
  return c.redirect(`${base(repo)}/labels`)
})

labelsRoutes.post('/:id/delete', requireUser, async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  await deleteLabel(ctx, repo.id, Number(c.req.param('id')))
  return c.redirect(`${base(repo)}/labels`)
})
