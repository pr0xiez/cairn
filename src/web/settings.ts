import { Hono } from 'hono'
import { html } from 'hono/html'
import { setFlash, withRepo } from '../auth/middleware.ts'
import type { Ctx, Env } from '../http.ts'
import { HttpError, notFound } from '../lib/errors.ts'
import {
  deleteRepo,
  listCollaborators,
  removeCollaborator,
  renameRepo,
  setCollaborator,
  updateRepo,
} from '../services/repos.ts'
import {
  createRegistrationToken,
  deleteRunner,
  getRunner,
  listRunners,
} from '../services/runners.ts'
import { deleteSecret, listSecrets, setSecret } from '../services/secrets.ts'
import type { Permission } from '../services/types.ts'
import { findUserByUsername } from '../services/users.ts'
import { csrfField, time } from './components.ts'
import { repoBase as base, repoPage } from './repo-shared.ts'

export const settingsRoutes = new Hono<Env>()
settingsRoutes.use('*', withRepo('admin'))

function nav(c: Ctx, current: string) {
  const b = `${base(c.get('repo'))}/settings`
  const item = (key: string, label: string) =>
    html`<a class="${current === key ? 'active' : ''}" href="${b}${key ? `/${key}` : ''}">${label}</a>`
  return html`<nav class="side-nav">${item('', 'General')}${item('collaborators', 'Collaborators')}${item('secrets', 'Secrets')}${item('runners', 'Runners')}</nav>`
}

function settingsPage(c: Ctx, key: string, title: string, content: ReturnType<typeof html>) {
  return repoPage(
    c,
    'settings',
    title,
    html`<div class="two-col left-nav">${nav(c, key)}<div>${content}</div></div>`,
  )
}

settingsRoutes.get('/', async (c) => {
  const repo = c.get('repo')
  const b = base(repo)
  return settingsPage(
    c,
    '',
    'Settings',
    html`<div class="box"><div class="box-header"><h3>General</h3></div><div class="box-body">
      <form method="post" action="${b}/settings">${csrfField(c.get('csrf'))}
        <div class="field"><label>Repository name</label><input type="text" name="name" value="${repo.name}" required pattern="[A-Za-z0-9_.\\-]+"><div class="hint">Renaming changes clone URLs; existing checkouts must update their remote.</div></div>
        <div class="field"><label>Description</label><input type="text" name="description" value="${repo.description}"></div>
        <div class="field"><label>Default branch</label><input type="text" name="default_branch" value="${repo.default_branch}" style="width:240px"></div>
        <div class="field checkbox"><input type="checkbox" name="is_private" value="1" id="priv" ${repo.is_private ? 'checked' : ''}><div><label for="priv">Private</label><div class="hint">Only collaborators and organization members can see this repository.</div></div></div>
        <button class="btn primary">Save changes</button>
      </form></div></div>
      <div class="box mt-2" style="border-color:var(--danger)"><div class="box-header"><h3 class="text-danger">Danger zone</h3></div>
        <div class="box-row"><div class="grow"><strong>${repo.is_archived ? 'Unarchive' : 'Archive'} this repository</strong><div class="meta">Archived repositories are read-only.</div></div><form method="post" action="${b}/settings/archive">${csrfField(c.get('csrf'))}<input type="hidden" name="archived" value="${repo.is_archived ? '0' : '1'}"><button class="btn danger">${repo.is_archived ? 'Unarchive' : 'Archive'}</button></form></div>
        <div class="box-row"><div class="grow"><strong>Delete this repository</strong><div class="meta">This permanently deletes the git data, issues, pull requests and workflow runs.</div></div><form method="post" action="${b}/settings/delete" data-confirm="Delete ${repo.full_name}? This cannot be undone.">${csrfField(c.get('csrf'))}<input type="text" name="confirm" placeholder="Type ${repo.name} to confirm" required style="width:220px;display:inline-block;margin-right:8px"><button class="btn danger">Delete</button></form></div>
      </div>`,
  )
})

settingsRoutes.post('/', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  const newName = String(body.name ?? repo.name).trim()
  await updateRepo(ctx, repo.id, {
    description: String(body.description ?? ''),
    isPrivate: body.is_private === '1',
    defaultBranch: String(body.default_branch ?? repo.default_branch).trim() || repo.default_branch,
  })
  const git = ctx.gitRepo(repo)
  const db = String(body.default_branch ?? '').trim()
  if (db && db !== repo.default_branch && (await git.branchExists(db))) await git.setHeadBranch(db)
  if (newName !== repo.name) await renameRepo(ctx, repo, newName)
  setFlash(c, 'success', 'Settings saved.')
  return c.redirect(`/${repo.owner_name}/${newName}/settings`)
})

settingsRoutes.post('/archive', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  await updateRepo(ctx, repo.id, { isArchived: body.archived === '1' })
  return c.redirect(`${base(repo)}/settings`)
})

settingsRoutes.post('/delete', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  if (String(body.confirm ?? '') !== repo.name)
    throw new HttpError(400, 'Confirmation text did not match the repository name')
  await deleteRepo(ctx, repo)
  setFlash(c, 'success', `Repository ${repo.full_name} deleted.`)
  return c.redirect(`/${repo.owner_name}`)
})

settingsRoutes.get('/collaborators', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const collabs = await listCollaborators(ctx, repo.id)
  const b = base(repo)
  return settingsPage(
    c,
    'collaborators',
    'Collaborators',
    html`<div class="box"><div class="box-header"><h3>Collaborators</h3></div>
      ${collabs.map((cl) => html`<div class="box-row"><a class="grow" href="/${cl.username}"><strong>${cl.username}</strong></a><form method="post" action="${b}/settings/collaborators" class="row">${csrfField(c.get('csrf'))}<input type="hidden" name="username" value="${cl.username}"><select name="permission" onchange="this.form.submit()">${(['read', 'write', 'admin'] as const).map((p) => html`<option value="${p}" ${cl.permission === p ? 'selected' : ''}>${p}</option>`)}</select></form><form method="post" action="${b}/settings/collaborators/remove">${csrfField(c.get('csrf'))}<input type="hidden" name="user_id" value="${cl.user_id}"><button class="btn sm danger">Remove</button></form></div>`)}
      <div class="box-row"><form method="post" action="${b}/settings/collaborators" class="row grow">${csrfField(c.get('csrf'))}<input type="text" name="username" placeholder="Username" required><select name="permission" style="width:auto"><option value="read">read</option><option value="write" selected>write</option><option value="admin">admin</option></select><button class="btn primary">Add collaborator</button></form></div>
      </div>
      ${repo.owner_kind === 'org' ? html`<p class="muted small mt-1">Members of <strong>${repo.owner_name}</strong> already have write access; organization owners have admin access.</p>` : ''}`,
  )
})

settingsRoutes.post('/collaborators', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  const user = await findUserByUsername(ctx, String(body.username ?? ''))
  if (user?.kind !== 'user') throw notFound('No such user')
  await setCollaborator(ctx, repo.id, user.id, String(body.permission ?? 'write') as Permission)
  return c.redirect(`${base(repo)}/settings/collaborators`)
})

settingsRoutes.post('/collaborators/remove', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  await removeCollaborator(ctx, repo.id, Number(body.user_id))
  return c.redirect(`${base(repo)}/settings/collaborators`)
})

export function secretsPanel(
  c: Ctx,
  actionUrl: string,
  secrets: { name: string; updated_at: Date }[],
  scopeLabel: string,
) {
  return html`<div class="box"><div class="box-header"><h3>${scopeLabel} secrets</h3><span class="spacer"></span><span class="muted small">Encrypted at rest; exposed to jobs as environment variables.</span></div>
    ${secrets.map((s) => html`<div class="box-row"><code class="grow">${s.name}</code><span class="muted small">Updated ${time(s.updated_at)}</span><form method="post" action="${actionUrl}/delete" data-confirm="Delete secret ${s.name}?">${csrfField(c.get('csrf'))}<input type="hidden" name="name" value="${s.name}"><button class="btn sm danger">Delete</button></form></div>`)}
    <div class="box-row"><form method="post" action="${actionUrl}" class="grow">${csrfField(c.get('csrf'))}<div class="flex"><input type="text" name="name" placeholder="SECRET_NAME" required pattern="[A-Za-z_][A-Za-z0-9_]*" style="width:220px"><textarea name="value" placeholder="Value" required style="min-height:36px;flex:1"></textarea><button class="btn primary">Add secret</button></div></form></div>
  </div>`
}

settingsRoutes.get('/secrets', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const secrets = await listSecrets(ctx, { kind: 'repo', id: repo.id })
  return settingsPage(
    c,
    'secrets',
    'Secrets',
    html`${secretsPanel(c, `${base(repo)}/settings/secrets`, secrets, 'Repository')}<p class="muted small mt-1">Owner-level secrets (from ${repo.owner_kind === 'org' ? 'the organization' : 'your user'} settings) are also available; repository secrets take precedence.</p>`,
  )
})

settingsRoutes.post('/secrets', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  await setSecret(
    ctx,
    { kind: 'repo', id: repo.id },
    String(body.name ?? ''),
    String(body.value ?? ''),
    c.get('user')!.id,
  )
  setFlash(c, 'success', 'Secret saved.')
  return c.redirect(`${base(repo)}/settings/secrets`)
})

settingsRoutes.post('/secrets/delete', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  await deleteSecret(ctx, { kind: 'repo', id: repo.id }, String(body.name ?? ''))
  return c.redirect(`${base(repo)}/settings/secrets`)
})

export function runnersPanel(
  c: Ctx,
  actionUrl: string,
  runners: Awaited<ReturnType<typeof listRunners>>,
  scopeLabel: string,
  reg: { token: string; expiresAt: Date } | null,
) {
  const ctx = c.get('ctx')
  return html`${
    reg
      ? html`<div class="token-reveal"><strong>Registration token</strong> <span class="muted small">(valid until ${reg.expiresAt.toISOString().slice(11, 16)} UTC, shown once)</span>
        <pre class="cmd" style="margin:8px 0 0">cairn-runner register --url ${ctx.config.baseUrl} --token ${reg.token} --labels self-hosted,linux
cairn-runner run</pre>
        <div class="muted small mt-1">Or with Docker: <code>docker run -d -e CAIRN_URL=${ctx.config.baseUrl} -e CAIRN_REGISTRATION_TOKEN=${reg.token} -e CAIRN_RUNNER_LABELS=self-hosted,linux &lt;registry&gt;/cairn-runner</code></div></div>`
      : ''
  }
    <div class="box"><div class="box-header"><h3>${scopeLabel} runners</h3><span class="spacer"></span><form method="post" action="${actionUrl}/token">${csrfField(c.get('csrf'))}<button class="btn primary sm">New runner</button></form></div>
    ${runners.length ? runners.map((r) => html`<div class="box-row runner-row"><span class="dot ${r.status}"></span><div class="grow"><strong>${r.name}</strong> <span class="muted small">${r.os ?? ''} ${r.arch ?? ''} ${r.version ? `v${r.version}` : ''}${r.hostname ? ` · ${r.hostname}` : ''}</span><div class="labels mt-1">${r.labels.map((l) => html`<span class="badge">${l}</span>`)}</div></div><span class="muted small">${r.status}${r.last_seen_at ? html` · seen ${time(r.last_seen_at)}` : ' · never connected'}</span><form method="post" action="${actionUrl}/${r.id}/delete" data-confirm="Remove runner ${r.name}? It will no longer be able to pick up jobs.">${csrfField(c.get('csrf'))}<button class="btn sm danger">Remove</button></form></div>`) : html`<div class="empty">No runners registered at this level. Click <strong>New runner</strong> to get a registration token.</div>`}
    </div>
    <div class="help-block mt-2"><strong>How it works:</strong> a runner registers once with a short-lived registration token, receives its own long-lived token, and then long-polls the server for jobs whose <code>runs-on</code> labels are a subset of its labels. See <code>docs/runners.md</code>.</div>`
}

settingsRoutes.get('/runners', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const runners = await listRunners(ctx, { kind: 'repo', id: repo.id })
  return settingsPage(
    c,
    'runners',
    'Runners',
    runnersPanel(c, `${base(repo)}/settings/runners`, runners, 'Repository', null),
  )
})

settingsRoutes.post('/runners/token', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const reg = await createRegistrationToken(ctx, { kind: 'repo', id: repo.id }, c.get('user')!.id)
  const runners = await listRunners(ctx, { kind: 'repo', id: repo.id })
  return settingsPage(
    c,
    'runners',
    'Runners',
    runnersPanel(c, `${base(repo)}/settings/runners`, runners, 'Repository', reg),
  )
})

settingsRoutes.post('/runners/:id/delete', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const runner = await getRunner(ctx, Number(c.req.param('id')))
  if (runner?.scope_kind !== 'repo' || runner.scope_id !== repo.id) throw notFound()
  await deleteRunner(ctx, runner.id)
  return c.redirect(`${base(repo)}/settings/runners`)
})
