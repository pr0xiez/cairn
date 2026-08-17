import type { JobDefinition, StepResult } from '../services/types.ts'

export interface JobPayload {
  id: number
  run_id: number
  run_number: number
  key: string
  name: string
  timeout_minutes: number
  definition: JobDefinition
  repo: {
    id: number
    full_name: string
    owner: string
    name: string
    clone_url: string
    default_branch: string
  }
  ref: string
  sha: string
  head_branch: string | null
  event: string
  workflow_name: string
  workflow_path: string
  actor: string | null
  pull_number: number | null
  payload: Record<string, unknown>
  token: string
  secrets: Record<string, string>
  server_url: string
  run_url: string
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export class RunnerClient {
  private url: string
  private token: string | null
  constructor(url: string, token: string | null) {
    this.url = url.replace(/\/+$/, '')
    this.token = token
  }

  private async request<T>(
    method: string,
    p: string,
    body?: unknown,
    opts: { signal?: AbortSignal; text?: boolean } = {},
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'cairn-runner',
    }
    if (this.token) headers.authorization = `Bearer ${this.token}`
    let payload: string | undefined
    if (body !== undefined) {
      if (opts.text) {
        headers['content-type'] = 'text/plain; charset=utf-8'
        payload = String(body)
      } else {
        headers['content-type'] = 'application/json'
        payload = JSON.stringify(body)
      }
    }
    const res = await fetch(`${this.url}/api/v1/runners${p}`, {
      method,
      headers,
      body: payload,
      signal: opts.signal,
    })
    if (res.status === 204) return { status: 204, data: null as T }
    const text = await res.text()
    let data: unknown = text
    try {
      data = text ? JSON.parse(text) : null
    } catch {}
    if (!res.ok) {
      const msg = (data as { message?: string })?.message ?? text.slice(0, 200) ?? res.statusText
      throw new ApiError(res.status, `${method} ${p} → ${res.status}: ${msg}`)
    }
    return { status: res.status, data: data as T }
  }

  async register(input: {
    registration_token: string
    name: string
    labels: string[]
    version: string
    os: string
    arch: string
    hostname: string
  }) {
    const { data } = await this.request<{
      runner_id: number
      name: string
      labels: string[]
      token: string
      server_url: string
    }>('POST', '/register', input)
    return data
  }

  async me() {
    return (await this.request<{ id: number; name: string; labels: string[] }>('GET', '/me')).data
  }

  /** Long-poll for a job; resolves null when the server had nothing within its window. */
  async requestJob(signal?: AbortSignal): Promise<JobPayload | null> {
    const { status, data } = await this.request<{ job: JobPayload }>(
      'POST',
      '/jobs/request',
      {},
      { signal },
    )
    if (status === 204 || !data) return null
    return data.job
  }

  async sendLog(jobId: number, content: string): Promise<void> {
    await this.request('POST', `/jobs/${jobId}/logs`, content, { text: true })
  }

  async heartbeat(jobId: number): Promise<{ cancel: boolean }> {
    return (await this.request<{ cancel: boolean }>('POST', `/jobs/${jobId}/heartbeat`, {})).data
  }

  async complete(jobId: number, conclusion: string, steps: StepResult[]): Promise<void> {
    await this.request('POST', `/jobs/${jobId}/complete`, { conclusion, steps })
  }
}
