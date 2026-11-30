# Comment-triggered automations

Blotato take-home. This is the backend for automations that start when someone
comments on a social post. The brief's example:

> When someone comments **"pricing"** on any Instagram post: reply "Sent you a DM!",
> DM them asking for their email, wait for the reply, and once an email arrives,
> DM them a link.

- **[docs/DESIGN.md](docs/DESIGN.md)**: architecture, data model, execution model, reliability and concurrency. Start here.
- **[docs/AI_USAGE.md](docs/AI_USAGE.md)**: which parts were written by hand and where AI was used.
- **[docs/LIVE_TEST.md](docs/LIVE_TEST.md)**: running it against a real Instagram account.

## In one paragraph

Instagram webhooks are verified and normalized, then written once each into a
Postgres inbox. In the same transaction a job is enqueued. Workers (any number,
`FOR UPDATE SKIP LOCKED`) route each event. A comment starts a run of the
matching automation. A DM resumes the run waiting on that person. A run is a
persistent state machine over a versioned definition: a trigger plus typed steps
(`reply_to_comment`, `send_dm`, `wait_for_reply` with validation, re-prompts and
a timeout). Every side effect is first written to an outbound ledger under a
deterministic idempotency key. Then it is sent, and only then does the run
advance. Crashes, duplicate webhooks, duplicate jobs, and replies racing
timeouts all resolve to one outcome. Instagram's rules (one private reply per
comment, the 24h messaging window, rate limits) are modelled explicitly.

## Run it

```bash
npm install
npm test                 # 30 tests on embedded Postgres (PGlite); no Docker needed
npm run typecheck

# Local demo with a fake platform that prints what it would send:
PLATFORM=fake ADMIN_TOKEN=dev INSTAGRAM_APP_SECRET=dev npm start
ADMIN_TOKEN=dev npm run seed                        # creates the "pricing" automation
INSTAGRAM_APP_SECRET=dev npm run simulate           # comment → bad reply → email, via signed webhooks
```

Set `DATABASE_URL` to use a real Postgres instead of PGlite.

## Layout

```
src/
  api/        webhook endpoint, management API, Instagram connect (OAuth)
  ingest/     signature check + Instagram payload normalization + inbox insert
  domain/     definition schema (zod), keyword matching, value extraction, templates
  engine/     queue, router (event → run), executor (steps, waits, timers), worker
  platform/   PlatformClient interface, Instagram adapter, fake
  db/         schema.sql, pg / PGlite adapters
test/         end-to-end flows through the webhook endpoint + unit tests
```

## API (bearer `ADMIN_TOKEN`)

| Method | Path | |
| --- | --- | --- |
| `POST` | `/api/accounts` | register a connected account (or use `/connect/instagram`) |
| `POST` | `/api/automations` | create (definition validated) |
| `PUT` | `/api/automations/:id/definition` | new version; running conversations keep theirs |
| `POST` | `/api/automations/:id/status` | `active` / `paused` / `archived` |
| `GET` | `/api/automations/:id/runs` | recent runs with captured vars |
| `GET` | `/api/runs/:id` | run, timeline, outbound ledger |
| `GET/POST` | `/webhooks/instagram` | Meta verification + events |
