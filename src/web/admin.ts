import { Hono } from 'hono'
import { html } from 'hono/html'
import { requireAdmin, setFlash } from '../auth/middleware.ts'
import { ciStats } from '../ci/runs.ts'
import type { Ctx, Env } from '../http.ts'
import { HttpError, notFound } from '../lib/errors.ts'
import { countRepos } from '../services/repos.ts'
import {
  createRegistrationToken,
  deleteRunner,
  getRunner,
  listAllRunners,
  listRunners,
} from '../services/runners.ts'
import { deleteUserSessions } from '../services/sessions.ts'
import {
  createUser,
  deleteUser,
  findUserById,
  listUsers,
  setPassword,
  updateUser,
} from '../services/users.ts'
import { csrfField, time } from './components.ts'
import { page } from './layout.ts'
import { runnersPanel } from './settings.ts'

export const adminRoutes = new Hono<Env>()
adminRoutes.use('*', requireAdmin)

function nav(current: string) {
  const item = (key: string, label: string) =>
    html`<a class="${current === key ? 'active' : ''}" href="/admin${key ? `/${key}` : ''}">${label}</a>`
  return html`<nav class="side-nav">${item('', 'Overview')}${item('users', 'Users')}${item('runners', 'Runners')}</nav>`
}

function adminPage(c: Ctx, key: string, title: string, content: ReturnType<typeof html>) {
  return page(c, {
    title: `${title} · Admin`,
    content: html`<h2 class="mb-2">Site administration</h2><div class="two-col left-nav">${nav(key)}<div>${content}</div></div>`,
  })
}

adminRoutes.get('/', async (c) => {
  const ctx = c.get('ctx')
  const stats = await ciStats(ctx)
  const users = await listUsers(ctx, 'user')
  const orgs = await listUsers(ctx, 'org')
  const repos = await countRepos(ctx)
  const runners = await listAllRunners(ctx)
  const cfg = ctx.config
  return adminPage(
    c,
    '',
    'Overview',
    html`<div class="repo-grid mb-2">
      <div class="repo-card"><h3>${users.length}</h3><div class="muted">users</div></div>
      <div class="repo-card"><h3>${orgs.length}</h3><div class="muted">organizations</div></div>
      <div class="repo-card"><h3>${repos}</h3><div class="muted">repositories</div></div>
      <div class="repo-card"><h3>${runners.filter((r) => r.status !== 'offline').length}/${runners.length}</h3><div class="muted">runners online</div></div>
      <div class="repo-card"><h3>${stats.jobs_queued ?? 0}</h3><div class="muted">jobs queued</div></div>
      <div class="repo-card"><h3>${stats.jobs_in_progress ?? 0}</h3><div class="muted">jobs running</div></div>
    </div>
    <div class="box"><div class="box-header"><h3>Configuration</h3></div>
      <table class="data-table">
        <tr><td>Base URL</td><td><code>${cfg.baseUrl}</code></td></tr>
        <tr><td>Database</td><td><code>${ctx.db.kind}</code>${cfg.databaseAzureAdAuth ? ' (Entra ID auth)' : ''}</td></tr>
        <tr><td>Storage</td><td><code>${ctx.storage.kind}</code></td></tr>
        <tr><td>Repositories directory</td><td><code>${cfg.reposDir}</code></td></tr>
        <tr><td>Registration</td><td>${cfg.allowRegistration ? 'open' : 'admin-only'}</td></tr>
        <tr><td>Anonymous read</td><td>${cfg.allowAnonymousRead ? 'enabled' : 'disabled'}</td></tr>
        <tr><td>Microsoft Entra ID sign-in</td><td>${cfg.azureAuth ? html`enabled (tenant <code>${cfg.azureAuth.tenantId}</code>)` : 'not configured'}</td></tr>
        <tr><td>Secret key</td><td>${cfg.secretKeyGenerated ? html`<span class="text-danger">auto-generated — set CAIRN_SECRET_KEY</span>` : 'configured'}</td></tr>
      </table></div>`,
  )
})

adminRoutes.get('/users', async (c) => {
  const ctx = c.get('ctx')
  const users = await listUsers(ctx, 'all')
  return adminPage(
    c,
    'users',
    'Users',
    html`<div class="box mb-2"><div class="box-header"><h3>Create user</h3></div><div class="box-body"><form method="post" action="/admin/users" class="flex wrap">${csrfField(c.get('csrf'))}
      <input type="text" name="username" placeholder="username" required style="width:160px"><input type="email" name="email" placeholder="email" style="width:220px"><input type="password" name="password" placeholder="password (min 8)" required style="width:180px"><label class="checkbox" style="font-weight:400"><input type="checkbox" name="is_admin" value="1"> admin</label><button class="btn primary">Create</button></form></div></div>
    <div class="box"><table class="data-table"><thead><tr><th>Username</th><th>Kind</th><th>Email</th><th>Admin</th><th>Active</th><th>Created</th><th></th></tr></thead><tbody>
      ${users.map(
        (
          u,
        ) => html`<tr><td><a href="/${u.username}"><strong>${u.username}</strong></a>${u.external_provider ? html` <span class="badge">${u.external_provider}</span>` : ''}</td><td>${u.kind}</td><td>${u.email ?? ''}</td><td>${u.is_admin ? '✓' : ''}</td><td>${u.is_active ? '✓' : html`<span class="text-danger">disabled</span>`}</td><td>${time(u.created_at)}</td>
        <td>${u.kind === 'user' ? html`<a class="btn sm" href="/admin/users/${u.id}">Edit</a>` : ''}</td></tr>`,
      )}
    </tbody></table></div>`,
  )
})

adminRoutes.post('/users', async (c) => {
  const ctx = c.get('ctx')
  const body = await c.req.parseBody()
  await createUser(ctx, {
    username: String(body.username ?? ''),
    email: String(body.email ?? '') || null,
    password: String(body.password ?? ''),
    isAdmin: body.is_admin === '1',
  })
  setFlash(c, 'success', 'User created.')
  return c.redirect('/admin/users')
})

adminRoutes.get('/users/:id', async (c) => {
  const ctx = c.get('ctx')
  const u = await findUserById(ctx, Number(c.req.param('id')))
  if (u?.kind !== 'user') throw notFound()
  const me = c.get('user')!
  return adminPage(
    c,
    'users',
    u.username,
    html`<div class="box"><div class="box-header"><h3>${u.username}</h3></div><div class="box-body">
      <form method="post" action="/admin/users/${u.id}">${csrfField(c.get('csrf'))}
        <div class="field"><label>Email</label><input type="email" name="email" value="${u.email ?? ''}"></div>
        <div class="field"><label>Display name</label><input type="text" name="display_name" value="${u.display_name ?? ''}"></div>
        <div class="field checkbox"><input type="checkbox" name="is_admin" value="1" id="adm" ${u.is_admin ? 'checked' : ''} ${u.id === me.id ? 'disabled' : ''}><label for="adm">Site administrator</label></div>
        <div class="field checkbox"><input type="checkbox" name="is_active" value="1" id="act" ${u.is_active ? 'checked' : ''} ${u.id === me.id ? 'disabled' : ''}><label for="act">Active (unchecking signs the user out and blocks sign-in)</label></div>
        <div class="field"><label>Reset password</label><input type="password" name="password" placeholder="leave blank to keep" autocomplete="new-password"></div>
        <button class="btn primary">Save</button></form></div></div>
      ${u.id !== me.id ? html`<div class="box mt-2" style="border-color:var(--danger)"><div class="box-row"><div class="grow"><strong>Delete user</strong><div class="meta">Also deletes repositories they own.</div></div><form method="post" action="/admin/users/${u.id}/delete" data-confirm="Delete ${u.username} and their repositories?">${csrfField(c.get('csrf'))}<button class="btn danger">Delete</button></form></div></div>` : ''}`,
  )
})

adminRoutes.post('/users/:id', async (c) => {
  const ctx = c.get('ctx')
  const u = await findUserById(ctx, Number(c.req.param('id')))
  if (!u) throw notFound()
  const me = c.get('user')!
  const body = await c.req.parseBody()
  const patch: Parameters<typeof updateUser>[2] = {
    email: String(body.email ?? ''),
    displayName: String(body.display_name ?? ''),
  }
  if (u.id !== me.id) {
    patch.isAdmin = body.is_admin === '1'
    patch.isActive = body.is_active === '1'
  }
  await updateUser(ctx, u.id, patch)
  if (body.password) await setPassword(ctx, u.id, String(body.password))
  if (patch.isActive === false || body.password) await deleteUserSessions(ctx, u.id)
  setFlash(c, 'success', 'User updated.')
  return c.redirect(`/admin/users/${u.id}`)
})

adminRoutes.post('/users/:id/delete', async (c) => {
  const ctx = c.get('ctx')
  const u = await findUserById(ctx, Number(c.req.param('id')))
  if (!u) throw notFound()
  if (u.id === c.get('user')!.id) throw new HttpError(400, 'You cannot delete yourself')
  const { listReposForOwner, deleteRepo } = await import('../services/repos.ts')
  for (const r of await listReposForOwner(ctx, u.id, c.get('user'))) await deleteRepo(ctx, r)
  await deleteUser(ctx, u.id)
  setFlash(c, 'success', `User ${u.username} deleted.`)
  return c.redirect('/admin/users')
})

adminRoutes.get('/runners', async (c) => {
  const ctx = c.get('ctx')
  const site = await listRunners(ctx, { kind: 'site', id: null })
  const all = await listAllRunners(ctx)
  const others = all.filter((r) => r.scope_kind !== 'site')
  return adminPage(
    c,
    'runners',
    'Runners',
    html`${runnersPanel(c, '/admin/runners', site, 'Site-wide', null)}
      <div class="box mt-2"><div class="box-header"><h3>Owner and repository runners</h3></div>
        ${others.length ? others.map((r) => html`<div class="box-row"><span class="dot ${r.status}"></span><div class="grow"><strong>${r.name}</strong> <span class="muted small">${r.scope_kind}: ${r.scope_name ?? ''}</span><div class="mt-1">${r.labels.map((l) => html`<span class="badge">${l}</span> `)}</div></div><span class="muted small">${r.status}${r.last_seen_at ? html` · ${time(r.last_seen_at)}` : ''}</span><form method="post" action="/admin/runners/${r.id}/delete" data-confirm="Remove runner ${r.name}?">${csrfField(c.get('csrf'))}<button class="btn sm danger">Remove</button></form></div>`) : html`<div class="empty">None.</div>`}
      </div>`,
  )
})

adminRoutes.post('/runners/token', async (c) => {
  const ctx = c.get('ctx')
  const reg = await createRegistrationToken(ctx, { kind: 'site', id: null }, c.get('user')!.id)
  const site = await listRunners(ctx, { kind: 'site', id: null })
  return adminPage(
    c,
    'runners',
    'Runners',
    runnersPanel(c, '/admin/runners', site, 'Site-wide', reg),
  )
})

adminRoutes.post('/runners/:id/delete', async (c) => {
  const ctx = c.get('ctx')
  const runner = await getRunner(ctx, Number(c.req.param('id')))
  if (!runner) throw notFound()
  await deleteRunner(ctx, runner.id)
  return c.redirect('/admin/runners')
})
