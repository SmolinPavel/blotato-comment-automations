// The seam to social platforms. The brief says replying to comments and
// sending messages already exist; this interface is that existing capability.
// The engine never imports a platform SDK directly.

export type DmRecipient =
  // Instagram "private reply": the first DM to a commenter, tied to the comment.
  | { kind: "comment"; commentId: string }
  // A normal DM, allowed while the platform's messaging window is open.
  | { kind: "user"; userId: string };

export interface PlatformAccount {
  externalAccountId: string;
  accessToken: string | null;
}

export interface PlatformClient {
  replyToComment(account: PlatformAccount, commentId: string, text: string): Promise<{ externalId: string }>;
  // recipientId: the messaging-scoped id the platform resolved the recipient
  // to; for a private reply this is how we learn who to expect DMs from.
  sendDm(account: PlatformAccount, to: DmRecipient, text: string): Promise<{ externalId: string; recipientId?: string }>;
}

// Errors carry a retry classification; the engine decides what to do with it.
//   retryable: network, 5xx, throttling. Retry with backoff.
//   permanent: the request can never succeed (window closed, user blocked
//              the account, comment deleted). Fail the run, don't retry.
//   auth: the token is revoked or expired. Pause, needs the customer.
export class PlatformError extends Error {
  constructor(
    message: string,
    readonly kind: "retryable" | "permanent" | "auth",
    readonly code?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}
