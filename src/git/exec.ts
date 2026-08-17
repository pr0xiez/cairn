import { spawn } from 'node:child_process'

export interface GitResult {
  code: number
  stdout: Buffer
  stderr: string
}

export interface GitExecOptions {
  cwd?: string
  env?: Record<string, string>
  input?: Buffer | string
  /** Max bytes buffered from stdout (default 64 MiB). */
  maxBuffer?: number
  timeoutMs?: number
}

export class GitError extends Error {
  code: number
  stderr: string
  args: string[]
  constructor(args: string[], code: number, stderr: string) {
    super(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`)
    this.code = code
    this.stderr = stderr
    this.args = args
  }
}

const BASE_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

/** Run git and buffer output. Rejects with GitError on non-zero exit unless `allowFailure`. */
export function gitRaw(args: string[], opts: GitExecOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: { ...process.env, ...BASE_ENV, HOME: process.env.HOME ?? '/tmp', ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const max = opts.maxBuffer ?? 64 * 1024 * 1024
    const out: Buffer[] = []
    let outLen = 0
    let err = ''
    let killed = false
    let timer: NodeJS.Timeout | undefined
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        killed = true
        child.kill('SIGKILL')
      }, opts.timeoutMs)
    }
    child.stdout.on('data', (d: Buffer) => {
      outLen += d.length
      if (outLen > max) {
        killed = true
        child.kill('SIGKILL')
        return
      }
      out.push(d)
    })
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 64 * 1024) err += d.toString('utf8')
    })
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (killed) {
        reject(
          new GitError(args, code ?? -1, err || 'git process killed (timeout or output limit)'),
        )
        return
      }
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err })
    })
    if (opts.input !== undefined) child.stdin.end(opts.input)
    else child.stdin.end()
  })
}

export async function git(args: string[], opts: GitExecOptions = {}): Promise<string> {
  const r = await gitRaw(args, opts)
  if (r.code !== 0) throw new GitError(args, r.code, r.stderr)
  return r.stdout.toString('utf8')
}

export async function gitBuffer(args: string[], opts: GitExecOptions = {}): Promise<Buffer> {
  const r = await gitRaw(args, opts)
  if (r.code !== 0) throw new GitError(args, r.code, r.stderr)
  return r.stdout
}

let cachedVersion: [number, number, number] | null = null
export async function gitVersion(): Promise<[number, number, number]> {
  if (cachedVersion) return cachedVersion
  const out = await git(['--version'])
  const m = out.match(/(\d+)\.(\d+)(?:\.(\d+))?/)
  cachedVersion = m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : [0, 0, 0]
  return cachedVersion
}

export async function gitAtLeast(major: number, minor: number): Promise<boolean> {
  const [M, m] = await gitVersion()
  return M > major || (M === major && m >= minor)
}
