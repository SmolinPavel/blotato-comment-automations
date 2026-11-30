import { PlatformError, type DmRecipient, type PlatformAccount, type PlatformClient } from "./types.js";

export type SentItem =
  | { kind: "reply_to_comment"; account: string; commentId: string; text: string; externalId: string }
  | { kind: "send_dm"; account: string; to: DmRecipient; text: string; externalId: string };

// In-memory platform for tests and the local simulator. Failures can be
// scripted to exercise retries.
export class FakePlatform implements PlatformClient {
  sent: SentItem[] = [];
  private failures: PlatformError[] = [];
  private seq = 0;
  delayMs = 0;
  // commentId -> commenter id, so private replies can report recipientId.
  commenterOf = new Map<string, string>();

  failNext(...errors: PlatformError[]) {
    this.failures.push(...errors);
  }

  private async maybeFail() {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const err = this.failures.shift();
    if (err) throw err;
  }

  async replyToComment(account: PlatformAccount, commentId: string, text: string) {
    await this.maybeFail();
    const externalId = `fake_reply_${++this.seq}`;
    this.sent.push({ kind: "reply_to_comment", account: account.externalAccountId, commentId, text, externalId });
    return { externalId };
  }

  async sendDm(account: PlatformAccount, to: DmRecipient, text: string) {
    await this.maybeFail();
    const externalId = `fake_mid_${++this.seq}`;
    this.sent.push({ kind: "send_dm", account: account.externalAccountId, to, text, externalId });
    // Like Instagram, a private reply resolves to the commenter's messaging id.
    const recipientId = to.kind === "user" ? to.userId : (this.commenterOf.get(to.commentId) ?? undefined);
    return { externalId, recipientId };
  }
}
