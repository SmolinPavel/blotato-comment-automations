// The automation definition: a trigger plus an ordered list of steps. It is
// stored as JSON in automation_versions and validated here on write, so the
// engine can trust what it reads.
//
// Why a linear step list and not a general graph: comment-to-DM funnels are
// overwhelmingly linear ("reply, DM, collect, deliver"), and the only real
// branching is inside a wait (valid reply / invalid reply / timeout), which
// the wait step models explicitly. Each step has a stable `id`, so adding a
// `next` pointer (and branch steps) later is a schema extension, not a rewrite.

import { z } from "zod";

const text = z.string().trim().min(1).max(1000);
const stepId = z.string().regex(/^[a-z0-9_-]{1,40}$/i, "step id must be 1-40 chars of [a-z0-9_-]");

export const Trigger = z.object({
  type: z.literal("comment"),
  // Which posts: every post on the account, or only these media ids.
  posts: z.union([z.literal("all"), z.object({ mediaIds: z.array(z.string().min(1)).min(1) })]).default("all"),
  match: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("any") }),
    z.object({
      mode: z.literal("keywords"),
      keywords: z.array(z.string().trim().min(1)).min(1).max(50),
      // word: "pricing" matches "Pricing please!" but not "repricing".
      // exact: the whole comment must be the keyword.
      // contains: plain substring.
      matchType: z.enum(["word", "exact", "contains"]).default("word"),
    }),
  ]),
});

export const Validator = z.union([
  z.object({ kind: z.literal("any") }),
  z.object({ kind: z.literal("email") }),
  z.object({ kind: z.literal("phone") }),
  z.object({ kind: z.literal("regex"), pattern: z.string().min(1).max(200) }),
]);

export const Step = z.discriminatedUnion("type", [
  z.object({ id: stepId, type: z.literal("reply_to_comment"), text }),
  z.object({ id: stepId, type: z.literal("send_dm"), text }),
  z.object({
    id: stepId,
    type: z.literal("wait_for_reply"),
    capture: z.object({
      var: z.string().regex(/^[a-z_][a-z0-9_]*$/i),
      validate: Validator.default({ kind: "any" }),
      // Also write the value to the contact (lead capture), not just the run.
      saveToContact: z.boolean().default(false),
    }),
    // Instagram only lets a business message someone within 24h of their last
    // message, so anything we send after a timeout must fit in that window.
    timeoutSeconds: z.number().int().min(60).max(7 * 24 * 3600).default(23 * 3600),
    maxAttempts: z.number().int().min(1).max(5).default(3),
    invalidReplyText: text.optional(),
    onTimeout: z.enum(["end", "continue"]).default("end"),
  }),
]);

export const Definition = z
  .object({
    trigger: Trigger,
    // What to do when the same person triggers the automation again.
    //   skip_if_active: ignore while they are mid-conversation (default)
    //   once_per_contact: never run twice for the same person
    //   always: every matching comment starts a run (supersedes the older one)
    reentry: z.enum(["skip_if_active", "once_per_contact", "always"]).default("skip_if_active"),
    steps: z.array(Step).min(1).max(30),
  })
  .superRefine((def, ctx) => {
    const ids = new Set<string>();
    def.steps.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: "custom", path: ["steps", i, "id"], message: `duplicate step id ${s.id}` });
      ids.add(s.id);
    });
    // Instagram rule: the first DM to a commenter is a "private reply" tied to
    // the comment and only one is allowed. Any further DM needs the person to
    // have written to us first, i.e. a wait_for_reply in between. Rejecting it
    // at save time beats failing every run at send time.
    let dmsBeforeFirstReply = 0;
    let waited = false;
    def.steps.forEach((s, i) => {
      if (s.type === "wait_for_reply") waited = true;
      if (s.type === "send_dm" && !waited && ++dmsBeforeFirstReply > 1) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i],
          message: "a second DM before the contact has replied cannot be delivered on Instagram; add a wait_for_reply step first",
        });
      }
    });
  });

export type Definition = z.infer<typeof Definition>;
export type Step = z.infer<typeof Step>;
export type WaitStep = Extract<Step, { type: "wait_for_reply" }>;
export type Validator = z.infer<typeof Validator>;
export type Trigger = z.infer<typeof Trigger>;

export function parseDefinition(input: unknown): Definition {
  return Definition.parse(input);
}

// The example from the brief, used by the seed script and the tests.
export function pricingExample(link = "https://example.com/pricing"): Definition {
  return parseDefinition({
    trigger: { type: "comment", posts: "all", match: { mode: "keywords", keywords: ["pricing"], matchType: "word" } },
    reentry: "skip_if_active",
    steps: [
      { id: "reply", type: "reply_to_comment", text: "Sent you a DM!" },
      { id: "ask_email", type: "send_dm", text: "Hey {{contact.username}}! What's the best email to send our pricing to?" },
      {
        id: "get_email",
        type: "wait_for_reply",
        capture: { var: "email", validate: { kind: "email" }, saveToContact: true },
        invalidReplyText: "Hmm, that doesn't look like an email address. Could you double-check it?",
        maxAttempts: 3,
        timeoutSeconds: 23 * 3600,
      },
      { id: "send_link", type: "send_dm", text: `Thanks! Here's our pricing: ${link}` },
    ],
  });
}
