// Postgres job queue. Enqueue happens inside the caller's transaction, so a
// state change and the job that continues it commit together (no "saved the
// run but lost the job" gap, and no outbox relay needed).

import { isUniqueViolation, type Db, type Queryable } from "../db/db.js";

export type JobKind = "route_event" | "advance_run" | "wait_timeout" | "send_reprompt";

export interface Job {
  id: string;
  kind: JobKind;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

export async function enqueue(
  q: Queryable,
  kind: JobKind,
  payload: Record<string, unknown>,
  opts: { runAt?: Date; dedupeKey?: string; maxAttempts?: number } = {},
): Promise<void> {
  await q.query(
    `insert into jobs (kind, payload, run_at, dedupe_key, max_attempts)
     values ($1, $2, coalesce($3, now()), $4, $5)
     on conflict (dedupe_key) where status = 'queued' do nothing`,
    [kind, JSON.stringify(payload), opts.runAt ?? null, opts.dedupeKey ?? null, opts.maxAttempts ?? 8],
  );
}

const LEASE_SECONDS = 60;

// Claims ready jobs, plus any whose lease ran out (the worker died mid-job).
export async function claim(db: Db, workerId: string, limit: number): Promise<Job[]> {
  return db.query<Job>(
    `update jobs set status = 'running', attempts = attempts + 1, locked_by = $1,
            locked_until = now() + make_interval(secs => $3)
      where id in (
        select id from jobs
         where (status = 'queued' and run_at <= now())
            or (status = 'running' and locked_until < now())
         order by run_at
         limit $2
         for update skip locked)
      returning id::text, kind, payload, attempts, max_attempts`,
    [workerId, limit, LEASE_SECONDS],
  );
}

export async function complete(db: Db, job: Job, workerId: string): Promise<void> {
  // Guarded by locked_by: if our lease expired and someone else took the job,
  // we must not mark their attempt done.
  await db.query(`update jobs set status = 'done', finished_at = now(), locked_until = null where id = $1 and locked_by = $2`, [
    job.id,
    workerId,
  ]);
}

export function backoffMs(attempt: number): number {
  const base = Math.min(2 ** attempt * 1000, 10 * 60_000);
  return base / 2 + Math.random() * (base / 2); // jitter
}

// Returns true if the job is now dead (no attempts left).
export async function fail(db: Db, job: Job, workerId: string, err: unknown, retryAfterMs?: number): Promise<boolean> {
  const dead = job.attempts >= job.max_attempts;
  const delay = retryAfterMs ?? backoffMs(job.attempts);
  await requeueOrDrop(db, job, workerId, () => db.query(
    `update jobs set status = $3, last_error = $4, locked_until = null,
            run_at = now() + make_interval(secs => $5),
            finished_at = case when $3 = 'dead' then now() end
      where id = $1 and locked_by = $2`,
    [job.id, workerId, dead ? "dead" : "queued", String((err as Error)?.message ?? err).slice(0, 500), delay / 1000],
  ));
  return dead;
}

// Re-schedule without spending an attempt (rate limited, not failed).
export async function defer(db: Db, job: Job, workerId: string, delayMs: number): Promise<void> {
  await requeueOrDrop(db, job, workerId, () =>
    db.query(
      `update jobs set status = 'queued', attempts = attempts - 1, locked_until = null,
              run_at = now() + make_interval(secs => $3)
        where id = $1 and locked_by = $2`,
      [job.id, workerId, delayMs / 1000],
    ),
  );
}

// Putting a job back in the queue can collide with an identical job queued
// meanwhile (same dedupe key). That one will do the work, so this one retires.
async function requeueOrDrop(db: Db, job: Job, workerId: string, requeue: () => Promise<unknown>) {
  try {
    await requeue();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    await db.query(
      `update jobs set status = 'done', finished_at = now(), locked_until = null, last_error = 'superseded by queued duplicate'
        where id = $1 and locked_by = $2`,
      [job.id, workerId],
    );
  }
}
