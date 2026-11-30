// Polls the job queue and dispatches. Any number of worker processes can run
// against the same database; SKIP LOCKED hands each job to exactly one of them
// and an expired lease hands a dead worker's job to another.

import { randomUUID } from "node:crypto";
import { PlatformError } from "../platform/types.js";
import type { Ctx } from "./context.js";
import { Defer, advanceRun, sendReprompt, waitTimeout } from "./executor.js";
import { claim, complete, defer, fail, type Job } from "./queue.js";
import { routeEvent } from "./router.js";
import { finishRun, lockRun } from "./runs.js";

async function dispatch(ctx: Ctx, job: Job): Promise<void> {
  const p = job.payload as { eventId: string; runId: string; token: string; attempt: number };
  switch (job.kind) {
    case "route_event":
      await routeEvent(ctx, p.eventId);
      return;
    case "advance_run":
      return advanceRun(ctx, p.runId);
    case "wait_timeout":
      return waitTimeout(ctx, p.runId, p.token);
    case "send_reprompt":
      return sendReprompt(ctx, p.runId, p.token, Number(p.attempt));
  }
}

// When an advance job runs out of retries the run must not hang in
// "running" forever: fail it visibly.
async function onDead(ctx: Ctx, job: Job, err: unknown) {
  if (job.kind !== "advance_run") return;
  const runId = (job.payload as { runId: string }).runId;
  await ctx.db.tx(async (q) => {
    const run = await lockRun(q, runId);
    if (run && run.status === "running") await finishRun(q, run, "failed", "retries_exhausted", { error: String((err as Error)?.message ?? err) });
  });
}

export async function runJob(ctx: Ctx, job: Job, workerId: string): Promise<void> {
  try {
    await dispatch(ctx, job);
    await complete(ctx.db, job, workerId);
  } catch (err) {
    if (err instanceof Defer) return defer(ctx.db, job, workerId, err.delayMs);
    const retryAfter = err instanceof PlatformError ? err.retryAfterMs : undefined;
    const dead = await fail(ctx.db, job, workerId, err, retryAfter);
    if (dead) await onDead(ctx, job, err);
    else if (!(err instanceof PlatformError)) console.warn(`[worker] ${job.kind} #${job.id} attempt ${job.attempts} failed:`, (err as Error).message);
  }
}

// Drains everything that is ready right now (used by tests and the demo).
export async function drain(ctx: Ctx, opts: { workerId?: string; batch?: number; maxRounds?: number } = {}): Promise<number> {
  const workerId = opts.workerId ?? `drain-${randomUUID().slice(0, 8)}`;
  let total = 0;
  for (let round = 0; round < (opts.maxRounds ?? 100); round++) {
    const jobs = await claim(ctx.db, workerId, opts.batch ?? 10);
    if (jobs.length === 0) break;
    await Promise.all(jobs.map((j) => runJob(ctx, j, workerId)));
    total += jobs.length;
  }
  return total;
}

export function startWorker(ctx: Ctx, opts: { concurrency?: number; pollMs?: number } = {}): () => Promise<void> {
  const workerId = `worker-${randomUUID().slice(0, 8)}`;
  const concurrency = opts.concurrency ?? 8;
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        const jobs = await claim(ctx.db, workerId, concurrency);
        await Promise.all(jobs.map((j) => runJob(ctx, j, workerId)));
        if (jobs.length === 0) await new Promise((r) => setTimeout(r, opts.pollMs ?? 250));
      } catch (err) {
        console.error("[worker] poll failed", err);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();
  return async () => {
    stopped = true;
    await loop;
  };
}
