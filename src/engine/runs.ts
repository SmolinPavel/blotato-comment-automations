// Run state transitions. Every function here takes a Queryable that is inside
// a transaction holding the run's row lock (SELECT ... FOR UPDATE), so a run
// is only ever mutated by one actor at a time: the executor advancing it, an
// inbound reply, or a timeout. Losers of that race see the new state and
// back off (each handler re-checks status and wait token before acting).

import { randomUUID } from "node:crypto";
import type { Queryable } from "../db/db.js";
import { parseDefinition, type Definition, type WaitStep } from "../domain/definition.js";
import { extractValue } from "../domain/matching.js";
import { enqueue } from "./queue.js";

export type RunStatus = "running" | "waiting" | "completed" | "failed" | "cancelled";

export interface WaitState {
  stepId: string;
  token: string;
  attempts: number;
  expiresAt: string;
}

export interface RunRow {
  id: string;
  automation_id: string;
  automation_version: number;
  social_account_id: string;
  contact_id: string;
  trigger_ref: string;
  status: RunStatus;
  step_index: number;
  context: RunContext;
  wait: WaitState | null;
  updated_at: string;
}

export interface RunContext {
  trigger: { commentId: string; mediaId: string; text: string };
  vars: Record<string, string>;
  privateReplyUsed?: boolean;
}

export async function lockRun(q: Queryable, runId: string): Promise<RunRow | null> {
  const [run] = await q.query<RunRow>(`select * from automation_runs where id = $1 for update`, [runId]);
  return run ?? null;
}

// Definitions are immutable per version, so this is a pure cache.
const definitionCache = new Map<string, Definition>();
export async function loadDefinition(q: Queryable, automationId: string, version: number): Promise<Definition> {
  const key = `${automationId}@${version}`;
  const hit = definitionCache.get(key);
  if (hit) return hit;
  const [row] = await q.query<{ definition: unknown }>(
    `select definition from automation_versions where automation_id = $1 and version = $2`,
    [automationId, version],
  );
  if (!row) throw new Error(`definition ${key} not found`);
  const def = parseDefinition(row.definition);
  definitionCache.set(key, def);
  return def;
}

export async function logRunEvent(q: Queryable, runId: string, type: string, data: Record<string, unknown> = {}) {
  await q.query(`insert into run_events (run_id, type, data) values ($1, $2, $3)`, [runId, type, JSON.stringify(data)]);
}

export async function finishRun(
  q: Queryable,
  run: RunRow,
  status: "completed" | "failed" | "cancelled",
  outcome: string,
  data: Record<string, unknown> = {},
) {
  await q.query(
    `update automation_runs set status = $2, outcome = $3, wait = null, finished_at = now(), updated_at = now() where id = $1`,
    [run.id, status, outcome],
  );
  await logRunEvent(q, run.id, `run_${status}`, { outcome, ...data });
}

export async function advanceTo(q: Queryable, run: RunRow, stepIndex: number, context: RunContext) {
  await q.query(
    `update automation_runs set status = 'running', step_index = $2, context = $3, wait = null, updated_at = now() where id = $1`,
    [run.id, stepIndex, JSON.stringify(context)],
  );
  await enqueue(q, "advance_run", { runId: run.id }, { dedupeKey: `advance:${run.id}` });
}

// Park the run until the contact replies or the timeout fires. If another run
// is already waiting on this contact, it is superseded: the newest
// conversation is the one the person is answering.
export async function enterWait(q: Queryable, run: RunRow, step: WaitStep): Promise<WaitState> {
  const others = await q.query<RunRow>(
    `select * from automation_runs
      where social_account_id = $1 and contact_id = $2 and status = 'waiting' and id <> $3
      for update`,
    [run.social_account_id, run.contact_id, run.id],
  );
  for (const other of others) await finishRun(q, other, "cancelled", "superseded", { by: run.id });

  const wait: WaitState = {
    stepId: step.id,
    token: randomUUID(),
    attempts: 0,
    expiresAt: new Date(Date.now() + step.timeoutSeconds * 1000).toISOString(),
  };
  await q.query(`update automation_runs set status = 'waiting', wait = $2, updated_at = now() where id = $1`, [
    run.id,
    JSON.stringify(wait),
  ]);
  await logRunEvent(q, run.id, "waiting_for_reply", { stepId: step.id, expiresAt: wait.expiresAt });
  await enqueue(q, "wait_timeout", { runId: run.id, token: wait.token }, { runAt: new Date(wait.expiresAt) });
  return wait;
}

// Apply an inbound reply to a waiting run (caller holds the lock and has
// checked status = 'waiting').
export async function deliverReply(
  q: Queryable,
  run: RunRow,
  reply: { text: string; inboundEventId: string },
): Promise<"accepted" | "rejected" | "gave_up"> {
  const def = await loadDefinition(q, run.automation_id, run.automation_version);
  const step = def.steps[run.step_index];
  if (!step || step.type !== "wait_for_reply" || !run.wait || run.wait.stepId !== step.id) {
    throw new Error(`run ${run.id} is waiting but not on a wait step`);
  }
  const value = extractValue(step.capture.validate, reply.text);
  if (value !== null) {
    const context: RunContext = { ...run.context, vars: { ...run.context.vars, [step.capture.var]: value } };
    if (step.capture.saveToContact) {
      await q.query(`update contacts set attributes = attributes || $2 where id = $1`, [
        run.contact_id,
        JSON.stringify({ [step.capture.var]: value }),
      ]);
    }
    await logRunEvent(q, run.id, "reply_accepted", { stepId: step.id, inboundEventId: reply.inboundEventId });
    await advanceTo(q, run, run.step_index + 1, context);
    return "accepted";
  }

  const attempts = run.wait.attempts + 1;
  await logRunEvent(q, run.id, "reply_rejected", { stepId: step.id, attempt: attempts, inboundEventId: reply.inboundEventId });
  if (attempts >= step.maxAttempts) {
    await finishRun(q, run, "completed", "no_valid_reply");
    return "gave_up";
  }
  await q.query(`update automation_runs set wait = $2, updated_at = now() where id = $1`, [
    run.id,
    JSON.stringify({ ...run.wait, attempts }),
  ]);
  if (step.invalidReplyText) {
    await enqueue(q, "send_reprompt", { runId: run.id, token: run.wait.token, attempt: attempts });
  }
  return "rejected";
}
