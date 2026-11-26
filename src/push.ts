import { pushProject } from "@rain-man/db/internal/data";
import { runWithDatabase } from "@rain-man/db/internal/resolve";
import type { RainmanConfig } from "./config.ts";

export async function pushCatalog(
  config: RainmanConfig,
  revision?: number,
): Promise<{ id: string; created: boolean; environment: string; slug: string; revision: number }> {
  return runWithDatabase(config.database, () =>
    pushProject({
      organizationId: config.organizationId?.trim() || "self",
      project: config.catalog,
      publicKey: config.publishableKey,
      secretKey: config.secretKey,
      environment: config.environment,
      ...(revision == null ? {} : { revision }),
    }),
  );
}
