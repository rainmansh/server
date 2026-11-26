import { migrateDatabase } from "@rain-man/db/migrate";
import { postgresUrl, type RainmanConfig } from "./config.ts";

export async function migrateCatalogDatabase(config: RainmanConfig) {
  const url = postgresUrl(config.database);
  if (!url) {
    throw new Error("rainman migrate needs a Postgres URL. Set database: { provider: \"pg\", url }, or set RAINMAN_DATABASE_URL.");
  }
  await migrateDatabase(url);
}
