import { Hono } from "hono";
import { ZodError } from "zod";
import type { Db } from "../db/db.js";
import { parseDefinition } from "../domain/definition.js";
import { ingest, normalizeInstagram, verifySignature } from "../ingest/instagram.js";
import { connectRoutes } from "./connect.js";

export interface AppConfig {
  instagramAppSecret?: string;
  webhookVerifyToken?: string;
  adminToken?: string;
  instagramAppId?: string;
  publicUrl?: string;
}

// Workspace auth is out of scope for the take-home: the management API sits
// behind one admin bearer token. Every query is already keyed by account /
// automation, so adding per-workspace authorization is a filter, not a redesign.
export function createApp(db: Db, cfg: AppConfig) {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof ZodError) return c.json({ error: "invalid_definition", issues: err.issues }, 400);
    console.error("[api]", err);
    return c.json({ error: "internal" }, 500);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  // --- Webhooks -----------------------------------------------------------
  app.get("/webhooks/instagram", (c) => {
    const mode = c.req.query("hub.mode");
    const token = c.req.query("hub.verify_token");
    if (mode === "subscribe" && cfg.webhookVerifyToken && token === cfg.webhookVerifyToken) {
      return c.text(c.req.query("hub.challenge") ?? "");
    }
    return c.text("forbidden", 403);
  });

  app.post("/webhooks/instagram", async (c) => {
    const raw = await c.req.text();
    if (!cfg.instagramAppSecret || !verifySignature(cfg.instagramAppSecret, raw, c.req.header("x-hub-signature-256"))) {
      return c.text("bad signature", 401);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.text("bad json", 400);
    }
    const stats = await ingest(db, normalizeInstagram(body));
    if (process.env.LOG_WEBHOOKS) console.log("[webhook]", JSON.stringify(body), stats);
    return c.json(stats);
  });

  // --- Management API -----------------------------------------------------
  const api = new Hono();
  api.use("*", async (c, next) => {
    if (!cfg.adminToken || c.req.header("authorization") !== `Bearer ${cfg.adminToken}`) return c.json({ error: "unauthorized" }, 401);
    await next();
  });

  api.post("/accounts", async (c) => {
    const b = await c.req.json<{ workspaceId?: string; externalAccountId: string; username?: string; accessToken?: string }>();
    const [row] = await db.query(
      `insert into social_accounts (workspace_id, platform, external_account_id, username, access_token)
       values (coalesce($1::uuid, gen_random_uuid()), 'instagram', $2, $3, $4)
       on conflict (platform, external_account_id) do update
         set username = coalesce(excluded.username, social_accounts.username),
             access_token = coalesce(excluded.access_token, social_accounts.access_token)
       returning id, workspace_id, external_account_id, username`,
      [b.workspaceId ?? null, b.externalAccountId, b.username ?? null, b.accessToken ?? null],
    );
    return c.json(row, 201);
  });

  api.post("/automations", async (c) => {
    const b = await c.req.json<{ accountId: string; name: string; definition: unknown }>();
    const definition = parseDefinition(b.definition);
    const row = await db.tx(async (q) => {
      const [a] = await q.query<{ id: string }>(
        `insert into automations (workspace_id, social_account_id, name, current_version)
         select workspace_id, id, $2, 1 from social_accounts where id = $1 returning id`,
        [b.accountId, b.name],
      );
      if (!a) return null;
      await q.query(`insert into automation_versions (automation_id, version, definition) values ($1, 1, $2)`, [a.id, JSON.stringify(definition)]);
      return { id: a.id, version: 1, definition };
    });
    return row ? c.json(row, 201) : c.json({ error: "unknown account" }, 404);
  });

  // Edits create a new version; in-flight runs keep the version they started on.
  api.put("/automations/:id/definition", async (c) => {
    const definition = parseDefinition(await c.req.json());
    const version = await db.tx(async (q) => {
      const [a] = await q.query<{ current_version: number }>(`select current_version from automations where id = $1 for update`, [c.req.param("id")]);
      if (!a) return null;
      const next = a.current_version + 1;
      await q.query(`insert into automation_versions (automation_id, version, definition) values ($1, $2, $3)`, [
        c.req.param("id"),
        next,
        JSON.stringify(definition),
      ]);
      await q.query(`update automations set current_version = $2, updated_at = now() where id = $1`, [c.req.param("id"), next]);
      return next;
    });
    return version ? c.json({ id: c.req.param("id"), version }) : c.json({ error: "not found" }, 404);
  });

  // Pausing stops new runs; in-flight runs finish (a half-finished
  // conversation is worse for the customer's audience than a stopped one).
  api.post("/automations/:id/status", async (c) => {
    const { status } = await c.req.json<{ status: string }>();
    if (!["active", "paused", "archived"].includes(status)) return c.json({ error: "bad status" }, 400);
    const rows = await db.query(`update automations set status = $2, updated_at = now() where id = $1 returning id, status`, [c.req.param("id"), status]);
    return rows[0] ? c.json(rows[0]) : c.json({ error: "not found" }, 404);
  });

  api.get("/automations/:id/runs", async (c) => {
    const rows = await db.query(
      `select r.id, r.status, r.outcome, r.step_index, r.context->'vars' as vars, c.username, r.created_at, r.finished_at
         from automation_runs r join contacts c on c.id = r.contact_id
        where r.automation_id = $1 order by r.created_at desc limit 100`,
      [c.req.param("id")],
    );
    return c.json(rows);
  });

  api.get("/runs/:id", async (c) => {
    const [run] = await db.query(`select * from automation_runs where id = $1`, [c.req.param("id")]);
    if (!run) return c.json({ error: "not found" }, 404);
    const events = await db.query(`select type, data, at from run_events where run_id = $1 order by id`, [c.req.param("id")]);
    const outbound = await db.query(
      `select idempotency_key, kind, request, status, external_id, attempts, last_error, sent_at from outbound_actions where run_id = $1 order by id`,
      [c.req.param("id")],
    );
    return c.json({ run, events, outbound });
  });

  app.route("/api", api);
  app.route("/connect", connectRoutes(db, cfg));
  return app;
}
