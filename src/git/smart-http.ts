import { spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import zlib from 'node:zlib'

export type GitService = 'git-upload-pack' | 'git-receive-pack'

/** Runners fetch exact commits by sha (protocol v2 needs this enabled server-side). */
const GIT_CONFIG = ['-c', 'uploadpack.allowAnySHA1InWant=true', '-c', 'uploadpack.allowFilter=true']

export function pktLine(s: string): string {
  const len = Buffer.byteLength(s) + 4
  return `${len.toString(16).padStart(4, '0')}${s}`
}

function noCache(res: ServerResponse) {
  res.setHeader('Expires', 'Fri, 01 Jan 1980 00:00:00 GMT')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate')
}

function gitEnv(req: IncomingMessage): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
  const proto = req.headers['git-protocol']
  if (typeof proto === 'string') env.GIT_PROTOCOL = proto
  return env
}

/** GET /info/refs?service=git-upload-pack|git-receive-pack */
export function serveInfoRefs(
  req: IncomingMessage,
  res: ServerResponse,
  repoPath: string,
  service: GitService,
): Promise<void> {
  return new Promise((resolve) => {
    noCache(res)
    res.statusCode = 200
    res.setHeader('Content-Type', `application/x-${service}-advertisement`)
    res.write(pktLine(`# service=${service}\n`))
    res.write('0000')
    const child = spawn(
      'git',
      [
        ...GIT_CONFIG,
        service.replace(/^git-/, ''),
        '--stateless-rpc',
        '--advertise-refs',
        repoPath,
      ],
      {
        env: gitEnv(req),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let stderr = ''
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
    })
    child.stdout.pipe(res, { end: false })
    child.on('close', () => {
      if (stderr.trim()) process.stderr.write(`[git ${service} advertise] ${stderr}`)
      res.end()
      resolve()
    })
    child.on('error', () => {
      res.end()
      resolve()
    })
    res.on('close', () => {
      if (child.exitCode === null) child.kill('SIGKILL')
    })
  })
}

/**
 * POST /git-upload-pack or /git-receive-pack. Resolves once the git process has exited and the
 * response is finished. `beforeEnd` runs after a successful git process but before the response is
 * closed, so clients (git push) only return once server-side post-receive work is done.
 */
export function serveRpc(
  req: IncomingMessage,
  res: ServerResponse,
  repoPath: string,
  service: GitService,
  extraEnv: Record<string, string> = {},
  beforeEnd?: (code: number) => Promise<void>,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    noCache(res)
    res.statusCode = 200
    res.setHeader('Content-Type', `application/x-${service}-result`)
    const child = spawn(
      'git',
      [...GIT_CONFIG, service.replace(/^git-/, ''), '--stateless-rpc', repoPath],
      {
        env: { ...gitEnv(req), ...extraEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    let stderr = ''
    let body: Readable = req
    const enc = req.headers['content-encoding']
    if (enc === 'gzip' || enc === 'x-gzip') body = req.pipe(zlib.createGunzip())
    else if (enc === 'deflate') body = req.pipe(zlib.createInflate())
    body.on('error', () => child.kill('SIGKILL'))
    body.pipe(child.stdin)
    child.stdin.on('error', () => {
      /* client went away mid-upload; close handler reports it */
    })
    child.stdout.pipe(res, { end: false })
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += d.toString()
    })
    child.on('close', async (code) => {
      const exit = code ?? -1
      if (beforeEnd) {
        try {
          await beforeEnd(exit)
        } catch {
          /* reported by the caller */
        }
      }
      res.end()
      resolve({ code: exit, stderr })
    })
    child.on('error', (err) => {
      stderr += String(err)
      res.statusCode = 500
      res.end()
      resolve({ code: -1, stderr })
    })
    res.on('close', () => {
      if (child.exitCode === null) child.kill('SIGKILL')
    })
  })
}
