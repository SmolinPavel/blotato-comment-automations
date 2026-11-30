// One process for the demo: HTTP (webhooks + API) and a worker. In
// production these are separate deployments sharing the database; the
// webhook tier scales on request rate, workers on queue depth.

import { serve } from "@hono/node-server";
import { createApp } from "./api/app.js";
import { openDb } from "./db/db.js";
import { migrate } from "./db/migrate.js";
import { startWorker } from "./engine/worker.js";
import { FakePlatform } from "./platform/fake.js";
import { InstagramPlatform } from "./platform/instagram.js";

const db = await openDb();
await migrate(db);

const platform = process.env.PLATFORM === "fake" ? new FakePlatform() : new InstagramPlatform();
if (platform instanceof FakePlatform) {
  // Print what would have been sent, so the simulator is watchable.
  const orig = { reply: platform.replyToComment.bind(platform), dm: platform.sendDm.bind(platform) };
  platform.replyToComment = async (a, id, text) => (console.log(`  ↳ reply to comment ${id}: "${text}"`), orig.reply(a, id, text));
  platform.sendDm = async (a, to, text) => (console.log(`  ↳ DM ${JSON.stringify(to)}: "${text}"`), orig.dm(a, to, text));
}

const app = createApp(db, {
  instagramAppId: process.env.INSTAGRAM_APP_ID,
  instagramAppSecret: process.env.INSTAGRAM_APP_SECRET,
  webhookVerifyToken: process.env.WEBHOOK_VERIFY_TOKEN,
  adminToken: process.env.ADMIN_TOKEN,
  publicUrl: process.env.PUBLIC_URL,
});

const stopWorker = startWorker({ db, platform, outboundPerHour: Number(process.env.OUTBOUND_PER_HOUR ?? 190) });
const port = Number(process.env.PORT ?? 3000);
const server = serve({ fetch: app.fetch, port }, () => console.log(`listening on :${port} (platform: ${process.env.PLATFORM ?? "instagram"})`));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    server.close();
    await stopWorker();
    await db.close();
    process.exit(0);
  });
}
