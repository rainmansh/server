import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projectEnvironment, projectSlugForEnvironment } from "@rain-man/db/internal/environment";
import { loadRainmanEnv } from "./env.ts";

test("env files fill the environment and the shell wins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rainman-env-"));
  await writeFile(
    join(dir, ".env"),
    "RAINMAN_ENVIRONMENT=development\nRAINMAN_PUBLISHABLE_KEY=from-base\nRAINMAN_DATABASE_URL=from-file\n",
  );
  await writeFile(join(dir, ".env.local"), "RAINMAN_SECRET_KEY=from-local\n");
  await writeFile(join(dir, ".env.development"), 'RAINMAN_PUBLISHABLE_KEY="from-dev"\n');
  await writeFile(join(dir, ".env.development.local"), "export RAINMAN_SECRET_KEY=from-dev-local\n");

  const env: NodeJS.ProcessEnv = { RAINMAN_DATABASE_URL: "from-shell" };
  const environment = loadRainmanEnv(dir, env);
  assert.equal(environment, "development");
  assert.equal(env.RAINMAN_DATABASE_URL, "from-shell");
  assert.equal(env.RAINMAN_PUBLISHABLE_KEY, "from-dev");
  assert.equal(env.RAINMAN_SECRET_KEY, "from-dev-local");
});

test("an environment name is required and production is the only bare slug", () => {
  assert.throws(() => projectEnvironment(undefined), /Set environment/);
  assert.equal(projectEnvironment("live"), "live");
  assert.equal(projectSlugForEnvironment("caffeine", "production"), "caffeine");
  assert.equal(projectSlugForEnvironment("caffeine", "live"), "caffeine--live");
  assert.equal(projectSlugForEnvironment("caffeine", "development"), "caffeine--development");
});
