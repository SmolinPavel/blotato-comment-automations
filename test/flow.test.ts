import { describe, expect, it } from "vitest";
import { pricingExample } from "../src/domain/definition.js";
import { Defer, performOutbound } from "../src/engine/executor.js";
import { claim } from "../src/engine/queue.js";
import { PlatformError } from "../src/platform/types.js";
import { fastForward, setup } from "./helpers.js";

describe("pricing automation (the brief's example)", () => {
  it("replies, asks for an email, waits, and sends the link", async () => {
    const t = await setup();
    await t.comment("u1", "Pricing please!", { username: "alice" });
    await t.drain();

    expect(t.platform.sent).toEqual([
      expect.objectContaining({ kind: "reply_to_comment", commentId: "c_1", text: "Sent you a DM!" }),
      expect.objectContaining({
        kind: "send_dm",
        to: { kind: "comment", commentId: "c_1" }, // private reply: first DM is tied to the comment
        text: "Hey alice! What's the best email to send our pricing to?",
      }),
    ]);
    const [run] = await t.runs();
    expect(run!.status).toBe("waiting");

    await t.message("u1", "sure, it's Alice@Example.com 🙂");
    await t.drain();

    expect(t.platform.sent).toHaveLength(3);
    expect(t.platform.sent[2]).toMatchObject({
      kind: "send_dm",
      to: { kind: "user", userId: "igsid_u1" },
      text: "Thanks! Here's our pricing: https://example.com/pricing",
    });
    const [done] = await t.runs();
    expect(done).toMatchObject({ status: "completed", outcome: "completed" });
    expect(done!.context.vars).toEqual({ email: "alice@example.com" });
    const [contact] = await t.db.query<{ attributes: any }>(`select attributes from contacts`);
    expect(contact!.attributes).toEqual({ email: "alice@example.com" });
  });

  it("ignores comments that do not match, and its own replies", async () => {
    const t = await setup();
    await t.comment("u1", "love this post");
    await t.comment("u2", "repricing strategy?"); // word match, not substring
    await t.comment("17841400000000001", "pricing"); // the account itself
    await t.drain();
    expect(await t.runs()).toHaveLength(0);
    expect(t.platform.sent).toHaveLength(0);
    const outcomes = await t.db.query<{ outcome: string }>(`select outcome from inbound_events order by id`);
    expect(outcomes.map((o) => o.outcome)).toEqual(["no_match", "no_match", "ignored:own_comment"]);
  });

  it("re-prompts on an invalid reply and gives up after maxAttempts", async () => {
    const t = await setup();
    await t.comment("u1", "PRICING");
    await t.drain();
    await t.message("u1", "what?");
    await t.drain();
    expect(t.platform.sent.at(-1)).toMatchObject({ text: expect.stringContaining("doesn't look like an email") });
    expect((await t.runs())[0]!.status).toBe("waiting");

    await t.message("u1", "no");
    await t.drain();
    await t.message("u1", "still no");
    await t.drain();
    const [run] = await t.runs();
    expect(run).toMatchObject({ status: "completed", outcome: "no_valid_reply" });
    expect(t.platform.sent.filter((s) => s.text.includes("doesn't look like"))).toHaveLength(2);
  });

  it("times out a wait, and a late reply is not misrouted", async () => {
    const t = await setup();
    await t.comment("u1", "pricing");
    await t.drain();
    await fastForward(t.db);
    await t.drain();
    expect((await t.runs())[0]).toMatchObject({ status: "completed", outcome: "timed_out" });

    await t.message("u1", "a@b.co");
    await t.drain();
    expect(t.platform.sent).toHaveLength(2);
    const [last] = await t.db.query<{ outcome: string }>(`select outcome from inbound_events order by id desc limit 1`);
    expect(last!.outcome).toBe("no_waiting_run");
  });

  it("a stale timeout does nothing once the reply was accepted", async () => {
    const t = await setup();
    await t.comment("u1", "pricing");
    await t.drain();
    await t.message("u1", "a@b.co");
    await t.drain();
    await fastForward(t.db);
    await t.drain();
    expect((await t.runs())[0]).toMatchObject({ status: "completed", outcome: "completed" });
  });
});

describe("idempotency and re-entry", () => {
  it("a re-delivered webhook starts one run and sends once", async () => {
    const t = await setup();
    await t.comment("u1", "pricing", { commentId: "c_same" });
    await t.comment("u1", "pricing", { commentId: "c_same" });
    await t.drain();
    await t.comment("u1", "pricing", { commentId: "c_same" });
    await t.drain();
    expect(await t.runs()).toHaveLength(1);
    expect(t.platform.sent).toHaveLength(2);
  });

  it("skip_if_active: a second comment mid-conversation is ignored; after completion it starts again", async () => {
    const t = await setup();
    await t.comment("u1", "pricing");
    await t.drain();
    await t.comment("u1", "pricing??");
    await t.drain();
    expect(await t.runs()).toHaveLength(1);

    await t.message("u1", "x@y.io");
    await t.drain();
    await t.comment("u1", "pricing again");
    await t.drain();
    expect(await t.runs()).toHaveLength(2);
  });

  it("a newer conversation supersedes an older one waiting on the same person", async () => {
    const t = await setup({ ...pricingExample(), reentry: "always" });
    await t.comment("u1", "pricing");
    await t.drain();
    // The second private reply goes to the new comment; the user is mid-window
    // only after replying, so this DM uses the new comment too.
    await t.comment("u1", "pricing");
    await t.drain();
    const runs = await t.runs();
    expect(runs.map((r) => [r.status, r.outcome])).toEqual([
      ["cancelled", "superseded"],
      ["waiting", null],
    ]);
    await t.message("u1", "me@x.dev");
    await t.drain();
    expect((await t.runs()).map((r) => r.status)).toEqual(["cancelled", "completed"]);
  });

  it("catches a reply that lands before the run is parked", async () => {
    const t = await setup();
    // The user answers instantly: the DM webhook arrives while the executor
    // is still between "DM sent" and "waiting".
    const send = t.platform.sendDm.bind(t.platform);
    let replied = false;
    t.platform.sendDm = async (a, to, text) => {
      const res = await send(a, to, text);
      if (!replied && to.kind === "comment") {
        replied = true;
        await t.message("u1", "fast@reply.com");
        await t.drain({ maxRounds: 1 }); // routes it -> no_waiting_run
      }
      return res;
    };
    await t.comment("u1", "pricing");
    await t.drain();
    expect((await t.runs())[0]).toMatchObject({ status: "completed", outcome: "completed" });
    expect(t.platform.sent.at(-1)!.text).toContain("Here's our pricing");
  });
});

describe("failures", () => {
  it("retries a transient platform error without sending twice", async () => {
    const t = await setup();
    t.platform.failNext(new PlatformError("boom", "retryable", "http_500"));
    await t.comment("u1", "pricing");
    await t.drain();
    expect(t.platform.sent).toHaveLength(0);
    await fastForward(t.db);
    await t.drain();
    expect(t.platform.sent.map((s) => s.kind)).toEqual(["reply_to_comment", "send_dm"]);
    const [action] = await t.db.query<{ attempts: number }>(`select attempts from outbound_actions order by id limit 1`);
    expect(action!.attempts).toBe(2);
  });

  it("fails the run on a permanent error (e.g. user blocked the account)", async () => {
    const t = await setup();
    await t.comment("u1", "pricing");
    t.platform.failNext(new PlatformError("ok", "retryable")); // reply fails once...
    await t.drain();
    await fastForward(t.db);
    t.platform.failNext(new PlatformError("user unavailable", "permanent", "551")); // ...then the DM is refused
    await t.drain();
    const [run] = await t.runs();
    expect(run).toMatchObject({ status: "failed", outcome: "platform_error:551" });
  });

  it("recovers a job from a worker that died mid-flight", async () => {
    const t = await setup();
    await t.comment("u1", "pricing");
    const stolen = await claim(t.db, "doomed-worker", 10); // claims and then "crashes"
    expect(stolen).toHaveLength(1);
    expect(await t.drain()).toBe(0); // leased: nobody else may take it yet
    await t.db.query(`update jobs set locked_until = now() - interval '1 second' where locked_by = 'doomed-worker'`);
    await t.drain();
    expect(t.platform.sent).toHaveLength(2);
    expect((await t.runs())[0]!.status).toBe("waiting");
  });

  it("an action stuck in `sending` is retried after its lease (at-least-once); a `sent` one never is", async () => {
    const t = await setup();
    await t.comment("u1", "pricing");
    await t.drain();
    const [{ idempotency_key: key }] = (await t.db.query<{ idempotency_key: string }>(
      `select idempotency_key from outbound_actions order by id limit 1`,
    )) as [{ idempotency_key: string }];

    // Already sent: replaying the step is a no-op.
    await performOutbound(t.ctx, key);
    expect(t.platform.sent).toHaveLength(2);

    // A sender that is mid-flight right now: others back off.
    await t.db.query(`update outbound_actions set status = 'sending', sending_at = now() where idempotency_key = $1`, [key]);
    await expect(performOutbound(t.ctx, key)).rejects.toBeInstanceOf(Defer);

    // A sender that died mid-call: after the lease, the send is retried.
    await t.db.query(`update outbound_actions set sending_at = now() - interval '5 minutes' where idempotency_key = $1`, [key]);
    await performOutbound(t.ctx, key);
    expect(t.platform.sent).toHaveLength(3);
  });

  it("defers instead of failing when the account hits its hourly send budget", async () => {
    const t = await setup();
    t.ctx.outboundPerHour = 1;
    await t.comment("u1", "pricing");
    await t.drain();
    expect(t.platform.sent).toHaveLength(1);
    const [job] = await t.db.query<{ status: string; attempts: number; run_at: Date }>(`select status, attempts, run_at from jobs where kind = 'advance_run'`);
    expect(job!.status).toBe("queued");
    expect(job!.attempts).toBe(0); // deferral does not burn retries
    expect(new Date(job!.run_at).getTime()).toBeGreaterThan(Date.now() + 60_000);
  });
});

describe("concurrency", () => {
  it("many commenters, several workers: each person gets exactly one reply and one DM", async () => {
    const t = await setup();
    const N = 40;
    for (let i = 0; i < N; i++) await t.comment(`u${i}`, "pricing");
    await Promise.all([1, 2, 3, 4].map((w) => t.drain({ workerId: `w${w}`, batch: 3 })));
    expect(t.platform.sent.filter((s) => s.kind === "reply_to_comment")).toHaveLength(N);
    expect(t.platform.sent.filter((s) => s.kind === "send_dm")).toHaveLength(N);
    expect(new Set(t.platform.sent.map((s) => (s.kind === "reply_to_comment" ? s.commentId : JSON.stringify(s.to)))).size).toBe(2 * N);

    for (let i = 0; i < N; i++) await t.message(`u${i}`, `u${i}@mail.com`);
    await Promise.all([1, 2, 3, 4].map((w) => t.drain({ workerId: `w${w}`, batch: 3 })));
    const runs = await t.runs();
    expect(runs.every((r) => r.status === "completed")).toBe(true);
    expect(t.platform.sent).toHaveLength(3 * N);
  });

  it("two duplicate advance jobs for one run send each step once", async () => {
    const t = await setup();
    await t.comment("u1", "pricing");
    await t.drain({ maxRounds: 1 }); // route; one advance queued
    const [run] = await t.runs();
    // A duplicate can exist once the first is running (dedupe only covers queued).
    await t.db.query(`update jobs set status = 'running', locked_by = 'x', locked_until = now() - interval '1 second' where kind = 'advance_run'`);
    await t.db.query(`insert into jobs (kind, payload) values ('advance_run', $1)`, [JSON.stringify({ runId: run!.id })]);
    t.platform.delayMs = 5;
    await Promise.all([t.drain({ workerId: "a", batch: 1 }), t.drain({ workerId: "b", batch: 1 })]);
    await fastForward(t.db);
    await t.drain();
    expect(t.platform.sent.map((s) => s.kind)).toEqual(["reply_to_comment", "send_dm"]);
  });
});

describe("webhook endpoint", () => {
  it("rejects bad signatures and answers the verification challenge", async () => {
    const t = await setup();
    const bad = await t.app.request("/webhooks/instagram", { method: "POST", body: "{}", headers: { "x-hub-signature-256": "sha256=00" } });
    expect(bad.status).toBe(401);
    const ok = await t.app.request("/webhooks/instagram?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=42");
    expect(await ok.text()).toBe("42");
  });

  it("rejects a definition that Instagram could not deliver", async () => {
    const t = await setup();
    const res = await t.api("POST", "/automations", {
      accountId: t.account.id,
      name: "bad",
      definition: {
        trigger: { type: "comment", match: { mode: "any" } },
        steps: [
          { id: "a", type: "send_dm", text: "one" },
          { id: "b", type: "send_dm", text: "two" },
        ],
      },
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.issues)).toContain("wait_for_reply");
  });
});
