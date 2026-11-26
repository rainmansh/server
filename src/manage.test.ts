import assert from "node:assert/strict";
import { test } from "node:test";

const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

test("manage uses the project for the secret key", async () => {
  const { defineProject } = await import("@rain-man/schema");
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { pushProject } = await import("@rain-man/db/internal/data");
  const { manage } = await import("./manage.ts");

  type Sql = { unsafe: (query: string, params?: unknown[]) => Promise<Array<{ name?: string; project_id?: string }>> };
  const sql = (db.database as { $client: Sql }).$client;
  const rows = await sql.unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}".`);
  await migrateDatabase();

  const catalog = defineProject({
    id: "manage_catalog",
    name: "Managed",
    entitlements: [{ id: "pro", name: "Pro" }],
  });
  const other = defineProject({
    id: "manage_other",
    name: "Other",
    entitlements: [{ id: "pro", name: "Pro" }],
  });

  try {
    await sql.unsafe("DELETE FROM applications WHERE project_id IN (SELECT id FROM projects WHERE public_key IN ('rm_manage', 'rm_manage_other'))");
    await sql.unsafe("DELETE FROM projects WHERE public_key IN ('rm_manage', 'rm_manage_other')");
    const created = await pushProject({
      organizationId: "self",
      project: catalog,
      publicKey: "rm_manage",
      secretKey: "rm_secret_manage",
      environment: "production",
    });
    const decoy = await pushProject({
      organizationId: "self",
      project: other,
      publicKey: "rm_manage_other",
      secretKey: "rm_secret_manage_other",
      environment: "production",
    });

    const denied = await manage(request("rm_wrong", { op: "getProject", args: [] }));
    assert.equal(denied.status, 401);

    const missing = await manage(request("rm_secret_manage", { op: "nope", args: [] }));
    assert.equal(missing.status, 404);

    const loaded = await manage(request("rm_secret_manage", { op: "getProject", args: [decoy.id] }));
    assert.equal(loaded.status, 200);
    const body = (await loaded.json()) as { result: { name: string } };
    assert.equal(body.result.name, "Managed");

    const createdApp = await manage(
      request("rm_secret_manage", {
        op: "createApplication",
        args: [{ projectId: decoy.id, name: "Web", platform: "web", identifier: "manage.example", config: {} }],
      }),
    );
    assert.equal(createdApp.status, 200);
    const appBody = (await createdApp.json()) as { result: string };
    const stored = await sql.unsafe("SELECT project_id FROM applications WHERE id = $1", [appBody.result]);
    assert.equal(stored[0]?.project_id, created.id);
  } finally {
    await sql.unsafe("DELETE FROM applications WHERE project_id IN (SELECT id FROM projects WHERE public_key IN ('rm_manage', 'rm_manage_other'))");
    await sql.unsafe("DELETE FROM projects WHERE public_key IN ('rm_manage', 'rm_manage_other')");
  }
});

function request(secret: string, body: unknown) {
  return new Request("http://localhost/manage", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
