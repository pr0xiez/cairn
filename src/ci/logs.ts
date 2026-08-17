import type { AppContext } from '../context.ts'
import type { JobRow } from '../services/types.ts'

const MAX_LOG_BYTES = 32 * 1024 * 1024

export async function appendJobLog(
  ctx: AppContext,
  job: JobRow,
  content: string,
): Promise<{ seq: number } | null> {
  if (!content) return null
  if (job.log_bytes >= MAX_LOG_BYTES) return null
  const chunk =
    job.log_bytes + Buffer.byteLength(content) > MAX_LOG_BYTES
      ? `${content.slice(0, 1024)}\n[log truncated: limit reached]\n`
      : content
  const row = await ctx.db.one<{ seq: number }>(
    `insert into job_log_chunks (job_id, seq, content)
     values ($1, coalesce((select max(seq) from job_log_chunks where job_id = $1), 0) + 1, $2) returning seq`,
    [job.id, chunk],
  )
  await ctx.db.query('update jobs set log_bytes = log_bytes + $2 where id = $1', [
    job.id,
    Buffer.byteLength(chunk),
  ])
  const seq = row?.seq ?? 0
  ctx.events.emit('job:log', { jobId: job.id, seq, content: chunk })
  return { seq }
}

export async function readJobLogChunks(
  ctx: AppContext,
  jobId: number,
  afterSeq = 0,
): Promise<{ seq: number; content: string }[]> {
  return ctx.db.many(
    'select seq, content from job_log_chunks where job_id = $1 and seq > $2 order by seq',
    [jobId, afterSeq],
  )
}

/** Full log text: from storage once archived, else from live chunks. */
export async function readJobLog(ctx: AppContext, job: JobRow): Promise<string> {
  if (job.log_storage_key) {
    const buf = await ctx.storage.get(job.log_storage_key)
    if (buf) return buf.toString('utf8')
  }
  const chunks = await readJobLogChunks(ctx, job.id)
  return chunks.map((c) => c.content).join('')
}

/** Move a finished job's log from the DB into object storage. */
export async function archiveJobLog(ctx: AppContext, job: JobRow): Promise<void> {
  if (job.log_storage_key) return
  const chunks = await readJobLogChunks(ctx, job.id)
  const text = chunks.map((c) => c.content).join('')
  const key = `logs/${job.repo_id}/${job.run_id}/${job.id}.txt`
  try {
    await ctx.storage.put(key, text, 'text/plain; charset=utf-8')
  } catch (err) {
    ctx.log.error('failed to archive job log; keeping it in the database', { jobId: job.id, err })
    return
  }
  await ctx.db.tx(async (tx) => {
    await tx.query('update jobs set log_storage_key = $2 where id = $1', [job.id, key])
    await tx.query('delete from job_log_chunks where job_id = $1', [job.id])
  })
}
