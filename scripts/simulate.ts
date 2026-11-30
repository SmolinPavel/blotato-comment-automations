// Plays the brief's scenario against a running server (PLATFORM=fake) through
// the real webhook endpoint, signed like Meta signs it.
//   INSTAGRAM_APP_SECRET=dev ADMIN_TOKEN=dev npx tsx scripts/simulate.ts
import { createHmac } from "node:crypto";

const base = process.env.BASE_URL ?? "http://localhost:3000";
const secret = process.env.INSTAGRAM_APP_SECRET ?? "dev";
const account = process.env.IG_ACCOUNT ?? "17841400000000001";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hook(payload: unknown) {
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  const res = await fetch(`${base}/webhooks/instagram`, { method: "POST", body: raw, headers: { "x-hub-signature-256": sig } });
  return res.json();
}
const comment = (id: string, from: string, text: string) =>
  hook({ object: "instagram", entry: [{ id: account, time: Date.now() / 1000, changes: [{ field: "comments", value: { id, text, from: { id: from, username: from }, media: { id: "post_1" } } }] }] });
const dm = (from: string, text: string) =>
  hook({ object: "instagram", entry: [{ id: account, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: account }, timestamp: Date.now(), message: { mid: `mid_${Math.random()}`, text } }] }] });

const user = `sim_${Date.now()}`;
console.log(`@${user} comments "What's the PRICING?"`, await comment(`c_${user}`, user, "What's the PRICING?"));
await sleep(1500);
console.log(`@${user} DMs "hmm not sure"`, await dm(user, "hmm not sure"));
await sleep(1500);
console.log(`@${user} DMs "ok it's ${user}@example.com"`, await dm(user, `ok it's ${user}@example.com`));
await sleep(1500);
console.log("done; watch the server log for the replies/DMs it sent");
