// Turns an inbound event into engine work, in one transaction per event:
//   comment -> start (at most) one automation run
//   message -> resume the run that is waiting on this contact, if any
// The event's `outcome` column is written in the same transaction, which makes
// routing idempotent: a re-delivered or retried event is a no-op.

import type { Queryable } from "../db/db.js";
import { parseDefinition, type Definition } from "../domain/definition.js";
import { commentMatches } from "../domain/matching.js";
import type { Ctx } from "./context.js";
import { enqueue } from "./queue.js";
import { deliverReply, logRunEvent, type RunContext, type RunRow } from "./runs.js";

export interface CommentPayload {
  commentId: string;
  mediaId: string;
  text: string;
  fromId: string;
  fromUsername?: string;
  parentId?: string;
}

export interface MessagePayload {
  mid: string;
  text: string;
  fromId: string;
}

interface InboundRow {
  id: string;
  kind: "comment" | "message";
  social_account_id: string;
  payload: CommentPayload | MessagePayload;
  occurred_at: string;
  outcome: string | null;
}

export async function routeEvent(ctx: Ctx, eventId: string): Promise<string> {
  return ctx.db.tx(async (q) => {
    const [ev] = await q.query<InboundRow>(`select * from inbound_events where id = $1 for update`, [eventId]);
    if (!ev) return "missing";
    if (ev.outcome) return ev.outcome;
    const outcome =
      ev.kind === "comment"
        ? await routeComment(q, ev, ev.payload as CommentPayload)
        : await routeMessage(q, ev, ev.payload as MessagePayload);
    await q.query(`update inbound_events set outcome = $2 where id = $1`, [ev.id, outcome]);
    return outcome;
  });
}

async function upsertContact(q: Queryable, accountId: string, externalUserId: string, username?: string): Promise<string> {
  const [row] = await q.query<{ id: string }>(
    `insert into contacts (social_account_id, external_user_id, username) values ($1, $2, $3)
     on conflict (social_account_id, external_user_id)
       do update set username = coalesce(excluded.username, contacts.username)
     returning id`,
    [accountId, externalUserId, username ?? null],
  );
  return row!.id;
}

interface Candidate {
  id: string;
  current_version: number;
  definition: unknown;
  created_at: string;
}

async function routeComment(q: Queryable, ev: InboundRow, c: CommentPayload): Promise<string> {
  const [account] = await q.query<{ external_account_id: string }>(
    `select external_account_id from social_accounts where id = $1`,
    [ev.social_account_id],
  );
  // Our own "Sent you a DM!" reply comes back as a comment webhook. Without
  // this check an "any comment" automation would answer itself forever.
  if (!account || c.fromId === account.external_account_id) return "ignored:own_comment";

  const rows = await q.query<Candidate>(
    `select a.id, a.current_version, v.definition, a.created_at
       from automations a
       join automation_versions v on v.automation_id = a.id and v.version = a.current_version
      where a.social_account_id = $1 and a.status = 'active'`,
    [ev.social_account_id],
  );
  // A comment starts at most one automation: Instagram allows a single private
  // reply per comment, so two automations would race for it and one would
  // always fail. Keyword automations beat catch-alls; then the oldest wins.
  const matches = rows
    .map((r) => ({ ...r, def: parseDefinition(r.definition) as Definition }))
    .filter((r) => commentMatches(r.def.trigger, { text: c.text, mediaId: c.mediaId }))
    .sort(
      (a, b) =>
        Number(a.def.trigger.match.mode === "any") - Number(b.def.trigger.match.mode === "any") ||
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
    );
  if (matches.length === 0) return "no_match";

  const contactId = await upsertContact(q, ev.social_account_id, c.fromId, c.fromUsername);
  const skipped: string[] = [];
  for (const m of matches) {
    if (m.def.reentry !== "always") {
      const statuses = m.def.reentry === "skip_if_active" ? ["running", "waiting"] : ["running", "waiting", "completed"];
      const [existing] = await q.query(
        `select 1 from automation_runs where automation_id = $1 and contact_id = $2 and status = any($3) limit 1`,
        [m.id, contactId, statuses],
      );
      if (existing) {
        skipped.push(m.id);
        continue;
      }
    }
    const context: RunContext = { trigger: { commentId: c.commentId, mediaId: c.mediaId, text: c.text }, vars: {} };
    const [run] = await q.query<Pick<RunRow, "id">>(
      `insert into automation_runs (automation_id, automation_version, social_account_id, contact_id, trigger_ref, status, context)
       values ($1, $2, $3, $4, $5, 'running', $6)
       on conflict (automation_id, trigger_ref) do nothing
       returning id`,
      [m.id, m.current_version, ev.social_account_id, contactId, c.commentId, JSON.stringify(context)],
    );
    if (!run) return "duplicate";
    await logRunEvent(q, run.id, "run_started", { inboundEventId: ev.id, commentId: c.commentId });
    await enqueue(q, "advance_run", { runId: run.id }, { dedupeKey: `advance:${run.id}` });
    return `started:${run.id}`;
  }
  return `skipped:reentry`;
}

async function routeMessage(q: Queryable, ev: InboundRow, m: MessagePayload): Promise<string> {
  // A DM sender is known either by the id their comment came with or by the
  // messaging id the platform returned when we private-replied to them.
  const [contact] = await q.query<{ id: string }>(
    `update contacts set last_inbound_message_at = greatest(last_inbound_message_at, $3::timestamptz)
      where social_account_id = $1 and (external_user_id = $2 or messaging_user_id = $2)
      returning id`,
    [ev.social_account_id, m.fromId, ev.occurred_at],
  );
  if (!contact) return "ignored:unknown_contact";

  const [run] = await q.query<RunRow>(
    `select * from automation_runs where social_account_id = $1 and contact_id = $2 and status = 'waiting' for update`,
    [ev.social_account_id, contact.id],
  );
  if (!run) return "no_waiting_run";
  const result = await deliverReply(q, run, { text: m.text, inboundEventId: ev.id });
  return `reply_${result}:${run.id}`;
}

// Used by the executor when a run starts waiting: a reply that arrived in the
// moment between our DM being delivered and the run being parked would
// otherwise be dropped as "no_waiting_run" (or "unknown_contact", if it beat
// us storing their messaging id from the private-reply response). Replays the latest such message
// received since our last send (with a few seconds of slack for clock skew
// between Meta's timestamps and ours).
export async function catchUpEarlyReply(q: Queryable, run: RunRow): Promise<void> {
  const [{ since }] = (await q.query<{ since: string }>(
    `select coalesce(max(sent_at), $2::timestamptz) - interval '5 seconds' as since
       from outbound_actions where run_id = $1 and status = 'sent'`,
    [run.id, run.updated_at],
  )) as [{ since: string }];
  const [early] = await q.query<{ id: string; payload: MessagePayload; occurred_at: string }>(
    `select e.id, e.payload, e.occurred_at from inbound_events e
       join contacts c on c.id = $2
      where e.social_account_id = $1 and e.kind = 'message' and e.outcome in ('no_waiting_run', 'ignored:unknown_contact')
        and e.payload->>'fromId' in (c.external_user_id, c.messaging_user_id)
        and e.occurred_at >= $3
      order by e.occurred_at desc limit 1`,
    [run.social_account_id, run.contact_id, since],
  );
  if (!early) return;
  // If it was routed as unknown_contact, it never opened the messaging window.
  await q.query(`update contacts set last_inbound_message_at = greatest(last_inbound_message_at, $2::timestamptz) where id = $1`, [
    run.contact_id,
    early.occurred_at,
  ]);
  const [fresh] = await q.query<RunRow>(`select * from automation_runs where id = $1`, [run.id]);
  const result = await deliverReply(q, fresh!, { text: early.payload.text, inboundEventId: early.id });
  await q.query(`update inbound_events set outcome = $2 where id = $1`, [early.id, `reply_${result}:${run.id}:late`]);
}
