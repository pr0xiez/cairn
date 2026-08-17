import type { Ctx } from '../http.ts'
import { countIssues } from '../services/issues.ts'
import type { RepoWithOwner } from '../services/types.ts'
import { page, type RepoTab } from './layout.ts'

export async function repoCounts(c: Ctx, repo: RepoWithOwner) {
  const ctx = c.get('ctx')
  const [issues, pulls] = await Promise.all([
    countIssues(ctx, repo.id, 'issue'),
    countIssues(ctx, repo.id, 'pull'),
  ])
  return { issues: issues.open, pulls: pulls.open }
}

export async function repoPage(
  c: Ctx,
  tab: RepoTab,
  title: string,
  content: Parameters<typeof page>[1]['content'],
  extra: Partial<Parameters<typeof page>[1]> = {},
) {
  const repo = c.get('repo')
  return page(c, {
    title: `${title} · ${repo.full_name}`,
    content,
    repo: { repo, tab, counts: await repoCounts(c, repo) },
    ...extra,
  })
}

/** Path remainder after `/:owner/:repo/<segment>/`. */
export function restAfter(c: Ctx, segment: string): string {
  const parts = c.req.path.split('/').filter(Boolean)
  const idx = parts.indexOf(segment, 2)
  return idx === -1 ? '' : parts.slice(idx + 1).join('/')
}

export function repoBase(repo: RepoWithOwner) {
  return `/${repo.owner_name}/${repo.name}`
}

export function encRef(ref: string) {
  return ref.split('/').map(encodeURIComponent).join('/')
}

export function encPath(p: string) {
  return p.split('/').map(encodeURIComponent).join('/')
}
