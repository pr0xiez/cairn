import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { html, raw } from 'hono/html'
import { requireUser, setFlash } from '../auth/middleware.ts'
import { listRecentRunsForUser } from '../ci/runs.ts'
import type { Ctx, Env } from '../http.ts'
import { forbidden, HttpError } from '../lib/errors.ts'
import { seedDefaultLabels } from '../services/issues.ts'
import { listUserOrgs, orgRole } from '../services/orgs.ts'
import { createRepo, listUserRepos, listVisibleRepos } from '../services/repos.ts'
import { findUserByUsername } from '../services/users.ts'
import { csrfField, effectiveStatus, icons, statusIcon, time } from './components.ts'
import { page } from './layout.ts'
import { renderMarkdown } from './markdown.ts'

const DOCS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs')
const DOC_PAGES: Record<string, string> = {
  workflows: 'Workflow syntax',
  runners: 'Self-hosted runners',
  api: 'REST API',
  configuration: 'Configuration',
  architecture: 'Architecture',
}

export const dashboardRoutes = new Hono<Env>()

dashboardRoutes.get('/', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')
  if (!user) {
    return page(c, {
      title: 'Welcome',
      content: html`<div class="hero">
        <h1>Cairn</h1>
        <p>Your team's git repositories, pull requests, issues, and CI — self-hosted.</p>
        <p class="mt-2"><a class="btn primary" href="/login">Sign in</a> ${ctx.config.allowRegistration ? html`<a class="btn" href="/register">Create an account</a>` : ''}
        ${ctx.config.allowAnonymousRead ? html`<a class="btn" href="/explore">Explore repositories</a>` : ''}</p>
      </div>`,
    })
  }
  const repos = await listUserRepos(ctx, user.id)
  const runs = await listRecentRunsForUser(ctx, user.id, 15)
  const orgs = await listUserOrgs(ctx, user.id)
  return page(c, {
    title: 'Dashboard',
    content: html`<div class="two-col" style="grid-template-columns: 320px 1fr">
      <aside>
        <div class="flex mb-1"><h3 class="grow">Repositories</h3><a class="btn sm primary" href="/new">New</a></div>
        <div class="box">${
          repos.length === 0
            ? html`<div class="empty">No repositories yet.<br><a href="/new">Create your first repository</a></div>`
            : repos.map(
                (r) =>
                  html`<div class="box-row"><span>${icons.repo}</span><a class="grow truncate" href="/${r.full_name}"><strong>${r.full_name}</strong></a>${r.is_private ? html`<span class="badge">${icons.lock}</span>` : ''}</div>`,
              )
        }</div>
        ${
          orgs.length
            ? html`<h3 class="mt-2 mb-1">Organizations</h3><div class="box">${orgs.map((o) => html`<div class="box-row"><span>${icons.people}</span><a class="grow" href="/${o.username}"><strong>${o.username}</strong></a><span class="muted small">${o.role}</span></div>`)}</div>`
            : ''
        }
        <p class="mt-1 small"><a href="/orgs/new">New organization</a></p>
      </aside>
      <section>
        <h3 class="mb-1">Recent workflow runs</h3>
        <div class="box">${
          runs.length === 0
            ? html`<div class="empty">No workflow runs yet. Add a workflow under <code>.cairn/workflows/</code> or <code>.github/workflows/</code> and push.</div>`
            : runs.map(
                (r) =>
                  html`<div class="box-row run-row">${statusIcon(r)}<div class="grow"><a class="title" href="/${r.repo_full_name}/actions/runs/${r.number}">${r.workflow_name}</a> <span class="muted">#${r.number}</span><div class="meta"><a href="/${r.repo_full_name}">${r.repo_full_name}</a> · ${r.event}${r.head_branch ? html` · ${icons.branch} ${r.head_branch}` : ''} · ${time(r.created_at)}</div></div><span class="muted small">${effectiveStatus(r)}</span></div>`,
              )
        }</div>
      </section>
    </div>`,
  })
})

dashboardRoutes.get('/explore', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')
  if (!user && !ctx.config.allowAnonymousRead) return c.redirect('/login?next=/explore')
  const q = (c.req.query('q') ?? '').trim().toLowerCase()
  let repos = await listVisibleRepos(ctx, user, 500)
  if (q)
    repos = repos.filter(
      (r) => r.full_name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q),
    )
  return page(c, {
    title: 'Explore',
    content: html`<div class="flex mb-2"><h2 class="grow">Explore repositories</h2>
      <form method="get" action="/explore" class="row"><input type="text" name="q" value="${q}" placeholder="Search repositories…"><button class="btn">Search</button></form></div>
      <div class="box">${
        repos.length === 0
          ? html`<div class="empty">No repositories found.</div>`
          : repos.map(
              (r) =>
                html`<div class="box-row"><div class="grow"><a href="/${r.full_name}"><strong>${r.full_name}</strong></a> ${r.is_private ? html`<span class="badge">${icons.lock} Private</span>` : html`<span class="badge">Public</span>`}<div class="meta">${r.description}${r.pushed_at ? html` · Updated ${time(r.pushed_at)}` : ''}</div></div></div>`,
            )
      }</div>`,
  })
})

async function newRepoForm(c: Ctx, opts: { error?: string; values?: Record<string, string> } = {}) {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const orgs = (await listUserOrgs(ctx, user.id)).filter(
    (o) => o.role === 'owner' || o.role === 'member',
  )
  const v = opts.values ?? {}
  return page(c, {
    title: 'New repository',
    containerClass: 'narrow',
    content: html`<h2>Create a new repository</h2>
      <p class="muted">A repository contains your project's files and history. Push an existing repository or start fresh with a README.</p>
      ${opts.error ? html`<div class="flash error">${opts.error}</div>` : ''}
      <form method="post" action="/new">
        ${csrfField(c.get('csrf'))}
        <div class="field" style="display:flex;gap:8px;align-items:flex-end">
          <div style="width:220px"><label>Owner</label><select name="owner">
            <option value="${user.username}" ${!v.owner || v.owner === user.username ? 'selected' : ''}>${user.username}</option>
            ${orgs.map((o) => html`<option value="${o.username}" ${v.owner === o.username ? 'selected' : ''}>${o.username}</option>`)}
          </select></div>
          <div style="font-size:20px;padding-bottom:6px">/</div>
          <div class="grow"><label>Repository name</label><input type="text" name="name" value="${v.name ?? ''}" required pattern="[A-Za-z0-9_.\\-]+" autofocus></div>
        </div>
        <div class="field"><label>Description <span class="muted">(optional)</span></label><input type="text" name="description" value="${v.description ?? ''}"></div>
        <div class="field checkbox"><input type="radio" name="visibility" value="private" id="vis-private" ${v.visibility !== 'public' ? 'checked' : ''}><div><label for="vis-private">Private</label><div class="hint">Only you, collaborators and organization members can see this repository.</div></div></div>
        <div class="field checkbox"><input type="radio" name="visibility" value="public" id="vis-public" ${v.visibility === 'public' ? 'checked' : ''}><div><label for="vis-public">Public</label><div class="hint">Every signed-in user${ctx.config.allowAnonymousRead ? ' (and anonymous visitors)' : ''} can see this repository.</div></div></div>
        <hr>
        <div class="field checkbox"><input type="checkbox" name="init_readme" value="1" id="init-readme" ${v.init_readme ? 'checked' : ''}><div><label for="init-readme">Initialize this repository with a README</label><div class="hint">Skip this if you're importing an existing repository.</div></div></div>
        <div class="field"><label>Default branch</label><input type="text" name="default_branch" value="${v.default_branch ?? 'main'}" style="width:200px"></div>
        <div class="form-actions"><button class="btn primary">Create repository</button></div>
      </form>`,
  })
}

dashboardRoutes.get('/new', requireUser, (c) => newRepoForm(c))

dashboardRoutes.post('/new', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const body = await c.req.parseBody()
  const values = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]))
  try {
    const ownerName = values.owner ?? user.username
    let ownerId = user.id
    if (ownerName !== user.username) {
      const org = await findUserByUsername(ctx, ownerName)
      if (org?.kind !== 'org') throw new HttpError(404, 'Organization not found')
      const role = await orgRole(ctx, org.id, user.id)
      if (!role && !user.is_admin) throw forbidden('You are not a member of that organization')
      ownerId = org.id
    }
    const repo = await createRepo(ctx, {
      ownerId,
      name: values.name ?? '',
      description: values.description ?? '',
      isPrivate: values.visibility !== 'public',
      defaultBranch: values.default_branch || 'main',
      initReadme: values.init_readme === '1',
      creator: {
        name: user.display_name || user.username,
        email: user.email ?? `${user.username}@users.noreply.cairn`,
      },
    })
    await seedDefaultLabels(ctx, repo.id)
    setFlash(c, 'success', `Repository ${repo.full_name} created.`)
    return c.redirect(`/${repo.full_name}`)
  } catch (err) {
    if (err instanceof HttpError) {
      const res = await newRepoForm(c, { error: err.message, values })
      return new Response(res.body, { status: err.status, headers: res.headers })
    }
    throw err
  }
})

dashboardRoutes.get('/docs', (c) => c.redirect('/docs/workflows'))

dashboardRoutes.get('/docs/:name', async (c) => {
  const name = c.req.param('name')
  const title = DOC_PAGES[name]
  if (!title) throw new HttpError(404, 'No such document')
  const md = await readFile(path.join(DOCS_DIR, `${name}.md`), 'utf8').catch(() => null)
  if (md === null) throw new HttpError(404, 'Documentation is not bundled with this build')
  return page(c, {
    title,
    content: html`<div class="two-col left-nav">
      <nav class="side-nav">${Object.entries(DOC_PAGES).map(([k, v]) => html`<a class="${k === name ? 'active' : ''}" href="/docs/${k}">${v}</a>`)}</nav>
      <div class="box"><div class="markdown-body">${raw(renderMarkdown(md))}</div></div>
    </div>`,
  })
})
