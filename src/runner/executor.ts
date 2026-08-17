import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { StepDefinition, StepResult } from '../services/types.ts'
import type { JobPayload } from './client.ts'

export interface ExecutorOptions {
  workDir: string
  runnerName: string
  runnerLabels: string[]
  version: string
  /** Called with log text; may be called very frequently. */
  log: (text: string) => void
  /** Polled between steps and while a step runs; return true to cancel. */
  isCancelled: () => boolean
  /** Only used by tests to point git at a specific binary. */
  gitBin?: string
}

export interface ExecutionResult {
  conclusion: 'success' | 'failure' | 'cancelled' | 'timed_out'
  steps: StepResult[]
}

interface ShellSpec {
  cmd: string
  args: (script: string) => string[]
  ext: string
}

function shellSpec(shell: string | undefined): ShellSpec {
  const s = (shell ?? (process.platform === 'win32' ? 'pwsh' : 'bash')).trim()
  switch (s) {
    case 'bash':
      return {
        cmd: 'bash',
        args: (f) => ['--noprofile', '--norc', '-eo', 'pipefail', f],
        ext: '.sh',
      }
    case 'sh':
      return { cmd: 'sh', args: (f) => ['-e', f], ext: '.sh' }
    case 'pwsh':
      return {
        cmd: 'pwsh',
        args: (f) => [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `. '${f}'; exit $LASTEXITCODE`,
        ],
        ext: '.ps1',
      }
    case 'powershell':
      return {
        cmd: 'powershell',
        args: (f) => [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `. '${f}'; exit $LASTEXITCODE`,
        ],
        ext: '.ps1',
      }
    case 'python':
      return {
        cmd: process.platform === 'win32' ? 'python' : 'python3',
        args: (f) => [f],
        ext: '.py',
      }
    case 'node':
      return { cmd: 'node', args: (f) => [f], ext: '.js' }
    case 'cmd':
      return {
        cmd: 'cmd',
        args: (f) => ['/D', '/E:ON', '/V:OFF', '/S', '/C', `CALL "${f}"`],
        ext: '.cmd',
      }
    default: {
      // Custom template like `perl {0}`.
      const parts = s.split(/\s+/)
      const idx = parts.indexOf('{0}')
      const cmd = parts[0]!
      return {
        cmd,
        args: (f) =>
          idx === -1 ? [...parts.slice(1), f] : parts.slice(1).map((p) => (p === '{0}' ? f : p)),
        ext: '',
      }
    }
  }
}

function safeSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_')
}

function killTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'])
    else process.kill(-child.pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {}
  }
  setTimeout(() => {
    if (child.exitCode === null) {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid!, 'SIGKILL')
        else child.kill()
      } catch {}
    }
  }, 5000).unref()
}

export class JobExecutor {
  private opts: ExecutorOptions
  private job: JobPayload
  private current: ChildProcess | null = null
  private cancelled = false
  private timedOut = false

  constructor(job: JobPayload, opts: ExecutorOptions) {
    this.job = job
    this.opts = opts
  }

  /** Cancel the running step (if any) and skip the rest. */
  cancel(reason: 'cancelled' | 'timed_out' = 'cancelled') {
    if (reason === 'timed_out') this.timedOut = true
    this.cancelled = true
    if (this.current) killTree(this.current)
  }

  private log(text: string) {
    this.opts.log(text.endsWith('\n') ? text : `${text}\n`)
  }

  private baseEnv(workspace: string): Record<string, string> {
    const job = this.job
    const refName = job.ref.replace(/^refs\/(heads|tags)\//, '')
    const basic = Buffer.from(`x-access-token:${job.token}`).toString('base64')
    const serverOrigin = job.server_url.replace(/\/+$/, '')
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      CI: 'true',
      CAIRN: 'true',
      CAIRN_SERVER_URL: job.server_url,
      CAIRN_API_URL: `${job.server_url}/api/v1`,
      CAIRN_REPOSITORY: job.repo.full_name,
      CAIRN_REPOSITORY_OWNER: job.repo.owner,
      CAIRN_SHA: job.sha,
      CAIRN_REF: job.ref,
      CAIRN_REF_NAME: refName,
      CAIRN_HEAD_REF: job.head_branch ?? '',
      CAIRN_BASE_REF: String((job.payload as { base?: string }).base ?? ''),
      CAIRN_EVENT_NAME: job.event,
      CAIRN_RUN_ID: String(job.run_id),
      CAIRN_RUN_NUMBER: String(job.run_number),
      CAIRN_RUN_URL: job.run_url,
      CAIRN_JOB: job.key,
      CAIRN_JOB_ID: String(job.id),
      CAIRN_ACTOR: job.actor ?? '',
      CAIRN_WORKFLOW: job.workflow_name,
      CAIRN_WORKSPACE: workspace,
      CAIRN_TOKEN: job.token,
      CAIRN_RUNNER_NAME: this.opts.runnerName,
      CAIRN_RUNNER_OS:
        process.platform === 'win32'
          ? 'Windows'
          : process.platform === 'darwin'
            ? 'macOS'
            : 'Linux',
      // GitHub-compatible aliases so common tooling works unchanged.
      GITHUB_SERVER_URL: job.server_url,
      GITHUB_REPOSITORY: job.repo.full_name,
      GITHUB_REPOSITORY_OWNER: job.repo.owner,
      GITHUB_SHA: job.sha,
      GITHUB_REF: job.ref,
      GITHUB_REF_NAME: refName,
      GITHUB_HEAD_REF: job.head_branch ?? '',
      GITHUB_BASE_REF: String((job.payload as { base?: string }).base ?? ''),
      GITHUB_EVENT_NAME: job.event,
      GITHUB_RUN_ID: String(job.run_id),
      GITHUB_RUN_NUMBER: String(job.run_number),
      GITHUB_JOB: job.key,
      GITHUB_ACTOR: job.actor ?? '',
      GITHUB_WORKFLOW: job.workflow_name,
      GITHUB_WORKSPACE: workspace,
      GITHUB_TOKEN: job.token,
      RUNNER_NAME: this.opts.runnerName,
      RUNNER_OS:
        process.platform === 'win32'
          ? 'Windows'
          : process.platform === 'darwin'
            ? 'macOS'
            : 'Linux',
      RUNNER_TEMP: path.join(this.opts.workDir, '_temp'),
      // Authenticate every git call to this server without touching config files.
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.${serverOrigin}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    }
    return env
  }

  private async git(args: string[], cwd: string, env: Record<string, string>): Promise<number> {
    return this.spawnAndStream(this.opts.gitBin ?? 'git', args, cwd, env, undefined)
  }

  private spawnAndStream(
    cmd: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number | undefined,
  ): Promise<number> {
    return new Promise((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(cmd, args, {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        })
      } catch (err) {
        this.log(
          `##[error]Failed to start ${cmd}: ${err instanceof Error ? err.message : String(err)}`,
        )
        resolve(127)
        return
      }
      this.current = child
      let timer: NodeJS.Timeout | undefined
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.log(
            `##[error]Step exceeded its timeout of ${Math.round(timeoutMs / 60000)} minute(s); terminating.`,
          )
          this.timedOut = true
          killTree(child)
        }, timeoutMs)
      }
      const onData = (d: Buffer) => this.opts.log(d.toString('utf8'))
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('error', (err) => {
        this.log(`##[error]${cmd}: ${err.message}`)
      })
      child.on('close', (code, signal) => {
        if (timer) clearTimeout(timer)
        this.current = null
        resolve(
          code ??
            (signal
              ? 128 + (os.constants.signals[signal as keyof typeof os.constants.signals] ?? 1)
              : 1),
        )
      })
    })
  }

  private async checkout(workspace: string, env: Record<string, string>): Promise<boolean> {
    const job = this.job
    const depth = job.definition.fetchDepth
    this.log('##[group]Checkout')
    this.log(`Repository: ${job.repo.full_name}  ref: ${job.ref}  sha: ${job.sha}`)
    let ok = true
    const run = async (args: string[]) => {
      const code = await this.git(args, workspace, env)
      if (code !== 0) ok = false
      return code
    }
    if (!existsSync(path.join(workspace, '.git'))) {
      await rm(workspace, { recursive: true, force: true })
      await mkdir(workspace, { recursive: true })
      await run(['init', '--quiet'])
      await run(['remote', 'add', 'origin', job.repo.clone_url])
    } else {
      await run(['remote', 'set-url', 'origin', job.repo.clone_url])
    }
    if (ok) {
      const refspec =
        job.ref.startsWith('refs/heads/') || job.ref.startsWith('refs/tags/')
          ? `+${job.ref}:refs/remotes/origin/${job.ref.replace(/^refs\/(heads|tags)\//, '')}`
          : job.sha
      const fetchArgs = ['fetch', '--no-tags', '--prune', '--no-recurse-submodules']
      if (depth > 0) fetchArgs.push(`--depth=${depth}`)
      const code = await this.git([...fetchArgs, 'origin', refspec], workspace, env)
      // The ref may have moved on since the run was queued; fetch the exact commit as a fallback.
      const have = await this.git(['cat-file', '-e', `${job.sha}^{commit}`], workspace, env)
      if (code !== 0 || have !== 0) {
        const c2 = await this.git([...fetchArgs, 'origin', job.sha], workspace, env)
        if (c2 !== 0) ok = false
      }
    }
    if (ok) {
      if ((await run(['checkout', '--force', '--quiet', job.sha])) === 0) {
        await this.git(['clean', '-ffdx', '--quiet'], workspace, env)
        await this.git(['log', '-1', '--format=HEAD is now at %h %s'], workspace, env)
      }
    }
    if (!ok) this.log('##[error]Checkout failed')
    this.log('##[endgroup]')
    return ok
  }

  async run(): Promise<ExecutionResult> {
    const job = this.job
    const workspace = path.join(
      this.opts.workDir,
      safeSegment(job.repo.owner),
      safeSegment(job.repo.name),
    )
    const tempDir = path.join(this.opts.workDir, '_temp', String(job.id))
    await mkdir(workspace, { recursive: true })
    await mkdir(tempDir, { recursive: true })
    const steps: StepResult[] = []
    const startedAt = new Date().toISOString()
    let conclusion: ExecutionResult['conclusion'] = 'success'

    this.log('##[group]Set up job')
    this.log(
      `Runner: ${this.opts.runnerName} (cairn-runner ${this.opts.version}, ${process.platform}/${process.arch})`,
    )
    this.log(`Labels: ${this.opts.runnerLabels.join(', ')}`)
    this.log(`Job: ${job.workflow_name} / ${job.name}  (run #${job.run_number}, ${job.event})`)
    this.log(`Workspace: ${workspace}`)
    this.log('##[endgroup]')

    if (job.definition.container) {
      this.log(
        `##[warning]container: "${job.definition.container}" is not supported by this runner; steps run directly on the host.`,
      )
    }

    const env = this.baseEnv(workspace)
    for (const [k, v] of Object.entries(job.definition.env)) env[k] = v
    for (const [k, v] of Object.entries(job.secrets)) env[k] = v

    let checkoutOk = true
    if (job.definition.checkout) checkoutOk = await this.checkout(workspace, env)
    if (!checkoutOk) {
      steps.push({
        index: -1,
        name: 'Checkout',
        status: 'failure',
        exitCode: 1,
        startedAt,
        completedAt: new Date().toISOString(),
      })
      return { conclusion: 'failure', steps }
    }

    const defs: StepDefinition[] = job.definition.steps
    let failed = false
    for (let i = 0; i < defs.length; i++) {
      const step = defs[i]!
      const name = step.name || `Step ${i + 1}`
      const stepStart = new Date().toISOString()
      if (this.cancelled || this.opts.isCancelled()) {
        steps.push({
          index: i,
          name,
          status: 'cancelled',
          exitCode: null,
          startedAt: stepStart,
          completedAt: stepStart,
        })
        continue
      }
      if (failed) {
        steps.push({
          index: i,
          name,
          status: 'skipped',
          exitCode: null,
          startedAt: stepStart,
          completedAt: stepStart,
        })
        continue
      }
      if (step.uses) {
        this.log(`##[group]${name}`)
        this.log(
          'Repository already checked out by the runner (actions/checkout is a no-op on Cairn).',
        )
        this.log('##[endgroup]')
        steps.push({
          index: i,
          name,
          status: 'success',
          exitCode: 0,
          startedAt: stepStart,
          completedAt: new Date().toISOString(),
        })
        continue
      }
      this.log(`##[group]${name}`)
      const spec = shellSpec(step.shell)
      const scriptPath = path.join(tempDir, `step-${i}${spec.ext}`)
      const script = step.run ?? ''
      await writeFile(scriptPath, spec.ext === '.cmd' ? script.replace(/\n/g, '\r\n') : script, {
        mode: 0o700,
      })
      const stepEnv = { ...env, ...(step.env ?? {}) }
      const cwd = step.workingDirectory ? path.resolve(workspace, step.workingDirectory) : workspace
      const timeoutMs = step.timeoutMinutes ? step.timeoutMinutes * 60_000 : undefined
      // Echo the script like GitHub does, so logs are self-describing.
      this.log(
        script
          .split('\n')
          .filter((l) => l.trim().length)
          .map((l) => `$ ${l}`)
          .join('\n'),
      )
      const code = await this.spawnAndStream(
        spec.cmd,
        spec.args(scriptPath),
        cwd,
        stepEnv,
        timeoutMs,
      )
      const completedAt = new Date().toISOString()
      if (this.cancelled) {
        this.log('##[error]The step was cancelled.')
        this.log('##[endgroup]')
        steps.push({
          index: i,
          name,
          status: 'cancelled',
          exitCode: code,
          startedAt: stepStart,
          completedAt,
        })
        continue
      }
      if (code !== 0) {
        this.log(`##[error]Process completed with exit code ${code}.`)
        this.log('##[endgroup]')
        if (step.continueOnError) {
          this.log('##[warning]continue-on-error is set; proceeding.')
          steps.push({
            index: i,
            name,
            status: 'success',
            exitCode: code,
            startedAt: stepStart,
            completedAt,
          })
        } else {
          steps.push({
            index: i,
            name,
            status: 'failure',
            exitCode: code,
            startedAt: stepStart,
            completedAt,
          })
          failed = true
        }
        continue
      }
      this.log('##[endgroup]')
      steps.push({
        index: i,
        name,
        status: 'success',
        exitCode: 0,
        startedAt: stepStart,
        completedAt,
      })
    }

    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    if (this.timedOut) conclusion = 'timed_out'
    else if (this.cancelled || this.opts.isCancelled()) conclusion = 'cancelled'
    else if (failed) conclusion = 'failure'
    this.log(`##[group]Complete job`)
    this.log(`Job finished with conclusion: ${conclusion}`)
    this.log('##[endgroup]')
    return { conclusion, steps }
  }
}
