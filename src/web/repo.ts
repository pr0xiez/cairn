import path from 'node:path'
import { Hono } from 'hono'
import { html, raw } from 'hono/html'
import { assertPerm, setFlash, withRepo } from '../auth/middleware.ts'
import { latestRunsForSha } from '../ci/runs.ts'
import { diffStat, parseUnifiedDiff } from '../git/diff.ts'
import {
  type Commit,
  type GitRepo,
  isBinaryBuffer,
  isSafeRefName,
  type TreeEntry,
} from '../git/repo.ts'
import type { Ctx, Env } from '../http.ts'
import { badRequest, notFound } from '../lib/errors.ts'
import { findOpenPull } from '../services/pulls.ts'
import type { RepoWithOwner } from '../services/types.ts'
import { actionsRoutes } from './actions.ts'
import {
  avatar,
  bytes,
  csrfField,
  diffView,
  fileIcon,
  icons,
  shortSha,
  statusIcon,
  time,
} from './components.ts'
import { issuesRoutes, labelsRoutes } from './issues.ts'
import { renderMarkdown } from './markdown.ts'
import { pullsRoutes } from './pulls.ts'
import { repoBase as base, encPath, encRef, repoPage, restAfter } from './repo-shared.ts'
import { settingsRoutes } from './settings.ts'

export const repoRoutes = new Hono<Env>()

repoRoutes.use('*', withRepo('read'))
repoRoutes.route('/issues', issuesRoutes)
repoRoutes.route('/pulls', pullsRoutes)
repoRoutes.route('/actions', actionsRoutes)
repoRoutes.route('/settings', settingsRoutes)
repoRoutes.route('/labels', labelsRoutes)

async function resolveRefPath(_c: Ctx, git: GitRepo, rest: string, repo: RepoWithOwner) {
  if (!rest) {
    const sha = await git.resolve(repo.default_branch)
    return sha ? { ref: repo.default_branch, path: '', sha } : null
  }
  return git.splitRefAndPath(rest)
}

async function branchSelector(
  git: GitRepo,
  repo: RepoWithOwner,
  current: string,
  kind: 'tree' | 'commits',
  filePath = '',
) {
  const branches = await git.listBranches()
  const tags = await git.listTags()
  const b = base(repo)
  const url = (ref: string) =>
    `${b}/${kind}/${encRef(ref)}${filePath ? `/${encPath(filePath)}` : ''}`
  return html`<select class="branch-select" onchange="location.href=this.value" aria-label="Switch branches or tags">
    <optgroup label="Branches">${branches.map((br) => html`<option value="${url(br.name)}" ${br.name === current ? 'selected' : ''}>${br.name}</option>`)}</optgroup>
    ${tags.length ? html`<optgroup label="Tags">${tags.map((t) => html`<option value="${url(t.name)}" ${t.name === current ? 'selected' : ''}>${t.name}</option>`)}</optgroup>` : ''}
    ${!branches.some((x) => x.name === current) && !tags.some((x) => x.name === current) ? html`<option selected value="${url(current)}">${current.slice(0, 12)}</option>` : ''}
  </select>`
}

function breadcrumb(repo: RepoWithOwner, ref: string, filePath: string, isBlob: boolean) {
  const b = base(repo)
  const parts = filePath.split('/').filter(Boolean)
  const crumbs = [html`<a href="${b}/tree/${encRef(ref)}">${repo.name}</a>`]
  parts.forEach((p, i) => {
    const sub = parts.slice(0, i + 1).join('/')
    const last = i === parts.length - 1
    crumbs.push(
      html`<span class="sep">/</span>${last ? html`<strong>${p}</strong>` : html`<a href="${b}/tree/${encRef(ref)}/${encPath(sub)}">${p}</a>`}`,
    )
  })
  void isBlob
  return html`<span class="breadcrumb">${crumbs}</span>`
}

function commitLine(repo: RepoWithOwner, commit: Commit) {
  const b = base(repo)
  return html`<div class="latest-commit">${avatar(commit.authorName)}<strong>${commit.authorName}</strong><a class="msg" href="${b}/commit/${commit.sha}" title="${commit.subject}">${commit.subject}</a><a class="mono muted" href="${b}/commit/${commit.sha}">${shortSha(commit.sha)}</a><span class="muted">${time(commit.authorDate)}</span></div>`
}

async function treeTable(
  git: GitRepo,
  repo: RepoWithOwner,
  ref: string,
  dir: string,
  entries: TreeEntry[],
) {
  const b = base(repo)
  const parentLink = dir
    ? html`<tr><td class="icon"></td><td class="name" colspan="3"><a href="${b}/tree/${encRef(ref)}${dir.includes('/') ? `/${encPath(dir.slice(0, dir.lastIndexOf('/')))}` : ''}">..</a></td></tr>`
    : ''
  // Last-commit-per-entry is expensive; only computed for small directories.
  const withCommits = entries.length <= 60
  const rows = []
  for (const e of entries) {
    const href = `${b}/${e.type === 'tree' ? 'tree' : 'blob'}/${encRef(ref)}/${encPath(e.path)}`
    const last = withCommits ? await git.lastCommitFor(ref, e.path) : null
    rows.push(
      html`<tr><td class="icon">${fileIcon(e.type)}</td><td class="name"><a href="${href}">${e.name}${e.type === 'commit' ? ` @ ${e.sha.slice(0, 7)}` : ''}</a></td><td class="msg">${last ? html`<a class="muted" href="${b}/commit/${last.sha}">${last.subject}</a>` : ''}</td><td class="age">${last ? time(last.authorDate) : ''}</td></tr>`,
    )
  }
  return html`<table class="tree-table"><tbody>${parentLink}${rows}</tbody></table>`
}

async function readmeBox(git: GitRepo, repo: RepoWithOwner, ref: string, dir: string) {
  const entries = await git.listDir(ref, dir)
  const hit = entries.find(
    (e) => e.type === 'blob' && /^readme(\.(md|markdown|txt))?$/i.test(e.name),
  )
  if (!hit) return html``
  const buf = await git.readBlob(ref, hit.path, 2 * 1024 * 1024)
  if (!buf) return html``
  const b = base(repo)
  const isMd = /\.(md|markdown)$/i.test(hit.name)
  const body = isMd
    ? raw(
        renderMarkdown(buf.toString('utf8'), {
          baseHref: `${b}/blob/${encRef(ref)}/${dir ? `${encPath(dir)}/` : ''}`,
        }),
      )
    : html`<pre style="white-space:pre-wrap">${buf.toString('utf8')}</pre>`
  return html`<div class="box mt-2"><div class="box-header"><h3>${hit.name}</h3></div><div class="markdown-body">${body}</div></div>`
}

function emptyRepo(c: Ctx, repo: RepoWithOwner) {
  const ctx = c.get('ctx')
  const url = `${ctx.config.baseUrl}/${repo.owner_name}/${repo.name}.git`
  const user = c.get('user')
  return html`<div class="box"><div class="box-body">
    <h3>Quick setup — push your code to this repository</h3>
    <p class="muted">Authenticate over HTTPS with your username and a <a href="/settings/tokens">personal access token</a>.</p>
    <h4 class="mt-2">Create a new repository on the command line</h4>
    <pre class="cmd">echo "# ${repo.name}" &gt;&gt; README.md
git init
git add README.md
git commit -m "Initial commit"
git branch -M ${repo.default_branch}
git remote add origin ${url}
git push -u origin ${repo.default_branch}</pre>
    <h4 class="mt-2">Push an existing repository from the command line</h4>
    <pre class="cmd">git remote add origin ${url}
git push -u origin --all
git push -u origin --tags</pre>
    ${user ? html`<p class="muted small">Signed in as <strong>${user.username}</strong>. Use a token as the password when git prompts.</p>` : ''}
  </div></div>`
}

repoRoutes.get('/', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  if (await git.isEmpty()) {
    return repoPage(
      c,
      'code',
      repo.name,
      html`${repo.description ? html`<p class="muted">${repo.description}</p>` : ''}${emptyRepo(c, repo)}`,
    )
  }
  return renderTree(c, git, repo, '')
})

repoRoutes.get('/tree/*', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  return renderTree(c, ctx.gitRepo(repo), repo, restAfter(c, 'tree'))
})

async function renderTree(c: Ctx, git: GitRepo, repo: RepoWithOwner, rest: string) {
  const ctx = c.get('ctx')
  const resolved = await resolveRefPath(c, git, rest, repo)
  if (!resolved) throw notFound('Ref not found')
  const { ref, path: dir, sha } = resolved
  const b = base(repo)
  if (dir) {
    const t = await git.objectType(sha, dir)
    if (t === 'blob') return c.redirect(`${b}/blob/${encRef(ref)}/${encPath(dir)}`)
    if (!t) throw notFound('Path not found')
  }
  const entries = await git.lsTree(sha, dir)
  const latest = await git.lastCommitFor(sha, dir)
  const branches = await git.listBranches()
  const tags = await git.listTags()
  const commitCount = await git.commitCount(sha)
  const cloneUrl = `${ctx.config.baseUrl}${b}.git`
  const runs = latest ? await latestRunsForSha(ctx, repo.id, latest.sha) : []
  const isRoot = !dir
  const content = html`<div class="${isRoot ? 'two-col' : ''}">
    <div>
      <div class="file-nav">
        ${await branchSelector(git, repo, ref, 'tree', dir)}
        ${dir ? breadcrumb(repo, ref, dir, false) : html`<a class="btn sm" href="${b}/branches">${icons.branch} ${branches.length} branch${branches.length === 1 ? '' : 'es'}</a><a class="btn sm" href="${b}/tags">${icons.tag} ${tags.length} tag${tags.length === 1 ? '' : 's'}</a>`}
        <span class="grow"></span>
        ${isRoot ? html`<a class="btn sm" href="${b}/commits/${encRef(ref)}">${icons.commit} ${commitCount} commits</a>` : ''}
        ${c.get('perm') !== 'read' && !repo.is_archived && isRoot ? html`<a class="btn sm" href="${b}/compare">Compare</a>` : ''}
        ${isRoot ? html`<details style="position:relative"><summary class="btn sm primary">Code ▾</summary><div class="box" style="position:absolute;right:0;z-index:5;width:380px;padding:12px;margin-top:4px;background:var(--bg)"><label>Clone with HTTPS</label><div class="clone-box"><input type="text" readonly value="${cloneUrl}" onclick="this.select()"><button class="btn" data-copy="${cloneUrl}">Copy</button></div><div class="hint mt-1 small muted">Use a personal access token as the password.</div><hr><a href="${b}/archive/${encRef(ref)}.zip">Download ZIP</a> · <a href="${b}/archive/${encRef(ref)}.tar.gz">Download tar.gz</a></div></details>` : ''}
      </div>
      <div class="box">
        ${latest ? html`<div class="flex" style="gap:0">${commitLine(repo, latest)}${runs.length ? html`<span style="padding:0 12px;background:var(--bg-subtle);border-bottom:1px solid var(--border)">${runs.map((r) => html`<a href="${b}/actions/runs/${r.number}" title="${r.workflow_name}">${statusIcon(r)}</a>`)}</span>` : ''}</div>` : ''}
        ${await treeTable(git, repo, ref, dir, entries)}
      </div>
      ${await readmeBox(git, repo, sha, dir)}
    </div>
    ${
      isRoot
        ? html`<aside class="sidebar">
          <h3>About</h3>
          <p>${repo.description || html`<span class="muted">No description provided.</span>`}</p>
          <div class="stat">${icons.commit} <a href="${b}/commits/${encRef(ref)}"><strong>${commitCount}</strong> commits</a></div>
          <div class="stat">${icons.branch} <a href="${b}/branches"><strong>${branches.length}</strong> branches</a></div>
          <div class="stat">${icons.tag} <a href="${b}/tags"><strong>${tags.length}</strong> tags</a></div>
          <div class="stat">${icons.play} <a href="${b}/actions">Actions</a></div>
          <hr>
          <div class="stat muted small">Default branch: <code>${repo.default_branch}</code></div>
          ${repo.pushed_at ? html`<div class="stat muted small">Last push ${time(repo.pushed_at)}</div>` : ''}
        </aside>`
        : ''
    }
  </div>`
  return repoPage(c, 'code', dir ? `${dir} at ${ref}` : repo.name, content)
}

repoRoutes.get('/blob/*', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const resolved = await resolveRefPath(c, git, restAfter(c, 'blob'), repo)
  if (!resolved?.path) throw notFound('File not found')
  const { ref, path: filePath, sha } = resolved
  const b = base(repo)
  const type = await git.objectType(sha, filePath)
  if (type === 'tree') return c.redirect(`${b}/tree/${encRef(ref)}/${encPath(filePath)}`)
  if (type !== 'blob') throw notFound('File not found')
  const size = (await git.blobSize(sha, filePath)) ?? 0
  const tooBig = size > ctx.config.maxRenderBytes
  const buf = tooBig ? null : await git.readBlob(sha, filePath)
  const binary = buf ? isBinaryBuffer(buf) : false
  const rawUrl = `${b}/raw/${encRef(ref)}/${encPath(filePath)}`
  const ext = path.extname(filePath).toLowerCase()
  const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.bmp'].includes(ext)
  const isMd = ['.md', '.markdown'].includes(ext)
  const wantRaw = c.req.query('plain') === '1'
  const latest = await git.lastCommitFor(sha, filePath)
  let body: ReturnType<typeof html>
  if (tooBig)
    body = html`<div class="empty">This file is ${bytes(size)} — too large to display. <a href="${rawUrl}">View raw</a></div>`
  else if (isImage)
    body = html`<div class="empty"><img src="${rawUrl}" alt="${filePath}" style="max-height:600px"></div>`
  else if (binary)
    body = html`<div class="empty">Binary file (${bytes(size)}). <a href="${rawUrl}">Download</a></div>`
  else if (isMd && !wantRaw)
    body = html`<div class="markdown-body">${raw(renderMarkdown(buf!.toString('utf8'), { baseHref: `${b}/blob/${encRef(ref)}/${filePath.includes('/') ? `${encPath(filePath.slice(0, filePath.lastIndexOf('/')))}/` : ''}` }))}</div>`
  else {
    const text = buf!.toString('utf8')
    const lines = text.split('\n')
    if (lines[lines.length - 1] === '') lines.pop()
    body = html`<table class="code-table"><tbody>${lines.map((l, i) => html`<tr id="L${i + 1}"><td class="ln"><a href="#L${i + 1}">${i + 1}</a></td><td class="line">${l}</td></tr>`)}</tbody></table>`
  }
  const lineCount = buf && !binary ? buf.toString('utf8').split('\n').length : 0
  return repoPage(
    c,
    'code',
    `${filePath} at ${ref}`,
    html`<div class="file-nav">${await branchSelector(git, repo, ref, 'tree', filePath)}${breadcrumb(repo, ref, filePath, true)}</div>
      ${latest ? html`<div class="box mb-2">${commitLine(repo, latest)}</div>` : ''}
      <div class="box">
        <div class="blob-header">${lineCount ? html`<span>${lineCount} lines</span>` : ''}<span>${bytes(size)}</span><span class="spacer"></span>
          ${isMd ? (wantRaw ? html`<a href="?">Rendered</a>` : html`<a href="?plain=1">Source</a>`) : ''}
          <a href="${rawUrl}">Raw</a> <a href="${b}/commits/${encRef(ref)}?path=${encodeURIComponent(filePath)}">History</a></div>
        ${body}
      </div>`,
  )
})

repoRoutes.get('/raw/*', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const resolved = await resolveRefPath(c, git, restAfter(c, 'raw'), repo)
  if (!resolved?.path) throw notFound('File not found')
  const buf = await git.readBlob(resolved.sha, resolved.path)
  if (!buf) throw notFound('File not found')
  const ext = path.extname(resolved.path).toLowerCase()
  const types: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.pdf': 'application/pdf',
    '.json': 'application/json',
    '.css': 'text/css',
    '.js': 'text/javascript',
  }
  const ct =
    types[ext] ?? (isBinaryBuffer(buf) ? 'application/octet-stream' : 'text/plain; charset=utf-8')
  // SVG/HTML served inline could run scripts on our origin — force safe types to be treated as plain.
  const safeCt = ct === 'image/svg+xml' ? 'image/svg+xml' : ct
  return c.body(new Uint8Array(buf), 200, {
    'Content-Type': safeCt,
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=60',
  })
})

repoRoutes.get('/archive/:file', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const file = c.req.param('file')
  const m = file.match(/^(.+)\.(zip|tar\.gz)$/)
  if (!m) throw notFound()
  const ref = m[1]!
  const format = m[2] as 'zip' | 'tar.gz'
  const sha = await git.resolve(ref)
  if (!sha) throw notFound('Ref not found')
  const buf = await git.archive(
    sha,
    format,
    `${repo.name}-${ref.replace(/[^A-Za-z0-9._-]+/g, '-')}`,
  )
  return c.body(new Uint8Array(buf), 200, {
    'Content-Type': format === 'zip' ? 'application/zip' : 'application/gzip',
    'Content-Disposition': `attachment; filename="${repo.name}-${ref.replace(/[^A-Za-z0-9._-]+/g, '-')}.${format}"`,
  })
})

async function commitsPage(c: Ctx, rest: string) {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  if (await git.isEmpty())
    return repoPage(c, 'code', 'Commits', html`<div class="empty">No commits yet.</div>`)
  const resolved = await resolveRefPath(c, git, rest, repo)
  if (!resolved) throw notFound('Ref not found')
  const filePath = c.req.query('path') || resolved.path
  const pageNo = Math.max(1, Number(c.req.query('page') ?? 1) || 1)
  const perPage = 35
  const commits = await git.log({
    ref: resolved.sha,
    limit: perPage + 1,
    skip: (pageNo - 1) * perPage,
    path: filePath || undefined,
  })
  const hasMore = commits.length > perPage
  const list = commits.slice(0, perPage)
  const b = base(repo)
  const groups = new Map<string, Commit[]>()
  for (const cm of list) {
    const day = cm.authorDate.slice(0, 10)
    groups.set(day, [...(groups.get(day) ?? []), cm])
  }
  const runsBySha = new Map<string, Awaited<ReturnType<typeof latestRunsForSha>>>()
  for (const cm of list) runsBySha.set(cm.sha, await latestRunsForSha(ctx, repo.id, cm.sha))
  const q = filePath ? `?path=${encodeURIComponent(filePath)}` : ''
  return repoPage(
    c,
    'code',
    `Commits · ${resolved.ref}`,
    html`<div class="file-nav">${await branchSelector(git, repo, resolved.ref, 'commits')}${filePath ? html`<span class="muted">History for <code>${filePath}</code></span>` : ''}</div>
      ${[...groups.entries()].map(
        ([day, cms]) =>
          html`<div class="commit-group-header">${icons.commit} Commits on ${day}</div><div class="box">${cms.map(
            (cm) =>
              html`<div class="box-row commit-row"><div class="grow"><a class="title" href="${b}/commit/${cm.sha}">${cm.subject}</a>${cm.body ? html`<details><summary class="muted small">…</summary><div class="commit-body">${cm.body}</div></details>` : ''}<div class="meta">${avatar(cm.authorName)} <strong>${cm.authorName}</strong> committed ${time(cm.authorDate)}</div></div>${(runsBySha.get(cm.sha) ?? []).map((r) => html`<a href="${b}/actions/runs/${r.number}" title="${r.workflow_name}">${statusIcon(r)}</a>`)}<a class="sha" href="${b}/commit/${cm.sha}">${shortSha(cm.sha)}</a><a class="btn sm" href="${b}/tree/${cm.sha}" title="Browse the repository at this point in the history">&lt;&gt;</a></div>`,
          )}</div>`,
      )}
      <div class="pagination">${pageNo > 1 ? html`<a href="${b}/commits/${encRef(resolved.ref)}${q}${q ? '&' : '?'}page=${pageNo - 1}">Newer</a>` : html`<span class="disabled">Newer</span>`}${hasMore ? html`<a href="${b}/commits/${encRef(resolved.ref)}${q}${q ? '&' : '?'}page=${pageNo + 1}">Older</a>` : html`<span class="disabled">Older</span>`}</div>`,
  )
}

repoRoutes.get('/commits', (c) => commitsPage(c, ''))
repoRoutes.get('/commits/*', (c) => commitsPage(c, restAfter(c, 'commits')))

repoRoutes.get('/commit/:sha', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const sha = await git.resolve(c.req.param('sha'))
  if (!sha) throw notFound('Commit not found')
  const commit = await git.getCommit(sha)
  if (!commit) throw notFound('Commit not found')
  const files = parseUnifiedDiff(await git.commitDiff(sha))
  const stat = diffStat(files)
  const b = base(repo)
  const runs = await latestRunsForSha(ctx, repo.id, sha)
  return repoPage(
    c,
    'code',
    `${commit.subject.slice(0, 60)} · ${shortSha(sha)}`,
    html`<div class="commit-page">
      <div class="commit-meta">
        <div class="flex"><h2 class="grow">${commit.subject}</h2><a class="btn sm" href="${b}/tree/${sha}">Browse files</a></div>
        ${commit.body ? html`<pre>${commit.body}</pre>` : ''}
        <hr>
        <div class="flex wrap">${avatar(commit.authorName)} <strong>${commit.authorName}</strong> <span class="muted">&lt;${commit.authorEmail}&gt; authored ${time(commit.authorDate)}</span>
          ${commit.committerEmail !== commit.authorEmail ? html`<span class="muted">· committed by ${commit.committerName}</span>` : ''}
          <span class="grow"></span>
          ${runs.map((r) => html`<a href="${b}/actions/runs/${r.number}">${statusIcon(r)} ${r.workflow_name}</a>`)}
          <span class="muted small">commit <code>${sha}</code></span>
          ${commit.parents.length ? html`<span class="muted small">parent${commit.parents.length > 1 ? 's' : ''} ${commit.parents.map((p) => html`<a href="${b}/commit/${p}" class="mono">${shortSha(p)}</a> `)}</span>` : ''}
        </div>
      </div>
      <div class="diff-stat">Showing <strong>${stat.files}</strong> changed file${stat.files === 1 ? '' : 's'} with <span class="add">${stat.additions} additions</span> and <span class="del">${stat.deletions} deletions</span>.</div>
      ${diffView(files)}
    </div>`,
  )
})

repoRoutes.get('/branches', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const branches = await git.listBranches()
  const b = base(repo)
  const def = branches.find((x) => x.name === repo.default_branch)
  const rows = []
  for (const br of branches) {
    const ab =
      def && br.name !== repo.default_branch ? await git.aheadBehind(def.sha, br.sha) : null
    const pr =
      br.name !== repo.default_branch
        ? await findOpenPull(ctx, repo.id, repo.default_branch, br.name)
        : null
    rows.push(html`<div class="box-row branch-row"><div class="grow"><a href="${b}/tree/${encRef(br.name)}"><strong>${br.name}</strong></a>${br.name === repo.default_branch ? html` <span class="badge">default</span>` : ''}<div class="meta">Updated ${time(br.date)} · <a class="mono muted" href="${b}/commit/${br.sha}">${shortSha(br.sha)}</a> ${br.subject}</div></div>
      ${ab ? html`<span class="ahead-behind" title="${ab.behind} behind, ${ab.ahead} ahead">${ab.behind} | ${ab.ahead}</span>` : ''}
      ${pr ? html`<a class="btn sm" href="${b}/pulls/${pr.number}">${icons.pull} #${pr.number}</a>` : br.name !== repo.default_branch && c.get('perm') !== 'read' ? html`<a class="btn sm" href="${b}/compare/${encRef(repo.default_branch)}...${encRef(br.name)}">New pull request</a>` : ''}
      ${c.get('perm') !== 'read' && br.name !== repo.default_branch && !repo.is_archived ? html`<form method="post" action="${b}/branches/delete" class="inline-form" data-confirm="Delete branch ${br.name}?">${csrfField(c.get('csrf'))}<input type="hidden" name="branch" value="${br.name}"><button class="btn sm danger">Delete</button></form>` : ''}
    </div>`)
  }
  return repoPage(
    c,
    'code',
    'Branches',
    html`<div class="flex mb-2"><h2 class="grow">Branches</h2>
      ${c.get('perm') !== 'read' && !repo.is_archived && branches.length ? html`<form method="post" action="${b}/branches" class="row">${csrfField(c.get('csrf'))}<input type="text" name="name" placeholder="new-branch-name" required><select name="from">${branches.map((x) => html`<option ${x.name === repo.default_branch ? 'selected' : ''}>${x.name}</option>`)}</select><button class="btn">Create branch</button></form>` : ''}</div>
      <div class="box">${rows.length ? rows : html`<div class="empty">No branches yet.</div>`}</div>`,
  )
})

repoRoutes.post('/branches', async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  const name = String(body.name ?? '').trim()
  const from = String(body.from ?? repo.default_branch)
  if (!isSafeRefName(name)) throw badRequest('Invalid branch name')
  const git = ctx.gitRepo(repo)
  if (await git.branchExists(name)) throw badRequest('Branch already exists')
  const sha = await git.resolve(from)
  if (!sha) throw badRequest('Source ref not found')
  await git.createBranch(name, sha)
  await ctx.events.emitAsync('refs:updated', {
    repo,
    updates: [{ ref: `refs/heads/${name}`, oldSha: '0'.repeat(40), newSha: sha }],
    actor: c.get('user'),
    source: 'branch',
  })
  setFlash(c, 'success', `Branch ${name} created.`)
  return c.redirect(`${base(repo)}/branches`)
})

repoRoutes.post('/branches/delete', async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  const name = String(body.branch ?? '')
  if (name === repo.default_branch) throw badRequest('Cannot delete the default branch')
  const git = ctx.gitRepo(repo)
  const sha = await git.resolve(`refs/heads/${name}`)
  if (!sha) throw notFound('Branch not found')
  await git.deleteBranch(name)
  await ctx.events.emitAsync('refs:updated', {
    repo,
    updates: [{ ref: `refs/heads/${name}`, oldSha: sha, newSha: '0'.repeat(40) }],
    actor: c.get('user'),
    source: 'branch',
  })
  setFlash(c, 'success', `Branch ${name} deleted.`)
  return c.redirect(`${base(repo)}/branches`)
})

repoRoutes.get('/tags', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const tags = await git.listTags()
  const b = base(repo)
  return repoPage(
    c,
    'code',
    'Tags',
    html`<h2 class="mb-2">Tags</h2><div class="box">${tags.length ? tags.map((t) => html`<div class="box-row"><div class="grow"><a href="${b}/tree/${encRef(t.name)}"><strong>${t.name}</strong></a><div class="meta">${time(t.date)} · <a class="mono muted" href="${b}/commit/${t.sha}">${shortSha(t.sha)}</a> ${t.subject}</div></div><a class="btn sm" href="${b}/archive/${encRef(t.name)}.zip">zip</a><a class="btn sm" href="${b}/archive/${encRef(t.name)}.tar.gz">tar.gz</a></div>`) : html`<div class="empty">No tags.</div>`}</div>`,
  )
})

// ---- compare & new PR ----

async function comparePage(c: Ctx, range: string) {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const branches = await git.listBranches()
  const b = base(repo)
  let baseRef = repo.default_branch
  let headRef = ''
  // The branch selectors submit as ?base=&head= (programmatic submit skips onsubmit).
  if (!range && c.req.query('head'))
    range = `${c.req.query('base') || repo.default_branch}...${c.req.query('head')}`
  if (range) {
    const parts = range.split('...')
    if (parts.length === 2) {
      baseRef = decodeURIComponent(parts[0]!)
      headRef = decodeURIComponent(parts[1]!)
    } else headRef = decodeURIComponent(range)
  }
  const selector = (name: string, value: string) =>
    html`<select name="${name}" onchange="this.form.submit()">${branches.map((x) => html`<option value="${x.name}" ${x.name === value ? 'selected' : ''}>${x.name}</option>`)}${value && !branches.some((x) => x.name === value) ? html`<option selected>${value}</option>` : ''}</select>`
  const bar = html`<form method="get" action="${b}/compare" class="compare-bar" onsubmit="location.href='${b}/compare/'+encodeURIComponent(this.base.value)+'...'+encodeURIComponent(this.head.value);return false">
    <strong>base:</strong> ${selector('base', baseRef)} <span class="muted">←</span> <strong>compare:</strong> ${selector('head', headRef || '')}
  </form>`
  if (!headRef)
    return repoPage(
      c,
      'pulls',
      'Compare',
      html`<h2>Comparing changes</h2><p class="muted">Choose two branches to see what's changed or to start a new pull request.</p>${bar}`,
    )
  const baseSha = await git.resolve(baseRef)
  const headSha = await git.resolve(headRef)
  if (!baseSha || !headSha)
    return repoPage(
      c,
      'pulls',
      'Compare',
      html`<h2>Comparing changes</h2>${bar}<div class="flash error">Could not resolve one of the refs.</div>`,
    )
  const { ahead, behind } = await git.aheadBehind(baseSha, headSha)
  const commits = await git.log({ ref: headSha, range: `${baseSha}..${headSha}`, limit: 250 })
  const files = parseUnifiedDiff(await git.rangeDiffText(baseSha, headSha))
  const stat = diffStat(files)
  const existing = await findOpenPull(ctx, repo.id, baseRef, headRef)
  const canPr =
    c.get('perm') !== 'read' &&
    !repo.is_archived &&
    ahead > 0 &&
    !existing &&
    baseRef !== headRef &&
    branches.some((x) => x.name === headRef) &&
    branches.some((x) => x.name === baseRef)
  const user = c.get('user')
  return repoPage(
    c,
    'pulls',
    `Comparing ${baseRef}...${headRef}`,
    html`<h2>Comparing changes</h2>${bar}
      ${existing ? html`<div class="flash info">There is already an open pull request for these branches: <a href="${b}/pulls/${existing.number}">#${existing.number} ${existing.title}</a></div>` : ''}
      ${ahead === 0 ? html`<div class="empty box"><h3>There isn't anything to compare.</h3><p><strong>${baseRef}</strong> is up to date with all commits from <strong>${headRef}</strong>.</p></div>` : ''}
      ${
        canPr && user
          ? html`<div class="box mb-2"><div class="box-header"><h3>Open a pull request</h3></div><div class="box-body">
            <form method="post" action="${b}/pulls">${csrfField(c.get('csrf'))}<input type="hidden" name="base" value="${baseRef}"><input type="hidden" name="head" value="${headRef}">
              <div class="field"><input type="text" name="title" placeholder="Title" required value="${commits.length === 1 ? commits[0]!.subject : ''}"></div>
              <div class="field"><textarea name="body" placeholder="Leave a comment (markdown supported)">${commits.length === 1 ? commits[0]!.body : ''}</textarea></div>
              <div class="form-actions"><button class="btn primary">Create pull request</button><span class="muted small">${ahead} commit${ahead === 1 ? '' : 's'} · ${behind} behind ${baseRef}</span></div>
            </form></div></div>`
          : ''
      }
      ${
        ahead > 0
          ? html`<div class="pr-tabs"><a class="active">Commits <span class="counter">${commits.length}</span></a><a href="#files">Files changed <span class="counter">${stat.files}</span></a></div>
            <div class="box mb-2">${commits.map((cm) => html`<div class="box-row commit-row"><div class="grow"><a class="title" href="${b}/commit/${cm.sha}">${cm.subject}</a><div class="meta">${avatar(cm.authorName)} ${cm.authorName} committed ${time(cm.authorDate)}</div></div><a class="sha" href="${b}/commit/${cm.sha}">${shortSha(cm.sha)}</a></div>`)}</div>
            <div id="files" class="diff-stat">Showing <strong>${stat.files}</strong> changed file${stat.files === 1 ? '' : 's'} with <span class="add">${stat.additions} additions</span> and <span class="del">${stat.deletions} deletions</span>.</div>
            ${diffView(files)}`
          : ''
      }`,
  )
}

repoRoutes.get('/compare', (c) => comparePage(c, ''))
repoRoutes.get('/compare/:range', (c) => comparePage(c, c.req.param('range')))
