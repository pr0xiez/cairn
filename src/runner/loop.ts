import { RunnerClient } from './client.ts'
import type { RunnerConfig } from './config.ts'
import { JobExecutor } from './executor.ts'

export const RUNNER_VERSION = '0.1.0'

export interface LoopOptions {
  /** Wait for exactly one job, run it, then exit (ephemeral / one-shot runners). */
  once?: boolean
  /** Run jobs until the server reports an empty queue, then exit (batch mode, tests). */
  drain?: boolean
  logger?: (msg: string) => void
  gitBin?: string
  /** Heartbeat interval in ms (default 10s). */
  heartbeatMs?: number
}

/** Buffers log output and ships it to the server in batches. */
class LogShipper {
  private buf = ''
  private timer: NodeJS.Timeout | null = null
  private inflight: Promise<void> = Promise.resolve()
  private failures = 0
  private client: RunnerClient
  private jobId: number
  private onError: (err: unknown) => void
  constructor(client: RunnerClient, jobId: number, onError: (err: unknown) => void) {
    this.client = client
    this.jobId = jobId
    this.onError = onError
  }
  write(text: string) {
    this.buf += text
    if (this.buf.length >= 16 * 1024) void this.flush()
    else if (!this.timer) this.timer = setTimeout(() => void this.flush(), 400)
  }
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.buf) return this.inflight
    const chunk = this.buf
    this.buf = ''
    this.inflight = this.inflight
      .then(() => this.client.sendLog(this.jobId, chunk))
      .then(() => {
        this.failures = 0
      })
      .catch((err) => {
        this.failures++
        if (this.failures <= 3) this.onError(err)
      })
    return this.inflight
  }
  async close() {
    await this.flush()
    await this.inflight
  }
}

export async function runLoop(cfg: RunnerConfig, opts: LoopOptions = {}): Promise<void> {
  const log = opts.logger ?? ((m: string) => process.stderr.write(`[cairn-runner] ${m}\n`))
  const client = new RunnerClient(cfg.url, cfg.token)
  let stopping = false
  let current: JobExecutor | null = null
  const stop = () => {
    if (stopping) {
      log('forced exit')
      process.exit(1)
    }
    stopping = true
    log('shutting down — finishing current job (press again to force)')
    current?.cancel('cancelled')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  log(
    `connected to ${cfg.url} as "${cfg.name}" (labels: ${cfg.labels.join(', ')}); waiting for jobs`,
  )
  let backoff = 1000
  try {
    while (!stopping) {
      let job: Awaited<ReturnType<typeof client.requestJob>>
      try {
        job = await client.requestJob()
        backoff = 1000
      } catch (err) {
        const status = (err as { status?: number }).status
        if (status === 401) {
          log('runner token rejected by the server (was the runner removed?) — exiting')
          process.exitCode = 2
          return
        }
        log(
          `request failed: ${err instanceof Error ? err.message : String(err)}; retrying in ${backoff / 1000}s`,
        )
        await new Promise((r) => setTimeout(r, backoff))
        backoff = Math.min(backoff * 2, 60_000)
        continue
      }
      if (!job) {
        if (opts.drain) return
        continue
      }
      log(`running job #${job.id} ${job.repo.full_name} · ${job.workflow_name} / ${job.name}`)
      const shipper = new LogShipper(client, job.id, (err) =>
        log(`log upload failed: ${err instanceof Error ? err.message : String(err)}`),
      )
      let cancelRequested = false
      const executor = new JobExecutor(job, {
        workDir: cfg.workDir,
        runnerName: cfg.name,
        runnerLabels: cfg.labels,
        version: RUNNER_VERSION,
        log: (t) => shipper.write(t),
        isCancelled: () => cancelRequested,
        gitBin: opts.gitBin,
      })
      current = executor
      const jobTimer = setTimeout(() => executor.cancel('timed_out'), job.timeout_minutes * 60_000)
      const hb = setInterval(async () => {
        try {
          const { cancel } = await client.heartbeat(job.id)
          if (cancel && !cancelRequested) {
            cancelRequested = true
            log(`cancellation requested for job #${job.id}`)
            executor.cancel('cancelled')
          }
        } catch (err) {
          log(`heartbeat failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }, opts.heartbeatMs ?? 10_000)
      let result: Awaited<ReturnType<typeof executor.run>>
      try {
        result = await executor.run()
      } catch (err) {
        shipper.write(
          `##[error]Runner crashed while executing the job: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
        )
        result = { conclusion: 'failure', steps: [] }
      } finally {
        clearInterval(hb)
        clearTimeout(jobTimer)
        current = null
      }
      await shipper.close()
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await client.complete(job.id, result.conclusion, result.steps)
          break
        } catch (err) {
          log(
            `failed to report completion (attempt ${attempt + 1}): ${err instanceof Error ? err.message : String(err)}`,
          )
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
        }
      }
      log(`job #${job.id} finished: ${result.conclusion}`)
      if (opts.once) return
    }
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
