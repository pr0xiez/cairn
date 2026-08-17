import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { serve } from '@hono/node-server'
import { createApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { type AppContext, createContext } from '../src/context.ts'
import { silentLogger } from '../src/lib/log.ts'
import { createAccessToken } from '../src/services/tokens.ts'
import type { UserRow } from '../src/services/types.ts'
import { createUser } from '../src/services/users.ts'

export interface TestUser {
  user: UserRow
  password: string
  token: string
}

export interface TestServer {
  url: string
  ctx: AppContext
  dir: string
  /** HOME for git commands with a preconfigured identity. */
  gitHome: string
  close(): Promise<void>
  createUser(username: string, opts?: { admin?: boolean; email?: string }): Promise<TestUser>
  api(path: string, init?: ApiInit): Promise<{ status: number; body: unknown; headers: Headers }>
  /** Run git asynchronously (the test server shares this process, so sync spawns would deadlock). */
  git(args: string[], cwd?: string, extraEnv?: Record<string, string>): Promise<string>
  gitFail(args: string[], cwd?: string): Promise<{ code: number; stderr: string }>
}

export interface ApiInit {
  method?: string
  body?: unknown
  token?: string
  basic?: [string, string]
  headers?: Record<string, string>
  cookie?: string
  form?: Record<string, string>
  redirect?: RequestRedirect
}

const execFileP = promisify(execFile)

export async function startTestServer(env: Record<string, string> = {}): Promise<TestServer> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cairn-test-'))
  const config = loadConfig({
    CAIRN_DATA_DIR: dir,
    CAIRN_SECRET_KEY: 'a'.repeat(64),
    CAIRN_REQUEST_LOG: '0',
    CAIRN_LONG_POLL_SECONDS: '2',
    CAIRN_JOB_HEARTBEAT_TIMEOUT_SECONDS: '5',
    CAIRN_RUNNER_OFFLINE_SECONDS: '5',
    ...env,
  })
  const ctx = await createContext({ config, memoryDb: true, log: silentLogger })
  const app = createApp(ctx)
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const port = (server.address() as AddressInfo).port
  const url = `http://127.0.0.1:${port}`
  config.baseUrl = url
  const gitHome = path.join(dir, 'githome')
  execFileSync('mkdir', ['-p', gitHome])
  writeFileSync(
    path.join(gitHome, '.gitconfig'),
    '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n',
  )
  const gitEnv = {
    ...process.env,
    HOME: gitHome,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ASKPASS: 'echo',
  }

  const t: TestServer = {
    url,
    ctx,
    dir,
    gitHome,
    async close() {
      ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await ctx.close()
      rmSync(dir, { recursive: true, force: true })
    },
    async createUser(username, opts = {}) {
      const password = `pw-${username}-12345`
      const user = await createUser(ctx, {
        username,
        email: opts.email ?? `${username}@example.com`,
        password,
        isAdmin: opts.admin ?? false,
      })
      const { token } = await createAccessToken(ctx, user.id, 'test')
      return { user, password, token }
    },
    async api(p, init = {}) {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...(init.headers ?? {}),
      }
      if (init.token) headers.authorization = `Bearer ${init.token}`
      if (init.basic)
        headers.authorization = `Basic ${Buffer.from(`${init.basic[0]}:${init.basic[1]}`).toString('base64')}`
      if (init.cookie) headers.cookie = init.cookie
      let body: string | undefined
      if (init.form) {
        headers['content-type'] = 'application/x-www-form-urlencoded'
        body = new URLSearchParams(init.form).toString()
      } else if (init.body !== undefined) {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(init.body)
      }
      const res = await fetch(`${url}${p}`, {
        method: init.method ?? (body ? 'POST' : 'GET'),
        headers,
        body,
        redirect: init.redirect ?? 'manual',
      })
      const text = await res.text()
      let parsed: unknown = text
      try {
        parsed = text ? JSON.parse(text) : null
      } catch {}
      return { status: res.status, body: parsed, headers: res.headers }
    },
    async git(args, cwd = dir, extraEnv = {}) {
      const { stdout } = await execFileP('git', args, {
        cwd,
        env: { ...gitEnv, ...extraEnv },
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
      return stdout
    },
    async gitFail(args, cwd = dir) {
      try {
        await execFileP('git', args, { cwd, env: gitEnv, encoding: 'utf8' })
        return { code: 0, stderr: '' }
      } catch (err) {
        const e = err as { code?: number; stderr?: string }
        return { code: typeof e.code === 'number' ? e.code : 1, stderr: e.stderr ?? '' }
      }
    },
  }
  return t
}

/** Clone URL with embedded credentials. */
export function authUrl(base: string, user: string, secret: string, repoPath: string): string {
  const u = new URL(base)
  u.username = user
  u.password = secret
  return `${u.origin.replace('//', `//${encodeURIComponent(user)}:${encodeURIComponent(secret)}@`)}/${repoPath}`
}

/** Get a logged-in session cookie by driving the login form. */
export async function loginSession(
  t: TestServer,
  username: string,
  password: string,
): Promise<string> {
  const first = await fetch(`${t.url}/login`, { redirect: 'manual' })
  const csrfCookie = first.headers.getSetCookie().find((c) => c.startsWith('cairn_csrf='))
  const csrf = csrfCookie?.split(';')[0]?.split('=')[1] ?? ''
  const res = await fetch(`${t.url}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `cairn_csrf=${csrf}` },
    body: new URLSearchParams({ _csrf: csrf, username, password, next: '/' }).toString(),
  })
  if (res.status !== 302) throw new Error(`login failed: ${res.status} ${await res.text()}`)
  const session = res.headers
    .getSetCookie()
    .find((c) => c.startsWith('cairn_session='))
    ?.split(';')[0]
  if (!session) throw new Error('no session cookie')
  return `${session}; cairn_csrf=${csrf}`
}

export function csrfFromCookie(cookie: string): string {
  return cookie.match(/cairn_csrf=([^;]+)/)?.[1] ?? ''
}
