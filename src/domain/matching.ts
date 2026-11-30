import type { Trigger, Validator } from "./definition.js";

// Case-, accent- and width-insensitive, so "PRICING", "Pricíng" and the
// full-width "ｐｒｉｃｉｎｇ" all match "pricing".
export function normalize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function commentMatches(trigger: Trigger, comment: { text: string; mediaId: string }): boolean {
  if (trigger.posts !== "all" && !trigger.posts.mediaIds.includes(comment.mediaId)) return false;
  if (trigger.match.mode === "any") return true;
  const text = normalize(comment.text);
  const { matchType } = trigger.match;
  return trigger.match.keywords.some((raw) => {
    const kw = normalize(raw);
    if (!kw) return false;
    if (matchType === "exact") return text.replace(/[^\p{L}\p{N}\s]/gu, "").trim() === kw;
    if (matchType === "contains") return text.includes(kw);
    // Word boundaries that understand non-Latin scripts (\b does not).
    return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(kw)}(?![\\p{L}\\p{N}])`, "u").test(text);
  });
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE = /\+?\d[\d\s().-]{6,}\d/;

// Returns the captured value, or null if the reply does not satisfy the
// validator. People write "sure, it's bob@x.com", so we extract rather than
// demand the whole message be an address.
export function extractValue(validator: Validator, reply: string): string | null {
  const trimmed = reply.trim();
  if (!trimmed) return null;
  switch (validator.kind) {
    case "any":
      return trimmed;
    case "email":
      return trimmed.match(EMAIL)?.[0]?.toLowerCase() ?? null;
    case "phone": {
      const m = trimmed.match(PHONE)?.[0];
      return m ? m.replace(/[^\d+]/g, "") : null;
    }
    case "regex": {
      const m = trimmed.match(new RegExp(validator.pattern, "u"));
      return m ? (m[1] ?? m[0]) : null;
    }
  }
}

// {{contact.username}}, {{vars.email}}, {{trigger.text}}. Missing values
// render empty rather than leaking the raw placeholder to a customer.
export function renderTemplate(template: string, scope: Record<string, unknown>): string {
  return template
    .replace(/\{\{\s*([a-z_][\w.]*)\s*\}\}/gi, (_, path: string) => {
      let v: unknown = scope;
      for (const key of path.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined;
      return v == null ? "" : String(v);
    })
    .replace(/[ \t]+([!?.,])/g, "$1")
    .trim();
}
