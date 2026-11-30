// Job handlers that move runs forward.
//
// The pattern for every side effect (reply, DM):
//   tx1  lock run, decide the action, write it to outbound_actions with a
//        deterministic idempotency key (and resolve the DM recipient).  commit
//        -- no transaction is held across the network call --
//   send claim the action (pending -> sending), call the platform, record
//        sent + external id
//   tx2  lock run, move step_index forward only if it is still on that step
// A crash anywhere replays from the ledger: an action already `sent` is never
// sent again; one stuck in `sending` past its lease is retried (at-least-once,
// the only option the platform allows; see docs/DESIGN.md).

import type { Queryable } from "../db/db.js";
import { renderTemplate } from "../domain/matching.js";
import type { Step } from "../domain/definition.js";
import { PlatformError, type DmRecipient } from "../platform/types.js";
import type { Ctx } from "./context.js";
import { catchUpEarlyReply } from "./router.js";
import { enqueue } from "./queue.js";
import { enterWait, finishRun, loadDefinition, lockRun, logRunEvent, type RunRow } from "./runs.js";

// Thrown to put a job back without spending a retry (rate limit, busy).
export class Defer extends Error {
  constructor(readonly delayMs: number, reason: string) {
    super(reason);
    this.name = "Defer";
  }
}

const MAX_STEPS_PER_JOB = 10;
const SENDING_LEASE_SECONDS = 90;
const MESSAGING_WINDOW_MS = 24 * 3600 * 1000;

type ActionStep = Extract<Step, { type: "reply_to_comment" | "send_dm" }>;

interface ContactRow {
  id: string;
  external_user_id: string;
  messaging_user_id: string | null;
  username: string | null;
  attributes: Record<string, unknown>;
  last_inbound_message_at: string | null;
}

interface OutboundRow {
  id: string;
  idempotency_key: string;
  run_id: string;
  social_account_id: string;
  kind: "reply_to_comment" | "send_dm";
  request: { text: string; commentId?: string; to?: DmRecipient };
  status: "pending" | "sending" | "sent" | "failed";
  external_id: string | null;
  last_error: string | null;
}

async function loadContact(q: Queryable, id: string): Promise<ContactRow> {
  const [c] = await q.query<ContactRow>(`select * from contacts where id = $1`, [id]);
  return c!;
}

function scope(run: RunRow, contact: ContactRow) {
  return {
    contact: { username: contact.username ?? "", ...contact.attributes },
    vars: run.context.vars,
    trigger: run.context.trigger,
  };
}

// Instagram: the first DM to a commenter must be a private reply to their
// comment (one per comment, within 7 days). After they write to us, normal
// DMs are allowed for 24 hours from their last message.
function resolveRecipient(run: RunRow, contact: ContactRow): { to: DmRecipient; usesPrivateReply: boolean } | null {
  const last = contact.last_inbound_message_at ? new Date(contact.last_inbound_message_at).getTime() : 0;
  if (Date.now() - last < MESSAGING_WINDOW_MS) {
    return { to: { kind: "user", userId: contact.messaging_user_id ?? contact.external_user_id }, usesPrivateReply: false };
  }
  if (!run.context.privateReplyUsed) return { to: { kind: "comment", commentId: run.context.trigger.commentId }, usesPrivateReply: true };
  return null;
}

// Writes the action for `step` to the ledger (idempotently) and returns its key,
// or null if the run had to be failed instead.
async function planAction(q: Queryable, run: RunRow, step: ActionStep, key: string): Promise<string | null> {
  const contact = await loadContact(q, run.contact_id);
  const text = renderTemplate(step.text, scope(run, contact));
  let request: OutboundRow["request"];
  if (step.type === "reply_to_comment") {
    request = { text, commentId: run.context.trigger.commentId };
  } else {
    const [existing] = await q.query<OutboundRow>(`select * from outbound_actions where idempotency_key = $1`, [key]);
    if (existing) return key; // recipient already resolved on an earlier attempt
    const r = resolveRecipient(run, contact);
    if (!r) {
      await finishRun(q, run, "failed", "messaging_window_closed", { stepId: step.id });
      return null;
    }
    if (r.usesPrivateReply) {
      await q.query(`update automation_runs set context = jsonb_set(context, '{privateReplyUsed}', 'true') where id = $1`, [run.id]);
    }
    request = { text, to: r.to };
  }
  await q.query(
    `insert into outbound_actions (idempotency_key, run_id, social_account_id, kind, request)
     values ($1, $2, $3, $4, $5) on conflict (idempotency_key) do nothing`,
    [key, run.id, run.social_account_id, step.type, JSON.stringify(request)],
  );
  return key;
}

type SendResult = { ok: true; externalId: string } | { ok: false; error: PlatformError };

// Performs one ledger entry. Throws PlatformError(retryable) or Defer for the
// worker to reschedule; returns ok:false for errors that will never succeed.
export async function performOutbound(ctx: Ctx, key: string): Promise<SendResult> {
  const [current] = await ctx.db.query<OutboundRow>(`select * from outbound_actions where idempotency_key = $1`, [key]);
  if (!current) throw new Error(`outbound ${key} missing`);
  if (current.status === "sent") return { ok: true, externalId: current.external_id ?? "" };
  if (current.status === "failed") return { ok: false, error: new PlatformError(current.last_error ?? "failed", "permanent") };

  const [{ sent }] = (await ctx.db.query<{ sent: number }>(
    `select count(*)::int as sent from outbound_actions
      where social_account_id = $1 and status = 'sent' and sent_at > now() - interval '1 hour'`,
    [current.social_account_id],
  )) as [{ sent: number }];
  if (sent >= ctx.outboundPerHour) throw new Defer(5 * 60_000, "account outbound rate limit");

  const [action] = await ctx.db.query<OutboundRow>(
    `update outbound_actions set status = 'sending', attempts = attempts + 1, sending_at = now()
      where idempotency_key = $1
        and (status = 'pending' or (status = 'sending' and sending_at < now() - make_interval(secs => $2)))
      returning *`,
    [key, SENDING_LEASE_SECONDS],
  );
  // Someone else is sending it right now; look again shortly.
  if (!action) throw new Defer(5_000, "outbound in flight elsewhere");

  const [account] = await ctx.db.query<{ external_account_id: string; access_token: string | null }>(
    `select external_account_id, access_token from social_accounts where id = $1`,
    [action.social_account_id],
  );
  const acct = { externalAccountId: account!.external_account_id, accessToken: account!.access_token };
  try {
    let externalId: string;
    if (action.kind === "reply_to_comment") {
      externalId = (await ctx.platform.replyToComment(acct, action.request.commentId!, action.request.text)).externalId;
    } else {
      const res = await ctx.platform.sendDm(acct, action.request.to!, action.request.text);
      externalId = res.externalId;
      if (res.recipientId && action.request.to!.kind === "comment") {
        // Learn the commenter's messaging id so their DM replies find them.
        await ctx.db.query(
          `update contacts set messaging_user_id = $2
            where id = (select contact_id from automation_runs where id = $1) and messaging_user_id is null`,
          [action.run_id, res.recipientId],
        );
      }
    }
    await ctx.db.query(`update outbound_actions set status = 'sent', external_id = $2, sent_at = now(), last_error = null where id = $1`, [
      action.id,
      externalId,
    ]);
    return { ok: true, externalId };
  } catch (err) {
    const pe = err instanceof PlatformError ? err : new PlatformError(String((err as Error)?.message ?? err), "retryable");
    const final = pe.kind !== "retryable";
    await ctx.db.query(`update outbound_actions set status = $2, last_error = $3 where id = $1`, [
      action.id,
      final ? "failed" : "pending",
      `${pe.code ?? pe.kind}: ${pe.message}`.slice(0, 500),
    ]);
    if (final) return { ok: false, error: pe };
    throw pe;
  }
}

export async function advanceRun(ctx: Ctx, runId: string): Promise<void> {
  for (let i = 0; i < MAX_STEPS_PER_JOB; i++) {
    const planned = await ctx.db.tx(async (q) => {
      const run = await lockRun(q, runId);
      if (!run || run.status !== "running") return null;
      const def = await loadDefinition(q, run.automation_id, run.automation_version);
      const step = def.steps[run.step_index];
      if (!step) {
        await finishRun(q, run, "completed", "completed");
        return null;
      }
      if (step.type === "wait_for_reply") {
        await enterWait(q, run, step);
        await catchUpEarlyReply(q, run);
        return null;
      }
      const key = await planAction(q, run, step, `${run.id}:${step.id}`);
      return key ? { key, stepIndex: run.step_index, stepId: step.id, kind: step.type } : null;
    });
    if (!planned) return;

    const result = await performOutbound(ctx, planned.key);

    const keepGoing = await ctx.db.tx(async (q) => {
      const run = await lockRun(q, runId);
      // Only the actor that still sees the run on this step moves it on; a
      // concurrent duplicate of this job finds it already moved and stops.
      if (!run || run.status !== "running" || run.step_index !== planned.stepIndex) return false;
      if (!result.ok) {
        const outcome = result.error.kind === "auth" ? "auth_error" : `platform_error:${result.error.code ?? "unknown"}`;
        await finishRun(q, run, "failed", outcome, { stepId: planned.stepId, error: result.error.message });
        return false;
      }
      await logRunEvent(q, run.id, "step_done", { stepId: planned.stepId, kind: planned.kind, externalId: result.externalId });
      await q.query(`update automation_runs set step_index = step_index + 1, updated_at = now() where id = $1`, [run.id]);
      return true;
    });
    if (!keepGoing) return;
  }
  // Long definitions continue in a fresh job so one job never runs forever.
  await enqueue(ctx.db, "advance_run", { runId }, { dedupeKey: `advance:${runId}` });
}

export async function waitTimeout(ctx: Ctx, runId: string, token: string): Promise<void> {
  await ctx.db.tx(async (q) => {
    const run = await lockRun(q, runId);
    // A stale timer (the run already got its reply, or re-entered a later
    // wait with a new token) is a no-op. Timers are never cancelled; they
    // just check their token when they fire.
    if (!run || run.status !== "waiting" || run.wait?.token !== token) return;
    const def = await loadDefinition(q, run.automation_id, run.automation_version);
    const step = def.steps[run.step_index];
    if (step?.type === "wait_for_reply" && step.onTimeout === "continue") {
      await logRunEvent(q, run.id, "wait_timed_out", { stepId: step.id, then: "continue" });
      await q.query(`update automation_runs set status = 'running', wait = null, step_index = step_index + 1, updated_at = now() where id = $1`, [
        run.id,
      ]);
      await enqueue(q, "advance_run", { runId: run.id }, { dedupeKey: `advance:${run.id}` });
      return;
    }
    await finishRun(q, run, "completed", "timed_out");
  });
}

export async function sendReprompt(ctx: Ctx, runId: string, token: string, attempt: number): Promise<void> {
  const key = await ctx.db.tx(async (q) => {
    const run = await lockRun(q, runId);
    if (!run || run.status !== "waiting" || run.wait?.token !== token) return null; // reply already accepted
    const def = await loadDefinition(q, run.automation_id, run.automation_version);
    const step = def.steps[run.step_index];
    if (step?.type !== "wait_for_reply" || !step.invalidReplyText) return null;
    const contact = await loadContact(q, run.contact_id);
    const k = `${run.id}:${step.id}:reprompt:${attempt}`;
    await q.query(
      `insert into outbound_actions (idempotency_key, run_id, social_account_id, kind, request)
       values ($1, $2, $3, 'send_dm', $4) on conflict (idempotency_key) do nothing`,
      [
        k,
        run.id,
        run.social_account_id,
        JSON.stringify({
          text: renderTemplate(step.invalidReplyText, scope(run, contact)),
          // They just wrote to us, so the messaging window is open.
          to: { kind: "user", userId: contact.messaging_user_id ?? contact.external_user_id },
        }),
      ],
    );
    return k;
  });
  if (!key) return;
  const result = await performOutbound(ctx, key);
  await ctx.db.tx(async (q) => {
    await logRunEvent(q, runId, result.ok ? "reprompt_sent" : "reprompt_failed", {
      attempt,
      ...(result.ok ? {} : { error: result.error.message }),
    });
  });
}
