import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { studioAsset } from "./files.ts";

test("studio files stay inside the build", async () => {
  const root = await mkdtemp(join(tmpdir(), "rainman-studio-"));
  await writeFile(join(root, "index.html"), "<!doctype html>");
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "assets", "app.js"), "console.log(1)");
  assert.equal(studioAsset(root, "/")?.file.endsWith("index.html"), true);
  assert.equal(studioAsset(root, "/projects")?.file.endsWith("index.html"), true);
  assert.equal(studioAsset(root, "/assets/app.js")?.file.endsWith("app.js"), true);
  assert.equal(studioAsset(root, "/assets/missing.js"), null);
  assert.equal(studioAsset(root, "/../package.json"), null);
  await rm(root, { recursive: true });
});
