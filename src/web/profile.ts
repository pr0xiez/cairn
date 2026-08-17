import { Hono } from 'hono'
import { html } from 'hono/html'
import type { Env } from '../http.ts'
import { notFound } from '../lib/errors.ts'
import { listOrgMembers, orgRole } from '../services/orgs.ts'
import { listReposForOwner } from '../services/repos.ts'
import { findUserByUsername, RESERVED_NAMES } from '../services/users.ts'
import { avatar, icons, time } from './components.ts'
import { page } from './layout.ts'

export const profileRoutes = new Hono<Env>()

profileRoutes.get('/:owner', async (c) => {
  const ctx = c.get('ctx')
  const name = c.req.param('owner')
  if (RESERVED_NAMES.has(name.toLowerCase())) throw notFound()
  const owner = await findUserByUsername(ctx, name)
  if (!owner) throw notFound('User not found')
  const viewer = c.get('user')
  if (!viewer && !ctx.config.allowAnonymousRead) return c.redirect(`/login?next=/${name}`)
  const repos = await listReposForOwner(ctx, owner.id, viewer)
  const isOrg = owner.kind === 'org'
  const members = isOrg ? await listOrgMembers(ctx, owner.id) : []
  const role = isOrg ? await orgRole(ctx, owner.id, viewer?.id) : null
  const canAdmin =
    !!viewer && (viewer.is_admin || role === 'owner' || (!isOrg && viewer.id === owner.id))
  return page(c, {
    title: owner.username,
    content: html`<div class="two-col" style="grid-template-columns: 280px 1fr">
      <aside>
        <div class="flex" style="flex-direction:column;align-items:flex-start;gap:8px">
          ${avatar(owner.username, 'xl')}
          <h2 style="margin:0">${owner.display_name ?? owner.username}</h2>
          <div class="muted">${owner.username}${isOrg ? ' · Organization' : ''}</div>
          ${owner.bio ? html`<p>${owner.bio}</p>` : ''}
          <div class="muted small">Joined ${time(owner.created_at)}</div>
          ${canAdmin && isOrg ? html`<a class="btn sm" href="/orgs/${owner.username}/settings">${icons.gear} Organization settings</a>` : ''}
          ${canAdmin && !isOrg && viewer?.id === owner.id ? html`<a class="btn sm" href="/settings">${icons.gear} Edit profile</a>` : ''}
        </div>
        ${
          isOrg
            ? html`<h4 class="mt-2">People <span class="muted">(${members.length})</span></h4><div class="flex wrap">${members.map((m) => html`<a href="/${m.username}" title="${m.username} (${m.role})">${avatar(m.username)}</a>`)}</div>`
            : ''
        }
      </aside>
      <section>
        <div class="flex mb-1"><h3 class="grow">Repositories <span class="muted">(${repos.length})</span></h3>${viewer && (canAdmin || role) ? html`<a class="btn sm primary" href="/new">New</a>` : ''}</div>
        <div class="box">${
          repos.length === 0
            ? html`<div class="empty">No repositories to show.</div>`
            : repos.map(
                (r) =>
                  html`<div class="box-row"><div class="grow"><a href="/${r.full_name}"><strong>${r.name}</strong></a> ${r.is_private ? html`<span class="badge">${icons.lock} Private</span>` : html`<span class="badge">Public</span>`}<div class="meta">${r.description}${r.pushed_at ? html` · Updated ${time(r.pushed_at)}` : ''}</div></div></div>`,
              )
        }</div>
      </section>
    </div>`,
  })
})
