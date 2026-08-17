export interface UserRow {
  id: number
  kind: 'user' | 'org'
  username: string
  email: string | null
  display_name: string | null
  bio: string | null
  password_hash: string | null
  is_admin: boolean
  is_active: boolean
  external_provider: string | null
  external_id: string | null
  created_at: Date
  updated_at: Date
}

/** A user row without secrets — safe to hand to templates and the API. */
export type PublicUser = Omit<UserRow, 'password_hash'>

export interface RepoRow {
  id: number
  owner_id: number
  name: string
  description: string
  default_branch: string
  is_private: boolean
  is_archived: boolean
  next_issue_number: number
  next_run_number: number
  created_at: Date
  updated_at: Date
  pushed_at: Date | null
}

export interface RepoWithOwner extends RepoRow {
  owner_name: string
  owner_kind: 'user' | 'org'
  full_name: string
}

export type Permission = 'none' | 'read' | 'write' | 'admin'

export interface IssueRow {
  id: number
  repo_id: number
  number: number
  kind: 'issue' | 'pull'
  title: string
  body: string
  author_id: number | null
  state: 'open' | 'closed'
  comment_count: number
  created_at: Date
  updated_at: Date
  closed_at: Date | null
  closed_by: number | null
}

export interface IssueWithAuthor extends IssueRow {
  author_name: string | null
  labels: LabelRow[]
  /** Present for pull requests (null until merged). */
  merged_at?: Date | null
}

export interface PullRow {
  issue_id: number
  repo_id: number
  base_branch: string
  head_branch: string
  head_sha: string | null
  base_sha: string | null
  merged_at: Date | null
  merged_by: number | null
  merge_commit_sha: string | null
  merge_method: string | null
}

export type PullWithIssue = IssueWithAuthor & PullRow & { merged_by_name: string | null }

export interface CommentRow {
  id: number
  issue_id: number
  author_id: number | null
  body: string
  created_at: Date
  updated_at: Date
  author_name?: string | null
}

export interface IssueEventRow {
  id: number
  issue_id: number
  actor_id: number | null
  kind: string
  data: Record<string, unknown>
  created_at: Date
  actor_name?: string | null
}

export interface LabelRow {
  id: number
  repo_id: number
  name: string
  color: string
  description: string
}

export interface AccessTokenRow {
  id: number
  user_id: number
  name: string
  token_hash: string
  token_prefix: string
  scopes: string[]
  last_used_at: Date | null
  expires_at: Date | null
  created_at: Date
}

export interface RunnerRow {
  id: number
  name: string
  scope_kind: 'site' | 'owner' | 'repo'
  scope_id: number | null
  token_hash: string
  labels: string[]
  status: 'online' | 'busy' | 'offline'
  last_seen_at: Date | null
  version: string | null
  os: string | null
  arch: string | null
  hostname: string | null
  created_by: number | null
  created_at: Date
  updated_at: Date
}

export type RunStatus = 'queued' | 'in_progress' | 'completed'
export type JobStatus = 'waiting' | 'queued' | 'in_progress' | 'completed'
export type Conclusion = 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out'

export interface WorkflowRunRow {
  id: number
  repo_id: number
  number: number
  workflow_path: string
  workflow_name: string
  event: string
  ref: string
  sha: string
  head_branch: string | null
  actor_id: number | null
  status: RunStatus
  conclusion: Conclusion | null
  pull_number: number | null
  payload: Record<string, unknown>
  created_at: Date
  updated_at: Date
  started_at: Date | null
  completed_at: Date | null
  actor_name?: string | null
}

export interface StepDefinition {
  name: string
  run?: string
  uses?: string
  shell?: string
  workingDirectory?: string
  env?: Record<string, string>
  continueOnError?: boolean
  timeoutMinutes?: number
}

export interface JobDefinition {
  steps: StepDefinition[]
  env: Record<string, string>
  container: string | null
  checkout: boolean
  /** Fetch depth for the automatic checkout (0 = full). */
  fetchDepth: number
}

export interface StepResult {
  index: number
  name: string
  status: 'success' | 'failure' | 'skipped' | 'cancelled'
  exitCode: number | null
  startedAt: string
  completedAt: string
}

export interface JobRow {
  id: number
  run_id: number
  repo_id: number
  key: string
  name: string
  runs_on: string[]
  needs: string[]
  status: JobStatus
  conclusion: Conclusion | null
  runner_id: number | null
  definition: JobDefinition
  step_results: StepResult[]
  timeout_minutes: number
  cancel_requested: boolean
  job_token_hash: string | null
  log_storage_key: string | null
  log_bytes: number
  created_at: Date
  updated_at: Date
  assigned_at: Date | null
  started_at: Date | null
  completed_at: Date | null
  heartbeat_at: Date | null
  runner_name?: string | null
}

export interface SecretRow {
  id: number
  scope_kind: 'repo' | 'owner'
  scope_id: number
  name: string
  ciphertext: string
  created_by: number | null
  created_at: Date
  updated_at: Date
}
