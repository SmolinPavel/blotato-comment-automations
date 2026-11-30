# Comment-triggered automations: design

The brief's example: when someone comments "pricing" on any Instagram post,
reply "Sent you a DM!", DM them asking for their email, wait for the reply, and
once an email arrives, DM them a link.

The hard parts are not the four steps. They are the things around them:

- the **wait**, which can last up to a day and has to survive deploys and crashes;
- **duplicates**: Meta delivers webhooks at least once, and our own reply
  comes back as a comment webhook;
- **concurrency**: many workers, and a reply racing a timeout;
- **Instagram's messaging rules**: one private reply per comment and a 24h window.

This design is built around those parts.

## 1. Architecture

```mermaid
flowchart LR
  IG[Instagram webhooks] -->|POST, HMAC signed| WH[Webhook handler<br/>verify, normalize]
  WH -->|insert, deduped| IN[(inbound_events)]
  WH -->|same tx| Q[(jobs)]
  Q --> W[Workers 1..N]
  W -->|route_event| R[Router<br/>comment: start run<br/>message: resume run]
  W -->|advance_run / wait_timeout / send_reprompt| X[Executor<br/>step state machine]
  R --> RUNS[(automation_runs)]
  X --> RUNS
  X -->|ledger first| OUT[(outbound_actions)]
  X -->|reply / DM| P[PlatformClient<br/>Instagram adapter]
  API[Management API] --> DEF[(automations +<br/>automation_versions)]
```

**Postgres is the only stateful dependency.** It holds the definitions, the
run state, the inbound inbox, the outbound ledger and the job queue
(`FOR UPDATE SKIP LOCKED`). This is the central decision. A state change and
the job that continues it commit in **one transaction**, so there is no window
where a run is saved but its next job is lost, and no outbox relay is needed.
At this workload (thousands to low millions of steps per day per region),
Postgres is plenty, and it saves operating Redis/SQS plus a workflow engine.
The queue sits behind four functions (`enqueue`, `claim`, `complete`, `fail`),
so it can move to SQS or Temporal later without touching the engine.

**Why not Temporal / Step Functions?** They fit long waits well, and I would
consider Temporal at larger scale or once flows gain real branching. For this
feature the durable state is small (one row per run), the waits are bounded
(24h), and every transition is a short transaction. A homegrown state machine
on the database we already run keeps the system inspectable with SQL, and it
leaves us one less platform to operate. The cost is that the run lifecycle
(timers, leases, retries) is our own code, which is what the tests below cover.

**Process layout.** The webhook tier and the workers are the same codebase,
deployed separately in production (the demo runs both in one process). The
webhook tier scales on request rate and does almost nothing: it verifies, inserts
and returns 200. Workers scale on queue depth.

## 2. Data model

| Table | Purpose | Key constraints |
| --- | --- | --- |
| `social_accounts` | A connected IG professional account + token | unique `(platform, external_account_id)` |
| `automations` | Name, status (`active`/`paused`/`archived`), `current_version` | |
| `automation_versions` | Immutable JSON definition per version | PK `(automation_id, version)` |
| `contacts` | The person on the other side, per account; captured attributes (`email`), `last_inbound_message_at` | unique `(account, external_user_id)` |
| `inbound_events` | Transactional inbox of webhook items + routing `outcome` | unique `dedupe_key` (`ig:comment:<id>`, `ig:message:<mid>`) |
| `automation_runs` | One execution: pinned version, `step_index`, `status`, `context` (trigger + captured vars), `wait` state | unique `(automation_id, trigger_ref)`; partial unique `(account, contact) where status='waiting'` |
| `run_events` | Append-only timeline per run (support, debugging, analytics) | |
| `outbound_actions` | Ledger of every side effect, one row per idempotency key | unique `idempotency_key` |
| `jobs` | Queue: `run_at`, lease (`locked_until`), attempts, `dedupe_key` | partial unique `dedupe_key where status='queued'` |

### The definition

```jsonc
{
  "trigger": { "type": "comment", "posts": "all", "match": { "mode": "keywords", "keywords": ["pricing"], "matchType": "word" } },
  "reentry": "skip_if_active",
  "steps": [
    { "id": "reply",     "type": "reply_to_comment", "text": "Sent you a DM!" },
    { "id": "ask_email", "type": "send_dm",          "text": "Hey {{contact.username}}! What's the best email…?" },
    { "id": "get_email", "type": "wait_for_reply",
      "capture": { "var": "email", "validate": { "kind": "email" }, "saveToContact": true },
      "invalidReplyText": "Hmm, that doesn't look like an email…", "maxAttempts": 3,
      "timeoutSeconds": 82800, "onTimeout": "end" },
    { "id": "send_link", "type": "send_dm",          "text": "Thanks! Here's our pricing: https://…" }
  ]
}
```

**How general it is, and why.** It is a trigger plus a *linear list of
typed steps*, with branching only where this domain needs it: inside a wait
(valid reply / invalid reply → re-prompt / give up / timeout). Comment-to-DM
funnels are almost all linear, so a general graph engine would add a builder UI,
cycle detection and harder versioning for little customer value. It can still
grow:

- **New step types** (`tag_contact`, `http_webhook`, `send_email`, `delay`,
  AI-written replies) are one union member in `Step` plus one executor branch.
- **New triggers** (DM keyword, story reply, new follower) are a union member in
  `Trigger` plus a router function. The run machinery does not change.
- **Branching** comes later as an optional `next`/`branches` on steps. Steps
  already have stable `id`s, and runs track position, so this extends the
  schema without breaking what is already stored.
- **Other platforms** come in behind `PlatformClient`. Platform rules that limit
  what a definition can do (see §4) are checked when the definition is saved.

**Versioning.** Saving a definition writes a new immutable version. A run
pins `automation_version` when it starts, so editing the automation never
changes a conversation already in progress (for example, renaming the
variable a running wait captures into).

**Templates** are deliberately minimal (`{{contact.username}}`,
`{{vars.email}}`, `{{trigger.text}}`). A missing value renders empty, so a
customer never sees a raw `{{…}}`.

## 3. Execution model

A run is a persistent state machine:

```
running ──(action step: reply / DM)──► running (step_index+1)
running ──(wait_for_reply)───────────► waiting
waiting ──(valid reply)──────────────► running (var captured, step_index+1)
waiting ──(invalid reply, attempts<max)► waiting (+ re-prompt DM)
waiting ──(invalid reply, attempts=max)► completed / no_valid_reply
waiting ──(timeout)──────────────────► completed / timed_out   (or continue)
waiting ──(newer run waits on same contact)► cancelled / superseded
running ──(no more steps)────────────► completed
running ──(permanent platform error)─► failed / <code>
```

Four kinds of job drive it:

| Job | Enqueued by | Does |
| --- | --- | --- |
| `route_event` | webhook ingest | comment → match automations, create a run; message → resume the waiting run |
| `advance_run` | router, reply delivery, timeout(continue) | runs action steps until the run waits or ends (at most 10 per job) |
| `wait_timeout` | entering a wait (`run_at = expiresAt`) | if the run is still waiting **with the same wait token**, end or continue it |
| `send_reprompt` | an invalid reply | sends `invalidReplyText` if the run is still on that wait |

**Comments.** The router checks for the account's own comments first (our "Sent
you a DM!" reply comes back as a webhook, and an "any comment" automation would
otherwise loop on itself). Then it upserts the contact, evaluates the active
automations, applies the re-entry policy and inserts the run. `unique
(automation_id, trigger_ref = comment_id)` makes this idempotent. **A comment
starts at most one automation:** keyword automations rank above catch-alls, then
the oldest wins. The reason is that Instagram allows one private reply per
comment, so two automations firing on one comment would race for it and one
would always fail.

**Messages** are matched to a contact by the id the comment came with, or by the
messaging id that Instagram returned when we private-replied. Then they go to
*the* waiting run for that contact. The partial unique index guarantees there
is at most one. If a newer conversation reaches a wait while an older one is
still waiting, the older one is cancelled as `superseded`: the person is
answering the question we asked most recently.

**Timers are never cancelled.** Each wait gets a random `token`, and the
timeout job carries it. When the timer fires it checks `status = 'waiting' and
wait.token = $token`, so a stale timer (reply already accepted, or a later wait
started) does nothing. This avoids a cancel-the-timer race altogether.

**Input parsing** extracts rather than validates the whole message. "sure,
it's Bob@Mail.com" yields `bob@mail.com`. Phone and custom-regex validators use
the same path.

## 4. Reliability and concurrency

**Webhook ingest.** The handler verifies `X-Hub-Signature-256` (HMAC-SHA256 over
the raw body with the app secret) and normalizes the payload. It then inserts
into `inbound_events` (`on conflict (dedupe_key) do nothing`) and enqueues
`route_event` in the same transaction, and returns 200. Duplicate deliveries
stop at the unique key. Echoes of our own DMs (`is_echo`) and our own comments
are dropped. Routing writes `inbound_events.outcome` in the same transaction as
its effects, so a retried route is a no-op and every event's fate can be looked
up (`no_match`, `started:<run>`, `reply_accepted:<run>`, `no_waiting_run`, …).

**One writer per run at a time.** Every run transition happens in a short
transaction holding `SELECT … FOR UPDATE` on the run row. That covers the
executor advancing it, an inbound reply, a timeout firing, and a re-prompt. Each
actor re-checks `status`, `step_index` and the wait token after taking the lock,
so whoever loses a race (reply vs timeout, or two duplicate advance jobs) sees
the new state and stops.

**No transaction is held across a network call.** For each side effect:

1. **tx1:** lock the run, render the text, resolve the DM recipient, and insert
   into `outbound_actions` under the deterministic key `<run>:<step>`.
2. **Send:** claim the action (`pending → sending`, stamped `sending_at`), call
   Instagram, then record `sent` and the external id.
3. **tx2:** lock the run, and advance `step_index` *only if it is still on that
   step*.

If a worker crashes after step 2, the replayed job finds the action `sent`
and only advances. If it crashes *during* the call, the action stays `sending`.
Other workers wait out a 90s lease, then retry the send.

**Delivery semantics: effectively once, at-least-once at the edges.**
Instagram's send APIs take no idempotency key. If the HTTP call times out we
cannot know whether it went through, so we retry, accepting a rare duplicate
"Sent you a DM!". The other choice is a silently missing DM, which is worse for
this product: the person asked for the link. Everything up to the API call is
exactly-once. If duplicates became a measurable problem, the next step would be
to reconcile before retrying (list the comment's replies and look for ours)
for the comment reply, which can be read back.

**Retries.** `PlatformError` carries a class. *retryable* (network, 5xx, Meta
throttling codes 4/17/32/613) is retried with exponential backoff and jitter,
honouring retry-after. *permanent* (the user blocked the account, the window
is closed, the comment was deleted) fails the run with the code as its outcome,
without wasting retries. *auth* (revoked token) fails the run as
`auth_error`; production would also flag the account for reconnection. Jobs have
a max attempt count. When an `advance_run` dies, the run is marked
`failed/retries_exhausted` so nothing hangs in `running` forever.

**Worker crashes.** A claimed job has a 60s lease (`locked_until`). Expired
leases are claimable again, so a dead worker's job is taken over. `complete` and
`fail` are guarded by `locked_by`, so a worker that lost its lease cannot
overwrite the new owner's outcome.

**Job dedupe without lost wake-ups.** `advance:<run>` is unique among *queued*
jobs only. Excluding *running* jobs matters: a reply can make a run ready while
the job that parked it is still finishing, and that wake-up must not be
dropped. The duplicate advance that can result is harmless because of the
run lock and step re-check above. A test runs two such jobs concurrently.

**The instant-reply race.** Between "DM delivered" and "run marked waiting"
there are a few milliseconds where a very fast reply finds no waiting run.
When a run enters a wait, it replays the latest unconsumed message from that
contact received since our last send, so the reply is not lost.

**Instagram rules, modelled explicitly.**
- *First DM = private reply*: the recipient is `{comment_id}`. It is allowed
  once per comment, within 7 days. The response returns the user's messaging
  id, which we store so that their DM replies route back to the contact.
- *24h messaging window*: later DMs go to the user id only within 24h of their
  last message (`contacts.last_inbound_message_at`). The default wait timeout is
  23h so that an `onTimeout: continue` message still fits. If the window is
  closed and the private reply has been used, the run fails as
  `messaging_window_closed` instead of hammering the API.
- *Save-time validation*: a definition with two DMs before any
  `wait_for_reply` is rejected, because Instagram could never deliver the
  second one.
- *Rate limits*: sends are paced per connected account (`OUTBOUND_PER_HOUR`,
  counted from the ledger). Over budget, the job is **deferred** without
  spending a retry, so a viral post queues up instead of getting the
  customer's account throttled.

**Viral posts / fairness.** A post with 20k "pricing" comments creates 20k runs
and jobs immediately. Ingest stays fast, and the per-account pacing drains them
at the platform's allowed rate. At scale I would add per-account concurrency
caps in `claim` (fair scheduling across tenants), so one viral customer does
not delay everyone else's automations.

**Lifecycle.** Pausing an automation stops new runs. In-flight conversations
finish, because a half-finished conversation is worse for the customer's
audience than letting it complete. Archiving could also cancel waiting runs.

## 5. What is in the repo, and what is out

Implemented and tested (30 tests, against real Postgres via PGlite):
webhook verify/normalize/dedupe, the router, the executor, the queue with leases
and backoff, timers, re-prompts, re-entry policies, supersession, rate-limit
deferral, crash recovery, a concurrency test (40 commenters × 4 workers → exactly
one reply + one DM each), an Instagram adapter, and an Instagram connect flow.

Out of scope, and what I would do next:
- workspace auth and RBAC on the API (one admin token here); token encryption at rest (KMS);
- numbered migrations; partitioning/TTL for `jobs`, `inbound_events` and `run_events`;
- metrics: queue lag, run outcomes per automation, send failures by Meta error code, with alerts on webhook signature failures and dead jobs;
- a builder UI, per-account fair scheduling, and reconciliation for ambiguous sends;
- a token-refresh job (long-lived IG tokens last 60 days).
