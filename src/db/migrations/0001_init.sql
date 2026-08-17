-- Cairn initial schema. Users and organisations share one table (kind), like GitHub.

create table users (
  id serial primary key,
  kind text not null default 'user' check (kind in ('user','org')),
  username text not null unique,
  email text unique,
  display_name text,
  bio text,
  password_hash text,
  is_admin boolean not null default false,
  is_active boolean not null default true,
  external_provider text,
  external_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index users_external_idx on users (external_provider, external_id) where external_id is not null;

create table sessions (
  id text primary key,
  user_id int not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ip text,
  user_agent text
);
create index sessions_user_idx on sessions (user_id);

create table access_tokens (
  id serial primary key,
  user_id int not null references users(id) on delete cascade,
  name text not null,
  token_hash text not null unique,
  token_prefix text not null,
  scopes text[] not null default '{}',
  last_used_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table org_members (
  org_id int not null references users(id) on delete cascade,
  user_id int not null references users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner','member')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);

create table repos (
  id serial primary key,
  owner_id int not null references users(id) on delete cascade,
  name text not null,
  description text not null default '',
  default_branch text not null default 'main',
  is_private boolean not null default true,
  is_archived boolean not null default false,
  next_issue_number int not null default 1,
  next_run_number int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  pushed_at timestamptz
);
create unique index repos_owner_name_idx on repos (owner_id, lower(name));

create table collaborators (
  repo_id int not null references repos(id) on delete cascade,
  user_id int not null references users(id) on delete cascade,
  permission text not null check (permission in ('read','write','admin')),
  created_at timestamptz not null default now(),
  primary key (repo_id, user_id)
);

create table issues (
  id serial primary key,
  repo_id int not null references repos(id) on delete cascade,
  number int not null,
  kind text not null default 'issue' check (kind in ('issue','pull')),
  title text not null,
  body text not null default '',
  author_id int references users(id) on delete set null,
  state text not null default 'open' check (state in ('open','closed')),
  comment_count int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by int references users(id) on delete set null,
  unique (repo_id, number)
);
create index issues_repo_kind_state_idx on issues (repo_id, kind, state, number desc);

create table pull_requests (
  issue_id int primary key references issues(id) on delete cascade,
  repo_id int not null references repos(id) on delete cascade,
  base_branch text not null,
  head_branch text not null,
  head_sha text,
  base_sha text,
  merged_at timestamptz,
  merged_by int references users(id) on delete set null,
  merge_commit_sha text,
  merge_method text
);
create index pull_requests_repo_head_idx on pull_requests (repo_id, head_branch);

create table comments (
  id serial primary key,
  issue_id int not null references issues(id) on delete cascade,
  author_id int references users(id) on delete set null,
  body text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index comments_issue_idx on comments (issue_id, id);

create table issue_events (
  id serial primary key,
  issue_id int not null references issues(id) on delete cascade,
  actor_id int references users(id) on delete set null,
  kind text not null,
  data jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index issue_events_issue_idx on issue_events (issue_id, id);

create table labels (
  id serial primary key,
  repo_id int not null references repos(id) on delete cascade,
  name text not null,
  color text not null default '#ededed',
  description text not null default '',
  unique (repo_id, name)
);

create table issue_labels (
  issue_id int not null references issues(id) on delete cascade,
  label_id int not null references labels(id) on delete cascade,
  primary key (issue_id, label_id)
);

-- Secrets exposed to CI jobs. scope_kind: 'repo' (scope_id = repo id) or 'owner' (user/org id).
create table secrets (
  id serial primary key,
  scope_kind text not null check (scope_kind in ('repo','owner')),
  scope_id int not null,
  name text not null,
  ciphertext text not null,
  created_by int references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (scope_kind, scope_id, name)
);

-- Self-hosted runners. scope_kind: 'site' (scope_id null), 'owner' (user/org id), 'repo' (repo id).
create table runners (
  id serial primary key,
  name text not null,
  scope_kind text not null check (scope_kind in ('site','owner','repo')),
  scope_id int,
  token_hash text not null unique,
  labels text[] not null default '{}',
  status text not null default 'offline' check (status in ('online','busy','offline')),
  last_seen_at timestamptz,
  version text,
  os text,
  arch text,
  hostname text,
  created_by int references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index runners_scope_idx on runners (scope_kind, scope_id);

create table runner_registration_tokens (
  id serial primary key,
  scope_kind text not null check (scope_kind in ('site','owner','repo')),
  scope_id int,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_by int references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table workflow_runs (
  id serial primary key,
  repo_id int not null references repos(id) on delete cascade,
  number int not null,
  workflow_path text not null,
  workflow_name text not null,
  event text not null,
  ref text not null,
  sha text not null,
  head_branch text,
  actor_id int references users(id) on delete set null,
  status text not null default 'queued' check (status in ('queued','in_progress','completed')),
  conclusion text check (conclusion in ('success','failure','cancelled','skipped','timed_out')),
  pull_number int,
  payload jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  unique (repo_id, number)
);
create index workflow_runs_repo_idx on workflow_runs (repo_id, id desc);
create index workflow_runs_sha_idx on workflow_runs (repo_id, sha);

create table jobs (
  id serial primary key,
  run_id int not null references workflow_runs(id) on delete cascade,
  repo_id int not null references repos(id) on delete cascade,
  key text not null,
  name text not null,
  runs_on text[] not null default '{self-hosted}',
  needs text[] not null default '{}',
  status text not null default 'queued' check (status in ('waiting','queued','in_progress','completed')),
  conclusion text check (conclusion in ('success','failure','cancelled','skipped','timed_out')),
  runner_id int references runners(id) on delete set null,
  definition jsonb not null,
  step_results jsonb not null default '[]',
  timeout_minutes int not null default 60,
  cancel_requested boolean not null default false,
  job_token_hash text,
  log_storage_key text,
  log_bytes int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  assigned_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  heartbeat_at timestamptz,
  unique (run_id, key)
);
create index jobs_status_idx on jobs (status, created_at);
create index jobs_runner_idx on jobs (runner_id) where status = 'in_progress';

create table job_log_chunks (
  job_id int not null references jobs(id) on delete cascade,
  seq int not null,
  content text not null,
  created_at timestamptz not null default now(),
  primary key (job_id, seq)
);
