import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  studioDirectory,
  localStudioEnv,
  studioEnvironment,
  defaultStudioPort,
  defaultStudioHost,
  defaultPullPath,
  viteBinary,
  studioCommandArgs,
  parseStudioInvocation,
} from "./studio-cli.ts";

test("migrate push pull and start parse", () => {
  assert.deepEqual(parseStudioInvocation(["init"]), {
    command: "init",
    port: defaultStudioPort,
    host: defaultStudioHost,
    out: defaultPullPath,
  });
  assert.deepEqual(parseStudioInvocation(["deliver"]), {
    command: "deliver",
    port: defaultStudioPort,
    host: defaultStudioHost,
    out: defaultPullPath,
  });
  assert.deepEqual(parseStudioInvocation(["migrate"]), {
    command: "migrate",
    port: defaultStudioPort,
    host: defaultStudioHost,
    out: defaultPullPath,
  });
  assert.deepEqual(parseStudioInvocation(["push"]), {
    command: "push",
    port: defaultStudioPort,
    host: defaultStudioHost,
    out: defaultPullPath,
  });
  assert.deepEqual(parseStudioInvocation(["pull", "--out", "catalog.json"]), {
    command: "pull",
    port: defaultStudioPort,
    host: defaultStudioHost,
    out: "catalog.json",
  });
  assert.deepEqual(parseStudioInvocation(["start"]), {
    command: "start",
    port: defaultStudioPort,
    host: defaultStudioHost,
    out: defaultPullPath,
  });
});

test("port flags override the default", () => {
  assert.deepEqual(parseStudioInvocation(["serve", "--port", "4000"]), {
    command: "serve",
    port: 4000,
    host: defaultStudioHost,
    out: defaultPullPath,
  });
  assert.deepEqual(parseStudioInvocation(["serve", "--host", "0.0.0.0"]), {
    command: "serve",
    port: defaultStudioPort,
    host: "0.0.0.0",
    out: defaultPullPath,
  });
  assert.deepEqual(parseStudioInvocation(["start", "--port=4444"]), {
    command: "start",
    port: 4444,
    host: defaultStudioHost,
    out: defaultPullPath,
  });
});

test("unknown commands and ports fail", () => {
  const command = parseStudioInvocation(["deploy"]);
  assert.equal("error" in command, true);
  const port = parseStudioInvocation(["start", "--port", "0"]);
  assert.equal("error" in port, true);
  const host = parseStudioInvocation(["serve", "--host", "http://public"]);
  assert.equal("error" in host, true);
});

test("studio env opens the config database without a demo seed", () => {
  const env = studioEnvironment(
    "postgresql://rainman:rainman@127.0.0.1:5432/app",
    {
      RAINMAN_SEED_DEMO: "1",
      RAINMAN_DATABASE_URL: "postgresql://other",
      PATH: "/usr/bin",
    },
    "development",
  );
  assert.equal(env.RAINMAN_DATABASE_URL, "postgresql://rainman:rainman@127.0.0.1:5432/app");
  assert.equal(env.DATABASE_URL, "postgresql://rainman:rainman@127.0.0.1:5432/app");
  assert.equal(env.RAINMAN_SEED_DEMO, undefined);
  assert.equal(env.RAINMAN_STUDIO_ENVIRONMENT, "development");
  assert.equal(env.BETTER_AUTH_URL, undefined);
  assert.equal(env.PATH, "/usr/bin");
});

test("serve keeps a public auth url", () => {
  const env = studioEnvironment("postgresql://db", {
    BETTER_AUTH_URL: "https://studio.example.com",
  });
  assert.equal(env.BETTER_AUTH_URL, "https://studio.example.com");
});

test("build does not invent an auth url", () => {
  const env = studioEnvironment("postgresql://db", {});
  assert.equal(env.BETTER_AUTH_URL, undefined);
  assert.deepEqual(studioCommandArgs("build", 3333), ["build"]);
  assert.deepEqual(studioCommandArgs("start", 3333), ["--port", "3333", "--strictPort"]);
  assert.deepEqual(studioCommandArgs("serve", 4000), []);
});

test("a local studio signs in as the config operator", () => {
  const operator = { name: "Ada", email: "ada@example.com", password: "secret" };
  assert.equal(localStudioEnv("serve", "127.0.0.1", operator), undefined);
  assert.equal(localStudioEnv("start", "0.0.0.0", operator), undefined);
  assert.deepEqual(localStudioEnv("start", "127.0.0.1", operator), {
    RAINMAN_STUDIO_LOCAL: "1",
    RAINMAN_STUDIO_EMAIL: "ada@example.com",
    RAINMAN_STUDIO_PASSWORD: "secret",
    RAINMAN_STUDIO_NAME: "Ada",
  });
});

test("the studio app sits next to this package", () => {
  const dir = studioDirectory();
  const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as { name?: string };
  assert.equal(pkg.name, "@rain-man/studio");
  assert.equal(viteBinary(dir).endsWith("vite/bin/vite.js"), true);
});
