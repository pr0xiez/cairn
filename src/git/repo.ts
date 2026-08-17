import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { GitError, git, gitAtLeast, gitBuffer, gitRaw } from './exec.ts'

export interface Commit {
  sha: string
  parents: string[]
  tree: string
  authorName: string
  authorEmail: string
  authorDate: string
  committerName: string
  committerEmail: string
  committerDate: string
  subject: string
  body: string
}

export interface TreeEntry {
  mode: string
  type: 'blob' | 'tree' | 'commit'
  sha: string
  size: number | null
  name: string
  path: string
}

export interface RefInfo {
  name: string
  sha: string
  date: string | null
  subject: string
}

export interface RefUpdate {
  ref: string
  oldSha: string
  newSha: string
}

export const ZERO_SHA = '0000000000000000000000000000000000000000'
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

const SEP = '\x1f'
const REC = '\x1e'
const LOG_FORMAT =
  ['%H', '%P', '%T', '%an', '%ae', '%aI', '%cn', '%ce', '%cI', '%s', '%b'].join(SEP) + REC

function parseCommits(out: string): Commit[] {
  return out
    .split(REC)
    .map((rec) => rec.replace(/^\n/, ''))
    .filter((rec) => rec.trim().length > 0)
    .map((rec) => {
      const f = rec.split(SEP)
      return {
        sha: f[0] ?? '',
        parents: (f[1] ?? '').split(' ').filter(Boolean),
        tree: f[2] ?? '',
        authorName: f[3] ?? '',
        authorEmail: f[4] ?? '',
        authorDate: f[5] ?? '',
        committerName: f[6] ?? '',
        committerEmail: f[7] ?? '',
        committerDate: f[8] ?? '',
        subject: f[9] ?? '',
        body: (f[10] ?? '').replace(/\n+$/, ''),
      }
    })
}

export function isSha(s: string): boolean {
  return /^[0-9a-f]{40}$/.test(s) || /^[0-9a-f]{64}$/.test(s)
}

/** Validate a branch/tag/ref name loosely enough for UI input, tightly enough for safety. */
export function isSafeRefName(name: string): boolean {
  if (!name || name.length > 255) return false
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.'))
    return false
  if (name.includes('..') || name.includes('//') || name.includes('@{') || name.endsWith('.lock'))
    return false
  return !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name)
}

/** Operations on one bare repository on disk. */
export class GitRepo {
  readonly path: string
  constructor(repoPath: string) {
    this.path = repoPath
  }

  static async init(repoPath: string, defaultBranch = 'main'): Promise<GitRepo> {
    await git(['init', '--bare', '--quiet', `--initial-branch=${defaultBranch}`, repoPath])
    return new GitRepo(repoPath)
  }

  private g(args: string[], opts: Parameters<typeof git>[1] = {}) {
    return git(['--git-dir', this.path, ...args], opts)
  }

  async getHeadBranch(): Promise<string> {
    const out = await this.g(['symbolic-ref', '--quiet', 'HEAD'])
    return out.trim().replace(/^refs\/heads\//, '')
  }

  async setHeadBranch(branch: string): Promise<void> {
    await this.g(['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
  }

  async isEmpty(): Promise<boolean> {
    const r = await gitRaw([
      '--git-dir',
      this.path,
      'rev-parse',
      '--verify',
      '--quiet',
      'HEAD^{commit}',
    ])
    if (r.code === 0) return false
    const refs = await this.g(['for-each-ref', '--count=1', 'refs/heads'])
    return refs.trim().length === 0
  }

  async listBranches(): Promise<RefInfo[]> {
    return this.listRefs('refs/heads')
  }

  async listTags(): Promise<RefInfo[]> {
    return this.listRefs('refs/tags')
  }

  private async listRefs(prefix: string): Promise<RefInfo[]> {
    const out = await this.g([
      'for-each-ref',
      '--sort=-committerdate',
      `--format=%(refname:short)${SEP}%(objectname)${SEP}%(*objectname)${SEP}%(committerdate:iso-strict)${SEP}%(*committerdate:iso-strict)${SEP}%(subject)${SEP}%(*subject)`,
      prefix,
    ])
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, sha, derefSha, date, derefDate, subject, derefSubject] = line.split(SEP)
        return {
          name: name ?? '',
          sha: derefSha || sha || '',
          date: derefDate || date || null,
          subject: derefSubject || subject || '',
        }
      })
  }

  /** Map of full ref name → sha for every ref (used to diff before/after a push). */
  async refMap(): Promise<Map<string, string>> {
    const out = await this.g(['for-each-ref', `--format=%(refname)${SEP}%(objectname)`])
    const map = new Map<string, string>()
    for (const line of out.split('\n')) {
      if (!line) continue
      const [ref, sha] = line.split(SEP)
      if (ref && sha) map.set(ref, sha)
    }
    return map
  }

  static diffRefMaps(before: Map<string, string>, after: Map<string, string>): RefUpdate[] {
    const updates: RefUpdate[] = []
    for (const [ref, newSha] of after) {
      const oldSha = before.get(ref) ?? ZERO_SHA
      if (oldSha !== newSha) updates.push({ ref, oldSha, newSha })
    }
    for (const [ref, oldSha] of before) {
      if (!after.has(ref)) updates.push({ ref, oldSha, newSha: ZERO_SHA })
    }
    return updates
  }

  async resolve(ref: string): Promise<string | null> {
    if (!ref || ref.startsWith('-')) return null
    const r = await gitRaw([
      '--git-dir',
      this.path,
      'rev-parse',
      '--verify',
      '--quiet',
      `${ref}^{commit}`,
    ])
    if (r.code !== 0) return null
    return r.stdout.toString('utf8').trim()
  }

  async branchExists(branch: string): Promise<boolean> {
    const r = await gitRaw([
      '--git-dir',
      this.path,
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ])
    return r.code === 0
  }

  async tagExists(tag: string): Promise<boolean> {
    const r = await gitRaw([
      '--git-dir',
      this.path,
      'show-ref',
      '--verify',
      '--quiet',
      `refs/tags/${tag}`,
    ])
    return r.code === 0
  }

  /**
   * Given the remainder of a URL like "feature/x/src/index.ts", figure out which
   * prefix is a ref and which suffix is a path. Prefers the longest matching branch, then tag,
   * then a 40-char sha as first segment.
   */
  async splitRefAndPath(rest: string): Promise<{ ref: string; path: string; sha: string } | null> {
    const parts = rest.split('/').filter(Boolean)
    if (parts.length === 0) return null
    const branches = new Set((await this.listBranches()).map((b) => b.name))
    const tags = new Set((await this.listTags()).map((t) => t.name))
    for (let n = parts.length; n >= 1; n--) {
      const candidate = parts.slice(0, n).join('/')
      if (branches.has(candidate) || tags.has(candidate)) {
        const sha = await this.resolve(candidate)
        if (sha) return { ref: candidate, path: parts.slice(n).join('/'), sha }
      }
    }
    const first = parts[0]!
    if (/^[0-9a-f]{7,64}$/.test(first)) {
      const sha = await this.resolve(first)
      if (sha) return { ref: first, path: parts.slice(1).join('/'), sha }
    }
    return null
  }

  async lsTree(ref: string, dir = ''): Promise<TreeEntry[]> {
    const spec = dir ? `${ref}:${dir}` : ref
    const r = await gitRaw(['--git-dir', this.path, 'ls-tree', '-l', '-z', spec])
    if (r.code !== 0) throw new GitError(['ls-tree', spec], r.code, r.stderr)
    const entries: TreeEntry[] = []
    for (const rec of r.stdout.toString('utf8').split('\0')) {
      if (!rec) continue
      const tab = rec.indexOf('\t')
      const meta = rec.slice(0, tab).split(/\s+/)
      const name = rec.slice(tab + 1)
      const [mode, type, sha, size] = meta
      entries.push({
        mode: mode ?? '',
        type: (type as TreeEntry['type']) ?? 'blob',
        sha: sha ?? '',
        size: size === '-' || size === undefined ? null : Number(size),
        name,
        path: dir ? `${dir}/${name}` : name,
      })
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'tree' ? -1 : b.type === 'tree' ? 1 : 0
      return a.name.localeCompare(b.name)
    })
    return entries
  }

  async objectType(ref: string, filePath: string): Promise<'blob' | 'tree' | 'commit' | null> {
    const spec = filePath ? `${ref}:${filePath}` : ref
    const r = await gitRaw(['--git-dir', this.path, 'cat-file', '-t', spec])
    if (r.code !== 0) return null
    const t = r.stdout.toString('utf8').trim()
    return t === 'blob' || t === 'tree' || t === 'commit' ? t : null
  }

  async blobSize(ref: string, filePath: string): Promise<number | null> {
    const r = await gitRaw(['--git-dir', this.path, 'cat-file', '-s', `${ref}:${filePath}`])
    if (r.code !== 0) return null
    return Number(r.stdout.toString('utf8').trim())
  }

  async readBlob(
    ref: string,
    filePath: string,
    maxBytes = 64 * 1024 * 1024,
  ): Promise<Buffer | null> {
    const r = await gitRaw(['--git-dir', this.path, 'cat-file', 'blob', `${ref}:${filePath}`], {
      maxBuffer: maxBytes,
    })
    if (r.code !== 0) return null
    return r.stdout
  }

  async readBlobBySha(sha: string, maxBytes = 64 * 1024 * 1024): Promise<Buffer | null> {
    const r = await gitRaw(['--git-dir', this.path, 'cat-file', 'blob', sha], {
      maxBuffer: maxBytes,
    })
    if (r.code !== 0) return null
    return r.stdout
  }

  async log(opts: {
    ref: string
    limit?: number
    skip?: number
    path?: string
    range?: string
  }): Promise<Commit[]> {
    const args = ['log', `--format=${LOG_FORMAT}`, `-n${opts.limit ?? 30}`]
    if (opts.skip) args.push(`--skip=${opts.skip}`)
    args.push(opts.range ?? opts.ref)
    if (opts.path) args.push('--', opts.path)
    const r = await gitRaw(['--git-dir', this.path, ...args])
    if (r.code !== 0) {
      if (/does not have any commits|unknown revision|bad revision/.test(r.stderr)) return []
      throw new GitError(args, r.code, r.stderr)
    }
    return parseCommits(r.stdout.toString('utf8'))
  }

  async getCommit(sha: string): Promise<Commit | null> {
    const r = await gitRaw([
      '--git-dir',
      this.path,
      'log',
      `--format=${LOG_FORMAT}`,
      '-n1',
      sha,
      '--',
    ])
    if (r.code !== 0) return null
    return parseCommits(r.stdout.toString('utf8'))[0] ?? null
  }

  async lastCommitFor(ref: string, filePath: string): Promise<Commit | null> {
    const commits = await this.log({ ref, limit: 1, path: filePath || undefined })
    return commits[0] ?? null
  }

  async commitCount(ref: string): Promise<number> {
    const r = await gitRaw(['--git-dir', this.path, 'rev-list', '--count', ref])
    if (r.code !== 0) return 0
    return Number(r.stdout.toString('utf8').trim()) || 0
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    const r = await gitRaw(['--git-dir', this.path, 'merge-base', a, b])
    if (r.code !== 0) return null
    return r.stdout.toString('utf8').trim()
  }

  async aheadBehind(base: string, head: string): Promise<{ ahead: number; behind: number }> {
    const r = await gitRaw([
      '--git-dir',
      this.path,
      'rev-list',
      '--left-right',
      '--count',
      `${base}...${head}`,
    ])
    if (r.code !== 0) return { ahead: 0, behind: 0 }
    const [behind, ahead] = r.stdout.toString('utf8').trim().split(/\s+/).map(Number)
    return { ahead: ahead ?? 0, behind: behind ?? 0 }
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const r = await gitRaw([
      '--git-dir',
      this.path,
      'merge-base',
      '--is-ancestor',
      ancestor,
      descendant,
    ])
    return r.code === 0
  }

  /** Unified diff text for a single commit against its first parent (or the empty tree). */
  async commitDiff(sha: string, maxBytes = 8 * 1024 * 1024): Promise<string> {
    const commit = await this.getCommit(sha)
    if (!commit) return ''
    const parent = commit.parents[0] ?? EMPTY_TREE
    return this.diffText(parent, sha, maxBytes)
  }

  /** Unified diff between two commits (two-dot semantics). */
  async diffText(from: string, to: string, maxBytes = 8 * 1024 * 1024): Promise<string> {
    const r = await gitRaw(
      ['--git-dir', this.path, 'diff', '-M', '--no-color', '--no-ext-diff', from, to],
      {
        maxBuffer: maxBytes,
      },
    )
    if (r.code !== 0) throw new GitError(['diff', from, to], r.code, r.stderr)
    return r.stdout.toString('utf8')
  }

  /** Diff of `head` against merge-base(base, head) — what a PR shows. */
  async rangeDiffText(base: string, head: string, maxBytes = 8 * 1024 * 1024): Promise<string> {
    const mb = await this.mergeBase(base, head)
    return this.diffText(mb ?? base, head, maxBytes)
  }

  async createBranch(name: string, from: string): Promise<void> {
    await this.g(['branch', '--', name, from])
  }

  async deleteBranch(name: string): Promise<void> {
    await this.g(['branch', '-D', '--', name])
  }

  /** Compare-and-swap ref update. */
  async updateRef(ref: string, newSha: string, oldSha?: string): Promise<void> {
    const args = ['update-ref', ref, newSha]
    if (oldSha) args.push(oldSha)
    await this.g(args)
  }

  async archive(ref: string, format: 'zip' | 'tar.gz', prefix: string): Promise<Buffer> {
    if (format === 'zip')
      return gitBuffer(
        ['--git-dir', this.path, 'archive', '--format=zip', `--prefix=${prefix}/`, ref],
        { maxBuffer: 512 * 1024 * 1024 },
      )
    return gitBuffer(
      ['--git-dir', this.path, 'archive', '--format=tar.gz', `--prefix=${prefix}/`, ref],
      { maxBuffer: 512 * 1024 * 1024 },
    )
  }

  /** Files matching a glob-ish prefix in a directory (used to find workflow files). */
  async listDir(ref: string, dir: string): Promise<TreeEntry[]> {
    try {
      return await this.lsTree(ref, dir)
    } catch {
      return []
    }
  }

  async readmePath(ref: string): Promise<string | null> {
    const entries = await this.listDir(ref, '')
    const candidates = ['readme.md', 'readme.markdown', 'readme', 'readme.txt', 'readme.rst']
    for (const c of candidates) {
      const hit = entries.find((e) => e.type === 'blob' && e.name.toLowerCase() === c)
      if (hit) return hit.name
    }
    return null
  }

  /**
   * Merge `head` into `base`. Uses `git merge-tree --write-tree` (git ≥ 2.38) when available so no
   * working tree is needed; otherwise falls back to a temporary local clone.
   */
  async merge(opts: {
    baseBranch: string
    headSha: string
    method: 'merge' | 'squash'
    message: string
    author: { name: string; email: string }
    committer?: { name: string; email: string }
    tmpDir: string
    dryRun?: boolean
  }): Promise<
    | { ok: true; sha: string }
    | { ok: false; reason: 'conflict' | 'stale' | 'error'; detail: string }
  > {
    const baseSha = await this.resolve(opts.baseBranch)
    if (!baseSha)
      return { ok: false, reason: 'error', detail: `base branch ${opts.baseBranch} not found` }
    const env = {
      GIT_AUTHOR_NAME: opts.author.name,
      GIT_AUTHOR_EMAIL: opts.author.email,
      GIT_COMMITTER_NAME: opts.committer?.name ?? opts.author.name,
      GIT_COMMITTER_EMAIL: opts.committer?.email ?? opts.author.email,
    }
    if (await gitAtLeast(2, 38)) {
      const mt = await gitRaw([
        '--git-dir',
        this.path,
        'merge-tree',
        '--write-tree',
        '--no-messages',
        baseSha,
        opts.headSha,
      ])
      if (mt.code === 1)
        return { ok: false, reason: 'conflict', detail: mt.stdout.toString('utf8') }
      if (mt.code !== 0) return { ok: false, reason: 'error', detail: mt.stderr }
      const tree = mt.stdout.toString('utf8').split('\n')[0]!.trim()
      if (opts.dryRun) return { ok: true, sha: tree }
      const parents =
        opts.method === 'squash' ? ['-p', baseSha] : ['-p', baseSha, '-p', opts.headSha]
      const commit = (
        await this.g(['commit-tree', tree, ...parents, '-m', opts.message], { env })
      ).trim()
      const upd = await gitRaw([
        '--git-dir',
        this.path,
        'update-ref',
        `refs/heads/${opts.baseBranch}`,
        commit,
        baseSha,
      ])
      if (upd.code !== 0) return { ok: false, reason: 'stale', detail: upd.stderr }
      return { ok: true, sha: commit }
    }
    // Fallback: temporary clone with a working tree.
    const work = await mkdtemp(path.join(opts.tmpDir, 'merge-'))
    try {
      await git([
        'clone',
        '--quiet',
        '--no-hardlinks',
        '--branch',
        opts.baseBranch,
        '--single-branch',
        this.path,
        work,
      ])
      await git(['fetch', '--quiet', 'origin', opts.headSha], { cwd: work })
      if (opts.method === 'squash') {
        const r = await gitRaw(['merge', '--squash', '--quiet', opts.headSha], { cwd: work, env })
        if (r.code !== 0)
          return { ok: false, reason: 'conflict', detail: r.stdout.toString('utf8') + r.stderr }
        if (opts.dryRun) return { ok: true, sha: '' }
        await git(['commit', '--quiet', '-m', opts.message], { cwd: work, env })
      } else {
        const r = await gitRaw(['merge', '--no-ff', '--quiet', '-m', opts.message, opts.headSha], {
          cwd: work,
          env,
        })
        if (r.code !== 0)
          return { ok: false, reason: 'conflict', detail: r.stdout.toString('utf8') + r.stderr }
        if (opts.dryRun) return { ok: true, sha: '' }
      }
      const sha = (await git(['rev-parse', 'HEAD'], { cwd: work })).trim()
      const push = await gitRaw(
        ['push', '--quiet', 'origin', `HEAD:refs/heads/${opts.baseBranch}`],
        { cwd: work, env },
      )
      if (push.code !== 0) return { ok: false, reason: 'stale', detail: push.stderr }
      return { ok: true, sha }
    } catch (err) {
      return {
        ok: false,
        reason: 'error',
        detail: err instanceof Error ? err.message : String(err),
      }
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  }

  /** Cheap mergeability probe. */
  async canMerge(
    baseBranch: string,
    headSha: string,
    tmpDir: string,
  ): Promise<'clean' | 'conflict' | 'unknown'> {
    try {
      const r = await this.merge({
        baseBranch,
        headSha,
        method: 'merge',
        message: 'probe',
        author: { name: 'cairn', email: 'cairn@localhost' },
        tmpDir,
        dryRun: true,
      })
      if (r.ok) return 'clean'
      return r.reason === 'conflict' ? 'conflict' : 'unknown'
    } catch {
      return 'unknown'
    }
  }
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}
