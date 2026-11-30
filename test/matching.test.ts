import { describe, expect, it } from "vitest";
import { parseDefinition } from "../src/domain/definition.js";
import { commentMatches, extractValue, renderTemplate } from "../src/domain/matching.js";

const trigger = (keywords: string[], matchType: "word" | "exact" | "contains" = "word", posts: any = "all") =>
  parseDefinition({ trigger: { type: "comment", posts, match: { mode: "keywords", keywords, matchType } }, steps: [{ id: "r", type: "reply_to_comment", text: "hi" }] })
    .trigger;

describe("commentMatches", () => {
  it.each([
    ["pricing", true],
    ["PRICING!!", true],
    ["what's the pricing?", true],
    ["Pricíng", true],
    ["ｐｒｉｃｉｎｇ", true],
    ["repricing", false],
    ["price", false],
  ])("word match %s -> %s", (text, expected) => {
    expect(commentMatches(trigger(["pricing"]), { text, mediaId: "m" })).toBe(expected);
  });

  it("matches non-Latin keywords on word boundaries", () => {
    expect(commentMatches(trigger(["цена"]), { text: "Какая цена?", mediaId: "m" })).toBe(true);
    expect(commentMatches(trigger(["цена"]), { text: "бесценная", mediaId: "m" })).toBe(false);
  });

  it("exact and post-scoped triggers", () => {
    expect(commentMatches(trigger(["pricing"], "exact"), { text: "Pricing!", mediaId: "m" })).toBe(true);
    expect(commentMatches(trigger(["pricing"], "exact"), { text: "pricing please", mediaId: "m" })).toBe(false);
    const scoped = trigger(["pricing"], "word", { mediaIds: ["post_a"] });
    expect(commentMatches(scoped, { text: "pricing", mediaId: "post_b" })).toBe(false);
    expect(commentMatches(scoped, { text: "pricing", mediaId: "post_a" })).toBe(true);
  });
});

describe("extractValue", () => {
  it("pulls an email out of a sentence", () => {
    expect(extractValue({ kind: "email" }, "sure! it's Bob.Smith+ig@Mail.co.uk thanks")).toBe("bob.smith+ig@mail.co.uk");
    expect(extractValue({ kind: "email" }, "bob at mail dot com")).toBeNull();
  });
  it("phone and regex", () => {
    expect(extractValue({ kind: "phone" }, "call +1 (415) 555-0100")).toBe("+14155550100");
    expect(extractValue({ kind: "regex", pattern: "order #(\\d+)" }, "my order #1234")).toBe("1234");
  });
});

describe("renderTemplate", () => {
  it("fills variables and drops missing ones cleanly", () => {
    expect(renderTemplate("Hey {{contact.username}}! Link for {{vars.email}}", { contact: { username: "al" }, vars: { email: "a@b.c" } })).toBe(
      "Hey al! Link for a@b.c",
    );
    expect(renderTemplate("Hey {{contact.username}}!", { contact: {} })).toBe("Hey!");
  });
});
