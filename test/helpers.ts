import { createHmac } from "node:crypto";
import { createApp } from "../src/api/app.js";
import { pgliteDb, type Db } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import { pricingExample, type Definition } from "../src/domain/definition.js";
import type { Ctx } from "../src/engine/context.js";
import { drain } from "../src/engine/worker.js";
import { FakePlatform } from "../src/platform/fake.js";

export const SECRET = "test-app-secret";
export const ADMIN = "admin-token";
export const IG_ACCOUNT = "17841400000000001";

export async function setup(definition: Definition = pricingExample()) {
  const db: Db = await pgliteDb();
  await migrate(db);
  const platform = new FakePlatform();
  const ctx: Ctx = { db, platform, outboundPerHour: 1000 };
  const app = createApp(db, { instagramAppSecret: SECRET, adminToken: ADMIN, webhookVerifyToken: "verify" });

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const account = (await api("POST", "/accounts", { externalAccountId: IG_ACCOUNT, username: "council", accessToken: "tok" })).body;
  const automation = (await api("POST", "/automations", { accountId: account.id, name: "Pricing", definition })).body;

  const webhook = async (payload: unknown) => {
    const raw = JSON.stringify(payload);
    const sig = "sha256=" + createHmac("sha256", SECRET).update(raw).digest("hex");
    const res = await app.request("/webhooks/instagram", { method: "POST", body: raw, headers: { "x-hub-signature-256": sig } });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  let seq = 0;
  const comment = (fromId: string, text: string, opts: { commentId?: string; username?: string; mediaId?: string } = {}) => {
    const commentId = opts.commentId ?? `c_${++seq}`;
    platform.commenterOf.set(commentId, `igsid_${fromId}`);
    return webhook({
      object: "instagram",
      entry: [
        {
          id: IG_ACCOUNT,
          time: Math.floor(Date.now() / 1000),
          changes: [
            {
              field: "comments",
              value: { id: commentId, text, from: { id: fromId, username: opts.username ?? `user_${fromId}` }, media: { id: opts.mediaId ?? "media_1" } },
            },
          ],
        },
      ],
    });
  };

  // DMs come from the messaging id (igsid_<fromId>), which the fake platform
  // reports back on the private reply, as Instagram does.
  const message = (fromId: string, text: string, mid = `m_${++seq}`) =>
    webhook({
      object: "instagram",
      entry: [
        {
          id: IG_ACCOUNT,
          time: Date.now(),
          messaging: [{ sender: { id: `igsid_${fromId}` }, recipient: { id: IG_ACCOUNT }, timestamp: Date.now(), message: { mid, text } }],
        },
      ],
    });

  const runs = () =>
    db.query<{ id: string; status: string; outcome: string | null; context: any; contact_id: string }>(
      `select id, status, outcome, context, contact_id from automation_runs order by created_at`,
    );

  return { db, platform, ctx, app, api, account, automation, webhook, comment, message, runs, drain: (o?: Parameters<typeof drain>[1]) => drain(ctx, o) };
}

// Makes every scheduled job due now (fast-forwards timers and backoffs).
export async function fastForward(db: Db) {
  await db.query(`update jobs set run_at = now() - interval '1 second' where status = 'queued'`);
}
