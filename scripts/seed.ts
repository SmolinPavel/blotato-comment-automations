// Creates the brief's "pricing" automation on a running server.
//   ADMIN_TOKEN=... npx tsx scripts/seed.ts [--account <accountId> | --ig <igUserId>] [--link https://...]
import { pricingExample } from "../src/domain/definition.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const base = process.env.BASE_URL ?? "http://localhost:3000";
const headers = { authorization: `Bearer ${process.env.ADMIN_TOKEN}`, "content-type": "application/json" };

async function call(path: string, body: unknown) {
  const res = await fetch(`${base}/api${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as any;
}

let accountId = arg("account");
if (!accountId) {
  const account = await call("/accounts", { externalAccountId: arg("ig") ?? "17841400000000001", username: "demo", accessToken: "fake" });
  accountId = account.id as string;
}
const automation = await call("/automations", {
  accountId,
  name: "Pricing lead magnet",
  definition: pricingExample(arg("link") ?? "https://council.so/pricing"),
});
console.log(JSON.stringify({ accountId, automationId: automation.id }, null, 2));
