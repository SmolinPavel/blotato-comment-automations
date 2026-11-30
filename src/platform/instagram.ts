// Instagram API with Instagram Login (graph.instagram.com).
//   Reply to a comment:  POST /{comment-id}/replies            (instagram_business_manage_comments)
//   Send a DM:           POST /{ig-user-id}/messages           (instagram_business_manage_messages)
//     recipient {comment_id} = private reply (once per comment, within 7 days)
//     recipient {id: IGSID}  = normal DM (within 24h of the user's last message)

import { PlatformError, type DmRecipient, type PlatformAccount, type PlatformClient } from "./types.js";

const GRAPH = process.env.INSTAGRAM_GRAPH_URL ?? "https://graph.instagram.com/v23.0";
const TIMEOUT_MS = 15_000;

// Meta error codes → our retry classes.
const THROTTLED = new Set([4, 17, 32, 613, 80002, 80006]);
const TRANSIENT = new Set([1, 2]);
const AUTH = new Set([102, 190, 463, 467]);

type MetaError = { message?: string; code?: number; error_subcode?: number; type?: string };

function classify(status: number, err: MetaError | undefined): PlatformError {
  const code = err?.code;
  const message = `instagram: ${err?.message ?? `HTTP ${status}`}`;
  const tag = code !== undefined ? `${code}${err?.error_subcode ? `/${err.error_subcode}` : ""}` : `http_${status}`;
  if (code !== undefined && THROTTLED.has(code)) return new PlatformError(message, "retryable", tag, 60_000);
  if (code !== undefined && AUTH.has(code)) return new PlatformError(message, "auth", tag);
  if (code !== undefined && TRANSIENT.has(code)) return new PlatformError(message, "retryable", tag);
  if (status === 429) return new PlatformError(message, "retryable", tag, 60_000);
  if (status >= 500 || status === 0) return new PlatformError(message, "retryable", tag);
  // 4xx with a concrete Graph error: window closed (10 / 2534022), user
  // unavailable (551), comment deleted (100/33), private reply already sent...
  return new PlatformError(message, "permanent", tag);
}

async function call(path: string, token: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`${GRAPH}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // A timeout is ambiguous: the request may have gone through. The engine
    // treats it as retryable (at-least-once); see docs/DESIGN.md.
    throw new PlatformError(`instagram: ${(err as Error).name}`, "retryable", "network");
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: MetaError };
  if (!res.ok || json.error) throw classify(res.status, json.error);
  return json;
}

function tokenOf(account: PlatformAccount): string {
  if (!account.accessToken) throw new PlatformError("instagram: account has no token", "auth", "no_token");
  return account.accessToken;
}

export class InstagramPlatform implements PlatformClient {
  async replyToComment(account: PlatformAccount, commentId: string, text: string) {
    const json = await call(`/${encodeURIComponent(commentId)}/replies`, tokenOf(account), { message: text });
    return { externalId: String(json.id ?? "") };
  }

  async sendDm(account: PlatformAccount, to: DmRecipient, text: string) {
    const recipient = to.kind === "comment" ? { comment_id: to.commentId } : { id: to.userId };
    const json = await call(`/${encodeURIComponent(account.externalAccountId)}/messages`, tokenOf(account), {
      recipient,
      message: { text },
    });
    return { externalId: String(json.message_id ?? ""), recipientId: json.recipient_id ? String(json.recipient_id) : undefined };
  }
}
