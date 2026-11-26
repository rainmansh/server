import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineProject } from "@rain-man/schema";
import { defineConfig, postgresUrl } from "./config.ts";
import { catalogSlug, initRainman } from "./init.ts";

const keys = { publishableKey: "rm_test_key", secretKey: "rm_secret_test_key" };

test("a directory name becomes a catalog id", () => {
  assert.equal(catalogSlug("acme"), "acme");
  assert.equal(catalogSlug("My App"), "my_app");
  assert.equal(catalogSlug("123app"), "app");
  assert.equal(catalogSlug("---"), "app");
});

test("defineConfig owns the database when no organization id is set", () => {
  const config = defineConfig({
    catalog: defineProject({ id: "app", name: "App" }),
    publishableKey: " rm_test ",
    secretKey: " rm_secret ",
    environment: "development",
    database: { provider: "pg", url: "postgres://localhost/db" },
  });
  assert.equal(config.organizationId, "self");
  assert.equal(config.publishableKey, "rm_test");
  const named = defineConfig({
    catalog: defineProject({ id: "app", name: "App" }),
    organizationId: "acme",
    publishableKey: "rm_test",
    secretKey: "rm_secret",
    environment: "development",
    database: { provider: "pg", url: "postgres://localhost/db" },
  });
  assert.equal(named.organizationId, "acme");
});

test("migrate and the studio take the connection URL, then the environment", () => {
  assert.equal(postgresUrl({ provider: "pg", url: " postgres://localhost/db " }, {}), "postgres://localhost/db");
  assert.equal(
    postgresUrl({ provider: "pg", url: "postgres://localhost/db" }, { RAINMAN_DATABASE_URL: "postgres://other" }),
    "postgres://localhost/db",
  );
  const adapter = { database: {} } as Parameters<typeof postgresUrl>[0];
  assert.equal(postgresUrl(adapter, { RAINMAN_DATABASE_URL: "postgres://localhost/app" }), "postgres://localhost/app");
  assert.equal(postgresUrl(adapter, { DATABASE_URL: "postgres://localhost/fallback" }), "postgres://localhost/fallback");
  assert.equal(postgresUrl(adapter, {}), undefined);
});

test("init writes one catalog, the config, keys, and a Next route", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rainman-init-"));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ dependencies: { next: "16.0.0" } }));
  await writeFile(join(cwd, ".gitignore"), "node_modules\n");
  await mkdir(join(cwd, "app"));
  const created = await initRainman(cwd, keys);
  assert.equal(created.ok, true);
  const catalog = await readFile(join(cwd, "rainman/catalog.ts"), "utf8");
  assert.match(catalog, /defineProject/);
  const config = await readFile(join(cwd, "rainman.config.ts"), "utf8");
  assert.match(config, /defineConfig/);
  assert.doesNotMatch(config, /organizationId/);
  const env = await readFile(join(cwd, ".env"), "utf8");
  assert.match(env, /RAINMAN_ENVIRONMENT="development"/);
  const development = await readFile(join(cwd, ".env.development"), "utf8");
  assert.match(development, /RAINMAN_PUBLISHABLE_KEY="rm_test_key"/);
  assert.match(development, /NEXT_PUBLIC_RAINMAN_PUBLISHABLE_KEY="rm_test_key"/);
  assert.match(development, /RAINMAN_SECRET_KEY="rm_secret_test_key"/);
  const route = await readFile(join(cwd, "app/api/rainman/[[...all]]/route.ts"), "utf8");
  assert.match(route, /rainmanFromConfig/);
  const ignore = await readFile(join(cwd, ".gitignore"), "utf8");
  assert.match(ignore, /\.rainman\//);
  const again = await initRainman(cwd, keys);
  assert.equal(again.ok, false);
});

test("init leaves an existing env file and skips a route that is already there", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rainman-init-keep-"));
  await writeFile(join(cwd, "next.config.ts"), "export default {};\n");
  await writeFile(join(cwd, ".env"), "RAINMAN_ENVIRONMENT=production\nOTHER=1\n");
  await mkdir(join(cwd, "app/api/rainman/[[...all]]"), { recursive: true });
  const routePath = join(cwd, "app/api/rainman/[[...all]]/route.ts");
  await writeFile(routePath, "export const existing = true;\n");
  const created = await initRainman(cwd, keys);
  assert.equal(created.ok, true);
  const env = await readFile(join(cwd, ".env"), "utf8");
  assert.match(env, /RAINMAN_ENVIRONMENT=production/);
  assert.doesNotMatch(env, /development/);
  const route = await readFile(routePath, "utf8");
  assert.match(route, /existing/);
  assert.equal(created.lines.some((line) => line.startsWith("Created app/")), false);
});
