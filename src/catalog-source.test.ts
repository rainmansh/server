import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultTokens, defineProject } from "@rain-man/schema";

const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

test("the mounted handler serves the catalog in config", async () => {
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { defineConfig, rainmanFromConfig } = await import("./config.ts");
  const { pushCatalog } = await import("./push.ts");

  const sql = (db.database as { $client: { unsafe: (query: string) => Promise<Array<{ name?: string }>> } }).$client;
  const rows = await sql.unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") {
    throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}". Tests only use rainman_test.`);
  }
  await migrateDatabase();

  const stored = defineProject({ id: "served_from_file", name: "Stored" });
  const file = defineProject({
    id: "served_from_file",
    name: "File",
    placements: [{ id: "gate", description: "Gate" }],
    paywalls: [
      {
        id: "offer",
        name: "Offer",
        status: "ready",
        platforms: ["web"],
        priceIds: [],
        tokens: defaultTokens,
        html: "<p>Hi</p>",
      },
    ],
    campaigns: [
      {
        id: "launch",
        name: "Launch",
        status: "live",
        placementIds: ["gate"],
        audiences: [{ id: "all", name: "All", filter: { type: "always" }, paywallIds: ["offer"] }],
      },
    ],
  });
  const published = defineConfig({
    catalog: stored,
    publishableKey: "rm_file_pub",
    secretKey: "rm_file_secret",
    environment: "development",
    database: { provider: "pg", url: testUrl },
  });
  await sql.unsafe("DELETE FROM projects WHERE public_key = 'rm_file_pub'");
  await pushCatalog(published);
  const handler = rainmanFromConfig({ ...published, catalog: file });
  const response = await handler.handler(
    new Request("http://localhost/register", {
      method: "POST",
      headers: { "x-rainman-key": "rm_file_pub", "content-type": "application/json" },
      body: JSON.stringify({ customerId: "ada", placementId: "gate", platform: "web" }),
    }),
  );
  const body = (await response.json()) as { decision: { type: string; paywall?: { id: string } } };
  assert.equal(response.status, 200);
  assert.equal(body.decision.type, "present");
  assert.equal(body.decision.paywall?.id, "offer");
});
