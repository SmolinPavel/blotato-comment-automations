// "Connect Instagram" (Instagram API with Instagram Login). Stands in for the
// account-connection flow the product already has: it gets a long-lived token
// with the comment and messaging scopes, stores the account, and subscribes
// the account to the comments + messages webhooks.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Db } from "../db/db.js";
import type { AppConfig } from "./app.js";

const SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_comments",
  "instagram_business_manage_messages",
].join(",");
const GRAPH = process.env.INSTAGRAM_GRAPH_URL ?? "https://graph.instagram.com/v23.0";

function sign(secret: string, nonce: string) {
  return createHmac("sha256", secret).update(nonce).digest("base64url");
}

async function json(res: Response) {
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || body.error || body.error_message) {
    throw new Error(`instagram ${res.status}: ${body.error?.message ?? body.error_message ?? "error"}`);
  }
  return body;
}

export function connectRoutes(db: Db, cfg: AppConfig) {
  const r = new Hono();
  const redirectUri = () => `${cfg.publicUrl}/connect/instagram/callback`;

  r.get("/instagram", (c) => {
    if (!cfg.instagramAppId || !cfg.instagramAppSecret || !cfg.publicUrl) return c.text("instagram not configured", 503);
    if (c.req.query("key") !== cfg.adminToken) return c.text("forbidden", 403);
    const nonce = randomBytes(16).toString("base64url");
    const url = new URL("https://www.instagram.com/oauth/authorize");
    url.searchParams.set("client_id", cfg.instagramAppId);
    url.searchParams.set("redirect_uri", redirectUri());
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SCOPES);
    url.searchParams.set("state", `${nonce}.${sign(cfg.instagramAppSecret, nonce)}`);
    return c.redirect(url.toString());
  });

  r.get("/instagram/callback", async (c) => {
    const secret = cfg.instagramAppSecret!;
    const [nonce = "", mac = ""] = (c.req.query("state") ?? "").split(".");
    const expected = sign(secret, nonce);
    if (!nonce || mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) {
      return c.text("invalid state", 400);
    }
    const code = c.req.query("code");
    if (!code) return c.text(`instagram returned no code: ${c.req.query("error_description") ?? ""}`, 400);

    const short = await json(
      await fetch("https://api.instagram.com/oauth/access_token", {
        method: "POST",
        body: new URLSearchParams({
          client_id: cfg.instagramAppId!,
          client_secret: secret,
          grant_type: "authorization_code",
          redirect_uri: redirectUri(),
          code,
        }),
      }),
    );
    const longUrl = new URL("https://graph.instagram.com/access_token");
    longUrl.searchParams.set("grant_type", "ig_exchange_token");
    longUrl.searchParams.set("client_secret", secret);
    longUrl.searchParams.set("access_token", String(short.access_token));
    const long = await json(await fetch(longUrl));
    const token = String(long.access_token);

    const me = await json(await fetch(`${GRAPH}/me?fields=user_id,username&access_token=${encodeURIComponent(token)}`));
    const sub = await json(
      await fetch(`${GRAPH}/me/subscribed_apps?subscribed_fields=comments,messages&access_token=${encodeURIComponent(token)}`, {
        method: "POST",
      }),
    );

    const [account] = await db.query<{ id: string }>(
      `insert into social_accounts (workspace_id, platform, external_account_id, username, access_token, token_expires_at)
       values (gen_random_uuid(), 'instagram', $1, $2, $3, now() + make_interval(secs => $4))
       on conflict (platform, external_account_id) do update
         set username = excluded.username, access_token = excluded.access_token, token_expires_at = excluded.token_expires_at
       returning id`,
      [String(me.user_id), String(me.username), token, Number(long.expires_in ?? 5184000)],
    );
    return c.json({ connected: true, accountId: account!.id, username: me.username, igUserId: me.user_id, webhooks: sub });
  });

  return r;
}
