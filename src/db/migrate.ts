import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "./db.js";

const SCHEMA = readFileSync(fileURLToPath(new URL("./schema.sql", import.meta.url)), "utf8");

export async function migrate(db: Db): Promise<void> {
  // The schema is idempotent (`if not exists`); a real deployment would use
  // numbered migrations, but one file keeps the take-home readable.
  for (const statement of SCHEMA.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) {
    await db.query(statement);
  }
}
