import { html, raw } from 'hono/html'
import type { Ctx } from '../http.ts'
import type { RepoWithOwner } from '../services/types.ts'
import { avatar, flash, type Html, icons } from './components.ts'

export interface PageOptions {
  title: string
  content: Html
  /** Optional repo header (rendered between site header and content). */
  repo?: { repo: RepoWithOwner; tab: RepoTab; counts?: { issues?: number; pulls?: number } }
  containerClass?: string
  /** Extra <head> markup. */
  head?: Html
  /** Auto-reload interval in ms (used by running CI pages). */
  refreshMs?: number
}

export type RepoTab =
  | 'code'
  | 'issues'
  | 'pulls'
  | 'actions'
  | 'settings'
  | 'branches'
  | 'commits'
  | 'none'

const logo = raw(
  '<svg viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="9" y="4" width="14" height="6" rx="1.5" fill="currentColor"/><rect x="6" y="12" width="20" height="6" rx="1.5" fill="currentColor" opacity=".85"/><rect x="3" y="20" width="26" height="7" rx="1.5" fill="currentColor" opacity=".7"/></svg>',
)

export async function page(c: Ctx, opts: PageOptions): Promise<Response> {
  const user = c.get('user')
  const f = c.get('flash')
  const ctx = c.get('ctx')
  const repoHead = opts.repo
    ? repoHeader(opts.repo.repo, opts.repo.tab, c.get('perm'), opts.repo.counts)
    : ''
  const body = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${opts.title} · Cairn</title>
<link rel="stylesheet" href="/static/app.css">
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
${opts.head ?? ''}
</head>
<body${opts.refreshMs ? raw(` data-refresh-ms="${opts.refreshMs}"`) : ''}>
<header class="site-header"><div class="inner">
  <a class="brand" href="/">${logo} Cairn</a>
  <nav>
    ${user ? html`<a href="/">Dashboard</a><a href="/explore">Explore</a>` : html`<a href="/explore">Explore</a>`}
    ${user?.is_admin ? html`<a href="/admin">Admin</a>` : ''}
  </nav>
  <span class="spacer"></span>
  ${
    user
      ? html`<nav><a href="/new" title="New repository" class="btn sm" style="color:#fff;background:transparent;border-color:rgba(255,255,255,.3)">+ New</a>
        <a href="/${user.username}" class="flex" style="gap:6px">${avatar(user.username)} ${user.username}</a>
        <a href="/settings">Settings</a>
        <form method="post" action="/logout" class="inline-form"><input type="hidden" name="_csrf" value="${c.get('csrf')}"><button class="btn link" style="color:#fff;opacity:.9">Sign out</button></form></nav>`
      : html`<nav><a href="/login">Sign in</a>${ctx.config.allowRegistration ? html`<a href="/register" class="btn sm" style="color:#fff;background:transparent;border-color:rgba(255,255,255,.3)">Sign up</a>` : ''}</nav>`
  }
</div></header>
${repoHead}
<main class="container ${opts.containerClass ?? ''}">
${flash(f)}
${opts.content}
</main>
<footer class="footer">Cairn — self-hosted git forge · <a href="/api/v1">API</a></footer>
<script src="/static/app.js" defer></script>
</body>
</html>`
  return await c.html(body)
}

function repoHeader(
  repo: RepoWithOwner,
  tab: RepoTab,
  perm: string,
  counts?: { issues?: number; pulls?: number },
): Html {
  const base = `/${repo.owner_name}/${repo.name}`
  const t = (name: RepoTab, href: string, label: string, icon: Html, count?: number) =>
    html`<a href="${href}" class="${tab === name ? 'active' : ''}">${icon} ${label}${count !== undefined ? html` <span class="counter">${count}</span>` : ''}</a>`
  return html`<div class="repo-head"><div class="inner">
    <h1>${icons.repo} <a href="/${repo.owner_name}">${repo.owner_name}</a><span class="sep">/</span><a href="${base}"><strong>${repo.name}</strong></a>
      <span class="badge ${repo.is_private ? 'private' : 'public'}">${repo.is_private ? html`${icons.lock} Private` : 'Public'}</span>
      ${repo.is_archived ? html`<span class="badge">Archived</span>` : ''}
    </h1>
    <div class="tabs">
      ${t('code', base, 'Code', icons.repo)}
      ${t('issues', `${base}/issues`, 'Issues', icons.issue, counts?.issues)}
      ${t('pulls', `${base}/pulls`, 'Pull requests', icons.pull, counts?.pulls)}
      ${t('actions', `${base}/actions`, 'Actions', icons.play)}
      ${perm === 'admin' ? t('settings', `${base}/settings`, 'Settings', icons.gear) : ''}
    </div>
  </div></div>`
}

export async function errorPage(c: Ctx, status: number, message: string): Promise<Response> {
  const res = await page(c, {
    title: `${status}`,
    containerClass: 'narrow',
    content: html`<div class="empty"><h1 style="font-size:64px;font-weight:300">${status}</h1><h3>${message}</h3><p><a href="/">Go home</a></p></div>`,
  })
  return new Response(res.body, { status, headers: res.headers })
}
