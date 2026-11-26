import { pullProjectByPublicKey } from "@rain-man/db/internal/data";
import { runWithDatabase } from "@rain-man/db/internal/resolve";
import type { Project } from "@rain-man/schema";
import type { RainmanConfig } from "./config.ts";

export async function pullCatalog(config: RainmanConfig): Promise<{ project: Project; revision: number }> {
  const pulled = await runWithDatabase(config.database, () => pullProjectByPublicKey(config.publishableKey));
  if (!pulled) {
    throw new Error(`No project uses publishable key ${config.publishableKey}. Run rainman push first.`);
  }
  return pulled;
}
