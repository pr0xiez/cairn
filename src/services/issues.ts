import type { AppContext } from '../context.ts'
import type { Queryable } from '../db/index.ts'
import { notFound, validation } from '../lib/errors.ts'
import type { CommentRow, IssueEventRow, IssueRow, IssueWithAuthor, LabelRow } from './types.ts'

const ISSUE_SELECT = `select i.*, a.username as author_name, p.merged_at from issues i left join users a on a.id = i.author_id left join pull_requests p on p.issue_id = i.id`

export async function attachLabels<T extends IssueRow>(
  ctx: AppContext,
  issues: T[],
): Promise<(T & { labels: LabelRow[] })[]> {
  if (issues.length === 0) return []
  const ids = issues.map((i) => i.id)
  const rows = await ctx.db.many<LabelRow & { issue_id: number }>(
    `select il.issue_id, l.* from issue_labels il join labels l on l.id = il.label_id where il.issue_id = any($1::int[]) order by l.name`,
    [ids],
  )
  const byIssue = new Map<number, LabelRow[]>()
  for (const r of rows) {
    const { issue_id, ...label } = r
    const list = byIssue.get(issue_id) ?? []
    list.push(label)
    byIssue.set(issue_id, list)
  }
  return issues.map((i) => ({ ...i, labels: byIssue.get(i.id) ?? [] }))
}

export async function getIssue(
  ctx: AppContext,
  repoId: number,
  number: number,
  kind?: 'issue' | 'pull',
): Promise<IssueWithAuthor | null> {
  const row = await ctx.db.one<IssueRow & { author_name: string | null }>(
    `${ISSUE_SELECT} where i.repo_id = $1 and i.number = $2`,
    [repoId, number],
  )
  if (!row) return null
  if (kind && row.kind !== kind) return null
  return (await attachLabels(ctx, [row]))[0] ?? null
}

export interface ListIssuesOptions {
  kind: 'issue' | 'pull'
  state?: 'open' | 'closed' | 'all'
  label?: string
  author?: string
  q?: string
  page?: number
  perPage?: number
}

export async function listIssues(
  ctx: AppContext,
  repoId: number,
  opts: ListIssuesOptions,
): Promise<{ items: IssueWithAuthor[]; total: number }> {
  const where: string[] = ['i.repo_id = $1', 'i.kind = $2']
  const params: unknown[] = [repoId, opts.kind]
  const state = opts.state ?? 'open'
  if (state !== 'all') {
    params.push(state)
    where.push(`i.state = $${params.length}`)
  }
  if (opts.label) {
    params.push(opts.label)
    where.push(
      `exists (select 1 from issue_labels il join labels l on l.id = il.label_id where il.issue_id = i.id and l.name = $${params.length})`,
    )
  }
  if (opts.author) {
    params.push(opts.author)
    where.push(`a.username = $${params.length}`)
  }
  if (opts.q) {
    params.push(`%${opts.q}%`)
    where.push(`(i.title ilike $${params.length} or i.body ilike $${params.length})`)
  }
  const perPage = Math.min(Math.max(opts.perPage ?? 25, 1), 100)
  const page = Math.max(opts.page ?? 1, 1)
  const total = await ctx.db.one<{ n: number }>(
    `select count(*)::int as n from issues i left join users a on a.id = i.author_id left join pull_requests p on p.issue_id = i.id where ${where.join(' and ')}`,
    params,
  )
  params.push(perPage, (page - 1) * perPage)
  const rows = await ctx.db.many<IssueRow & { author_name: string | null }>(
    `${ISSUE_SELECT} where ${where.join(' and ')} order by i.number desc limit $${params.length - 1} offset $${params.length}`,
    params,
  )
  return { items: await attachLabels(ctx, rows), total: total?.n ?? 0 }
}

export async function countIssues(
  ctx: AppContext,
  repoId: number,
  kind: 'issue' | 'pull',
): Promise<{ open: number; closed: number }> {
  const rows = await ctx.db.many<{ state: string; n: number }>(
    'select state, count(*)::int as n from issues where repo_id = $1 and kind = $2 group by state',
    [repoId, kind],
  )
  const out = { open: 0, closed: 0 }
  for (const r of rows)
    if (r.state === 'open') out.open = r.n
    else out.closed = r.n
  return out
}

export interface CreateIssueInput {
  title: string
  body?: string
  authorId: number | null
  kind?: 'issue' | 'pull'
  labelIds?: number[]
}

/** Allocates the next per-repo number and inserts. May be called inside an outer transaction via `q`. */
export async function insertIssue(
  q: Queryable,
  repoId: number,
  input: CreateIssueInput,
): Promise<IssueRow> {
  const title = input.title.trim()
  if (!title) throw validation('Title is required')
  if (title.length > 300) throw validation('Title is too long')
  const num = await q.one<{ next_issue_number: number }>(
    'update repos set next_issue_number = next_issue_number + 1 where id = $1 returning next_issue_number - 1 as next_issue_number',
    [repoId],
  )
  if (!num) throw notFound('Repository not found')
  const row = await q.one<IssueRow>(
    `insert into issues (repo_id, number, kind, title, body, author_id) values ($1,$2,$3,$4,$5,$6) returning *`,
    [
      repoId,
      num.next_issue_number,
      input.kind ?? 'issue',
      title,
      (input.body ?? '').trim(),
      input.authorId,
    ],
  )
  if (input.labelIds?.length) {
    for (const lid of input.labelIds) {
      await q.query(
        'insert into issue_labels (issue_id, label_id) values ($1,$2) on conflict do nothing',
        [row!.id, lid],
      )
    }
  }
  return row as IssueRow
}

export async function createIssue(
  ctx: AppContext,
  repoId: number,
  input: CreateIssueInput,
): Promise<IssueRow> {
  return ctx.db.tx((tx) => insertIssue(tx, repoId, input))
}

export async function updateIssue(
  ctx: AppContext,
  issueId: number,
  patch: { title?: string; body?: string },
): Promise<void> {
  if (patch.title !== undefined && !patch.title.trim()) throw validation('Title is required')
  await ctx.db.query(
    'update issues set title = coalesce($2, title), body = coalesce($3, body), updated_at = now() where id = $1',
    [issueId, patch.title?.trim() ?? null, patch.body?.trim() ?? null],
  )
}

export async function setIssueState(
  ctx: AppContext,
  issue: IssueRow,
  state: 'open' | 'closed',
  actorId: number | null,
): Promise<void> {
  if (issue.state === state) return
  await ctx.db.query(
    `update issues set state = $2::text, closed_at = case when $2::text = 'closed' then now() else null end,
       closed_by = case when $2::text = 'closed' then $3::int else null end, updated_at = now() where id = $1`,
    [issue.id, state, actorId],
  )
  await addIssueEvent(ctx, issue.id, actorId, state === 'closed' ? 'closed' : 'reopened')
}

export async function addIssueEvent(
  ctx: AppContext,
  issueId: number,
  actorId: number | null,
  kind: string,
  data: Record<string, unknown> = {},
) {
  await ctx.db.query(
    'insert into issue_events (issue_id, actor_id, kind, data) values ($1,$2,$3,$4)',
    [issueId, actorId, kind, JSON.stringify(data)],
  )
}

export async function addComment(
  ctx: AppContext,
  issueId: number,
  authorId: number | null,
  body: string,
): Promise<CommentRow> {
  const text = body.trim()
  if (!text) throw validation('Comment cannot be empty')
  return ctx.db.tx(async (tx) => {
    const row = await tx.one<CommentRow>(
      'insert into comments (issue_id, author_id, body) values ($1,$2,$3) returning *',
      [issueId, authorId, text],
    )
    await tx.query(
      'update issues set comment_count = comment_count + 1, updated_at = now() where id = $1',
      [issueId],
    )
    return row as CommentRow
  })
}

export async function updateComment(
  ctx: AppContext,
  commentId: number,
  body: string,
): Promise<void> {
  if (!body.trim()) throw validation('Comment cannot be empty')
  await ctx.db.query('update comments set body = $2, updated_at = now() where id = $1', [
    commentId,
    body.trim(),
  ])
}

export async function deleteComment(ctx: AppContext, comment: CommentRow): Promise<void> {
  await ctx.db.tx(async (tx) => {
    await tx.query('delete from comments where id = $1', [comment.id])
    await tx.query(
      'update issues set comment_count = greatest(comment_count - 1, 0) where id = $1',
      [comment.issue_id],
    )
  })
}

export async function getComment(ctx: AppContext, commentId: number): Promise<CommentRow | null> {
  return ctx.db.one<CommentRow>(
    'select c.*, u.username as author_name from comments c left join users u on u.id = c.author_id where c.id = $1',
    [commentId],
  )
}

export type TimelineItem =
  | { type: 'comment'; comment: CommentRow }
  | { type: 'event'; event: IssueEventRow }

export async function listTimeline(ctx: AppContext, issueId: number): Promise<TimelineItem[]> {
  const comments = await ctx.db.many<CommentRow>(
    'select c.*, u.username as author_name from comments c left join users u on u.id = c.author_id where c.issue_id = $1 order by c.id',
    [issueId],
  )
  const events = await ctx.db.many<IssueEventRow>(
    'select e.*, u.username as actor_name from issue_events e left join users u on u.id = e.actor_id where e.issue_id = $1 order by e.id',
    [issueId],
  )
  const items: TimelineItem[] = [
    ...comments.map((c) => ({ type: 'comment' as const, comment: c })),
    ...events.map((e) => ({ type: 'event' as const, event: e })),
  ]
  items.sort((a, b) => {
    const ta = a.type === 'comment' ? a.comment.created_at : a.event.created_at
    const tb = b.type === 'comment' ? b.comment.created_at : b.event.created_at
    return ta.getTime() - tb.getTime()
  })
  return items
}

// ---- labels ----

export const DEFAULT_LABELS: { name: string; color: string; description: string }[] = [
  { name: 'bug', color: '#d73a4a', description: "Something isn't working" },
  { name: 'enhancement', color: '#a2eeef', description: 'New feature or request' },
  {
    name: 'documentation',
    color: '#0075ca',
    description: 'Improvements or additions to documentation',
  },
  { name: 'question', color: '#d876e3', description: 'Further information is requested' },
  { name: 'good first issue', color: '#7057ff', description: 'Good for newcomers' },
]

export async function listLabels(ctx: AppContext, repoId: number): Promise<LabelRow[]> {
  return ctx.db.many<LabelRow>('select * from labels where repo_id = $1 order by name', [repoId])
}

export async function createLabel(
  ctx: AppContext,
  repoId: number,
  input: { name: string; color?: string; description?: string },
): Promise<LabelRow> {
  const name = input.name.trim()
  if (!name || name.length > 50) throw validation('Label name must be 1–50 characters')
  const color = /^#[0-9a-fA-F]{6}$/.test(input.color ?? '') ? (input.color as string) : '#ededed'
  const row = await ctx.db.one<LabelRow>(
    `insert into labels (repo_id, name, color, description) values ($1,$2,$3,$4)
     on conflict (repo_id, name) do update set color = excluded.color, description = excluded.description returning *`,
    [repoId, name, color, (input.description ?? '').trim().slice(0, 200)],
  )
  return row as LabelRow
}

export async function deleteLabel(ctx: AppContext, repoId: number, labelId: number): Promise<void> {
  await ctx.db.query('delete from labels where id = $1 and repo_id = $2', [labelId, repoId])
}

export async function seedDefaultLabels(ctx: AppContext, repoId: number): Promise<void> {
  for (const l of DEFAULT_LABELS) await createLabel(ctx, repoId, l)
}

export async function setIssueLabels(
  ctx: AppContext,
  issue: IssueRow,
  labelIds: number[],
  actorId: number | null,
): Promise<void> {
  const before = new Set(
    (
      await ctx.db.many<{ label_id: number }>(
        'select label_id from issue_labels where issue_id = $1',
        [issue.id],
      )
    ).map((r) => r.label_id),
  )
  const after = new Set(labelIds)
  await ctx.db.tx(async (tx) => {
    await tx.query('delete from issue_labels where issue_id = $1', [issue.id])
    for (const id of after) {
      await tx.query(
        'insert into issue_labels (issue_id, label_id) select $1, id from labels where id = $2 and repo_id = $3 on conflict do nothing',
        [issue.id, id, issue.repo_id],
      )
    }
    await tx.query('update issues set updated_at = now() where id = $1', [issue.id])
  })
  const added = [...after].filter((id) => !before.has(id))
  const removed = [...before].filter((id) => !after.has(id))
  if (added.length || removed.length) {
    const labels = await listLabels(ctx, issue.repo_id)
    const nameOf = (id: number) => labels.find((l) => l.id === id)?.name ?? String(id)
    await addIssueEvent(ctx, issue.id, actorId, 'labeled', {
      added: added.map(nameOf),
      removed: removed.map(nameOf),
    })
  }
}
