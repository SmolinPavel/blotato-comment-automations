-- Comment-triggered automations. Postgres is the only stateful dependency:
-- it is the source of truth for definitions, run state, the inbound inbox,
-- the outbound ledger and the job queue, so every state transition and the
-- job that follows it commit atomically.

create table if not exists social_accounts (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null,
  platform            text not null check (platform in ('instagram', 'fake')),
  external_account_id text not null,             -- IG professional account id (webhook entry.id)
  username            text,
  access_token        text,                      -- encrypted at rest (KMS) in production
  token_expires_at    timestamptz,
  created_at          timestamptz not null default now(),
  unique (platform, external_account_id)
);

create table if not exists automations (
  id                uuid primary key default gen_random_uuid(),
  workspace_id      uuid not null,
  social_account_id uuid not null references social_accounts(id),
  name              text not null,
  status            text not null default 'active' check (status in ('active', 'paused', 'archived')),
  current_version   int  not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists automations_account_active on automations (social_account_id) where status = 'active';

-- Definitions are immutable once written. A run pins the version it started
-- on, so editing an automation never changes a conversation mid-flight.
create table if not exists automation_versions (
  automation_id uuid not null references automations(id),
  version       int  not null,
  definition    jsonb not null,
  created_at    timestamptz not null default now(),
  primary key (automation_id, version)
);

-- The person on the other side (commenter / DM sender), per connected account.
create table if not exists contacts (
  id                      uuid primary key default gen_random_uuid(),
  social_account_id       uuid not null references social_accounts(id),
  external_user_id        text not null,          -- id from the comment webhook
  messaging_user_id       text,                   -- IGSID as returned by the messaging API
  username                text,
  attributes              jsonb not null default '{}',   -- captured data, e.g. email
  last_inbound_message_at timestamptz,            -- opens the platform's 24h messaging window
  created_at              timestamptz not null default now(),
  unique (social_account_id, external_user_id)
);
create index if not exists contacts_messaging_id on contacts (social_account_id, messaging_user_id);

-- Transactional inbox: every webhook item lands here exactly once.
create table if not exists inbound_events (
  id                bigserial primary key,
  dedupe_key        text not null unique,          -- ig:comment:<id> / ig:message:<mid>
  social_account_id uuid not null references social_accounts(id),
  kind              text not null check (kind in ('comment', 'message')),
  payload           jsonb not null,
  occurred_at       timestamptz not null,
  received_at       timestamptz not null default now(),
  outcome           text                           -- set by the router: what happened to it
);

create table if not exists automation_runs (
  id                 uuid primary key default gen_random_uuid(),
  automation_id      uuid not null references automations(id),
  automation_version int  not null,
  social_account_id  uuid not null references social_accounts(id),
  contact_id         uuid not null references contacts(id),
  trigger_ref        text not null,                -- the comment id that started it
  status             text not null check (status in ('running', 'waiting', 'completed', 'failed', 'cancelled')),
  step_index         int  not null default 0,
  context            jsonb not null default '{}',  -- trigger data + captured vars
  wait               jsonb,                        -- { stepId, token, attempts, expiresAt } while waiting
  outcome            text,                         -- completed / timed_out / no_valid_reply / superseded / error code
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  finished_at        timestamptz,
  -- Idempotent fan-out: one comment starts an automation at most once.
  unique (automation_id, trigger_ref)
);
-- A contact can be in at most one "waiting for your reply" conversation per
-- account, so an inbound DM always has exactly one place to go.
create unique index if not exists runs_one_waiting_per_contact
  on automation_runs (social_account_id, contact_id) where status = 'waiting';
create index if not exists runs_active_by_contact
  on automation_runs (automation_id, contact_id) where status in ('running', 'waiting');

-- Append-only timeline of each run, for support/debugging and analytics.
create table if not exists run_events (
  id     bigserial primary key,
  run_id uuid not null references automation_runs(id),
  type   text not null,
  data   jsonb not null default '{}',
  at     timestamptz not null default now()
);
create index if not exists run_events_run on run_events (run_id, id);

-- Outbound ledger: every side effect on the platform has a deterministic
-- idempotency key, so a retried step never sends twice once it is known sent.
create table if not exists outbound_actions (
  id                bigserial primary key,
  idempotency_key   text not null unique,          -- <run>:<step>[:<attempt>]
  run_id            uuid not null references automation_runs(id),
  social_account_id uuid not null references social_accounts(id),
  kind              text not null check (kind in ('reply_to_comment', 'send_dm')),
  request           jsonb not null,
  status            text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  external_id       text,
  attempts          int  not null default 0,
  last_error        text,
  sending_at        timestamptz,                   -- when the current send attempt started
  created_at        timestamptz not null default now(),
  sent_at           timestamptz
);
create index if not exists outbound_sent_by_account on outbound_actions (social_account_id, sent_at) where status = 'sent';

-- Durable job queue (FOR UPDATE SKIP LOCKED). A lease that runs out makes
-- the job claimable again, so a crashed worker's job is picked up by another.
create table if not exists jobs (
  id           bigserial primary key,
  kind         text not null,
  payload      jsonb not null,
  dedupe_key   text,
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'dead')),
  run_at       timestamptz not null default now(),
  attempts     int not null default 0,
  max_attempts int not null default 8,
  locked_until timestamptz,
  locked_by    text,
  last_error   text,
  created_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create index if not exists jobs_ready on jobs (run_at) where status = 'queued';
create index if not exists jobs_leased on jobs (locked_until) where status = 'running';
-- At most one *queued* job per dedupe key (e.g. one pending "advance" per
-- run). Running jobs are excluded on purpose: a run can become ready again
-- while the job that parked it is still finishing, and that wake-up must not
-- be dropped. Two concurrent advances of one run are safe (see executor).
create unique index if not exists jobs_queued_dedupe on jobs (dedupe_key) where status = 'queued';
