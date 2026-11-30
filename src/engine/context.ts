import type { Db } from "../db/db.js";
import type { PlatformClient } from "../platform/types.js";

export interface Ctx {
  db: Db;
  platform: PlatformClient;
  // Per connected account. Instagram caps automated DMs per account per hour;
  // going over gets the account throttled for everyone, so we pace ourselves.
  outboundPerHour: number;
}
