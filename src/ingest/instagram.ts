// Instagram webhook -> inbound_events. The HTTP handler does the minimum
// synchronously (verify signature, normalize, insert, enqueue) and returns
// 200 fast; Meta retries slow or failed deliveries and eventually disables
// the subscription, so all real work happens in the worker.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/db.js";
import { enqueue } from "../engine/queue.js";
import type { CommentPayload, MessagePayload } from "../engine/router.js";

export function verifySignature(appSecret: string, rawBody: string, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex"));
  const got = Buffer.from(header.slice("sha256=".length));
  return expected.length === got.length && timingSafeEqual(expected, got);
}

export type NormalizedEvent =
  | { kind: "comment"; dedupeKey: string; accountExternalId: string; occurredAt: Date; payload: CommentPayload }
  | { kind: "message"; dedupeKey: string; accountExternalId: string; occurredAt: Date; payload: MessagePayload };

type Entry = {
  id?: string;
  time?: number;
  changes?: { field?: string; value?: Record<string, any> }[];
  messaging?: { sender?: { id?: string }; recipient?: { id?: string }; timestamp?: number; message?: Record<string, any> }[];
};

export function normalizeInstagram(body: unknown): NormalizedEvent[] {
  const out: NormalizedEvent[] = [];
  const b = body as { object?: string; entry?: Entry[] };
  if (b?.object !== "instagram" || !Array.isArray(b.entry)) return out;
  for (const entry of b.entry) {
    const account = String(entry.id ?? "");
    if (!account) continue;
    const entryTime = entry.time ? new Date(entry.time > 1e12 ? entry.time : entry.time * 1000) : new Date();
    for (const change of entry.changes ?? []) {
      const v = change.value;
      if (change.field !== "comments" || !v?.id || !v.from?.id) continue;
      out.push({
        kind: "comment",
        dedupeKey: `ig:comment:${v.id}`,
        accountExternalId: account,
        occurredAt: entryTime,
        payload: {
          commentId: String(v.id),
          mediaId: String(v.media?.id ?? ""),
          text: String(v.text ?? ""),
          fromId: String(v.from.id),
          fromUsername: v.from.username ? String(v.from.username) : undefined,
          parentId: v.parent_id ? String(v.parent_id) : undefined,
        },
      });
    }
    for (const m of entry.messaging ?? []) {
      const msg = m.message;
      // Echoes are our own outgoing messages; deleted/unsupported have no text.
      if (!msg?.mid || msg.is_echo || msg.is_deleted || !m.sender?.id) continue;
      if (m.sender.id === account) continue;
      out.push({
        kind: "message",
        dedupeKey: `ig:message:${msg.mid}`,
        accountExternalId: account,
        occurredAt: m.timestamp ? new Date(m.timestamp) : entryTime,
        payload: { mid: String(msg.mid), text: String(msg.text ?? ""), fromId: String(m.sender.id) },
      });
    }
  }
  return out;
}

export async function ingest(db: Db, events: NormalizedEvent[]): Promise<{ accepted: number; duplicate: number; unknownAccount: number }> {
  const stats = { accepted: 0, duplicate: 0, unknownAccount: 0 };
  for (const ev of events) {
    await db.tx(async (q) => {
      const [account] = await q.query<{ id: string }>(
        `select id from social_accounts where platform = 'instagram' and external_account_id = $1`,
        [ev.accountExternalId],
      );
      if (!account) {
        stats.unknownAccount++;
        return;
      }
      const [row] = await q.query<{ id: string }>(
        `insert into inbound_events (dedupe_key, social_account_id, kind, payload, occurred_at)
         values ($1, $2, $3, $4, $5) on conflict (dedupe_key) do nothing returning id::text`,
        [ev.dedupeKey, account.id, ev.kind, JSON.stringify(ev.payload), ev.occurredAt.toISOString()],
      );
      if (!row) {
        stats.duplicate++; // Meta delivers at-least-once
        return;
      }
      await enqueue(q, "route_event", { eventId: row.id });
      stats.accepted++;
    });
  }
  return stats;
}
