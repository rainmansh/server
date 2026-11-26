import assert from "node:assert/strict";
import { test } from "node:test";

type Sql = {
  unsafe: (
    query: string,
  ) => Promise<Array<{ name?: string; environment?: string; slug?: string; catalog_version?: number }>>;
};

function sqlOf(database: object) {
  return (database as { $client: Sql }).$client;
}

const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

test("push writes the catalog for that publishable key", async () => {
  const { defineProject } = await import("@rain-man/schema");
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { getProject } = await import("@rain-man/db/internal/data");
  const { defineConfig } = await import("./config.ts");
  const { pushCatalog } = await import("./push.ts");

  const rows = await sqlOf(db.database).unsafe("SELECT current_database() AS name");
  const name = rows[0]?.name;
  if (name !== "rainman_test") {
    throw new Error(`Refusing to write database "${name ?? "unknown"}". Tests only use rainman_test.`);
  }
  await migrateDatabase();

  const catalog = defineProject({
    id: "push_catalog",
    name: "Push",
    entitlements: [{ id: "pro", name: "Pro" }],
    products: [
      {
        id: "pro",
        name: "Pro",
        entitlements: [{ entitlementId: "pro" }],
        prices: [
          {
            id: "pro_annual",
            amount: 4999,
            currency: "USD",
            type: "recurring",
            interval: "year",
            mappings: [{ provider: "stripe", kind: "price", externalId: "price_push" }],
          },
        ],
      },
    ],
  });
  const config = defineConfig({
    catalog,
    organizationId: "self",
    publishableKey: "rm_push_test",
    secretKey: "rm_secret_push_test",
    environment: "production",
    database: { provider: "pg", url: testUrl },
  });

  try {
    await sqlOf(db.database).unsafe("DELETE FROM projects WHERE public_key IN ('rm_push_test', 'rm_push_other')");
    const created = await pushCatalog(config);
    assert.equal(created.created, true);
    assert.equal(created.revision, 1);
    assert.equal((await getProject(created.id)).name, "Push");

    const other = defineConfig({
      ...config,
      catalog: defineProject({ ...catalog, id: "push_other", name: "Other" }),
      publishableKey: "rm_push_other",
      secretKey: "rm_secret_push_other",
    });
    const otherCreated = await pushCatalog(other);

    const updated = await pushCatalog(
      defineConfig({
        ...config,
        catalog: defineProject({ ...catalog, name: "Push renamed" }),
      }),
      created.revision,
    );
    assert.equal(updated.created, false);
    assert.equal(updated.revision, 2);
    assert.equal(updated.id, created.id);
    assert.equal((await getProject(created.id)).name, "Push renamed");
    const renamed = await sqlOf(db.database).unsafe(
      "SELECT catalog_version FROM projects WHERE public_key = 'rm_push_test'",
    );
    assert.equal(renamed[0]?.catalog_version, 1);
    const commercial = await pushCatalog(
      defineConfig({
        ...config,
        catalog: defineProject({
          ...catalog,
          name: "Push renamed",
          entitlements: [
            { id: "pro", name: "Pro" },
            { id: "seats", name: "Seats", type: "number", unit: "seats" },
          ],
        }),
      }),
      updated.revision,
    );
    assert.equal(commercial.revision, 3);
    const versioned = await sqlOf(db.database).unsafe(
      "SELECT catalog_version FROM projects WHERE public_key = 'rm_push_test'",
    );
    assert.equal(versioned[0]?.catalog_version, 2);
    await assert.rejects(
      () =>
        pushCatalog(
          defineConfig({
            ...config,
            catalog: defineProject({ ...catalog, name: "Push again" }),
          }),
          created.revision,
        ),
      /newer catalog/,
    );
    assert.equal((await getProject((await pushCatalog(other, otherCreated.revision)).id)).name, "Other");
  } finally {
    await sqlOf(db.database).unsafe("DELETE FROM projects WHERE public_key IN ('rm_push_test', 'rm_push_other')");
  }
});

test("pull reads the catalog for that publishable key", async () => {
  const { defineProject } = await import("@rain-man/schema");
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { defineConfig } = await import("./config.ts");
  const { migrateCatalogDatabase } = await import("./migrate.ts");
  const { pullCatalog } = await import("./pull.ts");
  const { pushCatalog } = await import("./push.ts");

  const rows = await sqlOf(db.database).unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") {
    throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}". Tests only use rainman_test.`);
  }
  await migrateDatabase();

  const catalog = defineProject({
    id: "pull_catalog",
    name: "Pull",
    entitlements: [{ id: "pro", name: "Pro" }],
  });
  const config = defineConfig({
    catalog,
    organizationId: "self",
    publishableKey: "rm_pull_test",
    secretKey: "rm_secret_pull_test",
    environment: "production",
    database: { provider: "pg", url: testUrl },
  });

  try {
    await sqlOf(db.database).unsafe("DELETE FROM projects WHERE public_key = 'rm_pull_test'");
    await migrateCatalogDatabase(config);
    await pushCatalog(config);
    const pulled = await pullCatalog(config);
    assert.equal(pulled.project.id, "pull_catalog");
    assert.equal(pulled.project.name, "Pull");
    assert.equal(pulled.revision, 1);
  } finally {
    await sqlOf(db.database).unsafe("DELETE FROM projects WHERE public_key = 'rm_pull_test'");
  }
});

test("each environment keeps its own key and slug", async () => {
  const { defineProject } = await import("@rain-man/schema");
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { defineConfig } = await import("./config.ts");
  const { pushCatalog } = await import("./push.ts");

  const rows = await sqlOf(db.database).unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") {
    throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}". Tests only use rainman_test.`);
  }
  await migrateDatabase();

  const catalog = defineProject({
    id: "push_catalog",
    name: "Push",
    entitlements: [{ id: "pro", name: "Pro" }],
  });
  const development = defineConfig({
    catalog,
    organizationId: "self",
    publishableKey: "rm_development_test",
    secretKey: "rm_secret_development_test",
    environment: "development",
    database: { provider: "pg", url: testUrl },
  });
  const production = defineConfig({
    catalog,
    organizationId: "self",
    publishableKey: "rm_production_guard",
    secretKey: "rm_secret_production_guard",
    environment: "production",
    database: { provider: "pg", url: testUrl },
  });
  const staging = defineConfig({
    catalog,
    organizationId: "self",
    publishableKey: "rm_staging_test",
    secretKey: "rm_secret_staging_test",
    environment: "staging",
    database: { provider: "pg", url: testUrl },
  });

  try {
    await sqlOf(db.database).unsafe(
      "DELETE FROM projects WHERE public_key IN ('rm_development_test', 'rm_production_guard', 'rm_staging_test')",
    );
    const created = await pushCatalog(development);
    assert.equal(created.created, true);
    const stored = await sqlOf(db.database).unsafe(
      "SELECT environment, slug FROM projects WHERE public_key = 'rm_development_test'",
    );
    assert.equal(stored[0]?.environment, "development");
    assert.equal(stored[0]?.slug, "push_catalog--development");
    await pushCatalog(staging);
    const staged = await sqlOf(db.database).unsafe(
      "SELECT environment, slug FROM projects WHERE public_key = 'rm_staging_test'",
    );
    assert.equal(staged[0]?.environment, "staging");
    assert.equal(staged[0]?.slug, "push_catalog--staging");
    await pushCatalog(production);
    await assert.rejects(
      () =>
        pushCatalog(
          defineConfig({
            ...production,
            environment: "development",
          }),
        ),
      /production project/,
    );
    assert.throws(() => defineConfig({ ...production, environment: "Not a name" }), /short name/);
    assert.throws(() => defineConfig({ ...production, environment: undefined }), /Set environment/);
  } finally {
    await sqlOf(db.database).unsafe(
      "DELETE FROM projects WHERE public_key IN ('rm_development_test', 'rm_production_guard', 'rm_staging_test')",
    );
  }
});
