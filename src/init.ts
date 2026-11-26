import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export type RainmanKeys = {
  publishableKey: string;
  secretKey: string;
};

export type InitResult = {
  ok: boolean;
  lines: string[];
};

const routeName = "api/rainman/[[...all]]/route.ts";

export function catalogSlug(directoryName: string): string {
  const cleaned = directoryName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  return cleaned || "app";
}

export function rainmanKeys(): RainmanKeys {
  return {
    publishableKey: `rm_${randomBytes(24).toString("base64url")}`,
    secretKey: `rm_secret_${randomBytes(24).toString("base64url")}`,
  };
}

export async function initRainman(cwd: string, keys: RainmanKeys = rainmanKeys()): Promise<InitResult> {
  const configPath = join(cwd, "rainman.config.ts");
  const catalogPath = join(cwd, "rainman/catalog.ts");
  if (existsSync(configPath) || existsSync(catalogPath)) {
    return { ok: false, lines: ["rainman.config.ts is already here. rainman init leaves an existing catalog in place."] };
  }

  const slug = catalogSlug(basename(cwd));
  const name = basename(cwd).trim() || "App";
  await mkdir(join(cwd, "rainman"), { recursive: true });
  await writeFile(catalogPath, catalogSource(slug, name));
  await writeFile(configPath, configSource());

  const lines = ["Created rainman/catalog.ts", "Created rainman.config.ts"];
  lines.push(...(await writeEnv(cwd, keys)));

  const route = await writeNextRoute(cwd);
  if (route.status === "wrote") lines.push(`Created ${route.path}`);
  if (route.status === "skipped") {
    lines.push("Mount rainmanFromConfig(config) on the route that matches basePath /api/rainman.");
  }
  if (await ignoreRainman(cwd)) lines.push("Added .rainman/ to .gitignore");

  lines.push(
    "",
    "Set RAINMAN_DATABASE_URL, then run rainman migrate and rainman push.",
    "The app that shows paywalls sends NEXT_PUBLIC_RAINMAN_PUBLISHABLE_KEY. Server calls use RAINMAN_SECRET_KEY.",
    "Edit rainman/catalog.ts. The app serves that file. rainman push publishes it. rainman typegen writes Swift ids.",
  );
  return { ok: true, lines };
}

function catalogSource(slug: string, name: string) {
  return `import { defineProject } from "@rain-man/schema";

export const project = defineProject({
  id: ${JSON.stringify(slug)},
  name: ${JSON.stringify(name)},
});
`;
}

function configSource() {
  return `import { defineConfig } from "@rain-man/server";
import { project } from "./rainman/catalog";

const url = process.env.RAINMAN_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("RAINMAN_DATABASE_URL is not set");

export default defineConfig({
  catalog: project,
  environment: process.env.RAINMAN_ENVIRONMENT,
  publishableKey: process.env.RAINMAN_PUBLISHABLE_KEY!,
  secretKey: process.env.RAINMAN_SECRET_KEY!,
  basePath: "/api/rainman",
  database: { provider: "pg", url },
});
`;
}

function routeSource(depth: number) {
  const config = `${"../".repeat(depth)}rainman.config`;
  return `import config from ${JSON.stringify(config)};
import { rainmanFromConfig, toNextJsHandler } from "@rain-man/server";

export const { GET, POST } = toNextJsHandler(rainmanFromConfig(config));
`;
}

async function writeEnv(cwd: string, keys: RainmanKeys) {
  const lines: string[] = [];
  const environmentFile = join(cwd, ".env");
  const hadEnvironment = existsSync(environmentFile);
  const environment = await appendEnv(environmentFile, { RAINMAN_ENVIRONMENT: "development" });
  if (environment.length > 0) lines.push(hadEnvironment ? "Added RAINMAN_ENVIRONMENT to .env" : "Created .env");
  const development = await appendEnv(join(cwd, ".env.development"), {
    RAINMAN_PUBLISHABLE_KEY: keys.publishableKey,
    RAINMAN_SECRET_KEY: keys.secretKey,
    NEXT_PUBLIC_RAINMAN_PUBLISHABLE_KEY: keys.publishableKey,
  });
  if (development.length > 0) lines.push("Wrote keys to .env.development");
  return lines;
}

async function appendEnv(path: string, entries: Record<string, string>) {
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const present = definedKeys(current);
  const missing = Object.entries(entries).filter(([key]) => !present.has(key));
  if (missing.length === 0) return [];
  const block = missing.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n");
  const prefix = current.length === 0 || current.endsWith("\n") ? "" : "\n";
  await writeFile(path, `${current}${prefix}${block}\n`);
  return missing.map(([key]) => key);
}

function definedKeys(text: string) {
  const keys = new Set<string>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eq = body.indexOf("=");
    if (eq > 0) keys.add(body.slice(0, eq).trim());
  }
  return keys;
}

async function writeNextRoute(cwd: string): Promise<{ status: "wrote"; path: string } | { status: "present" } | { status: "skipped" }> {
  if (!usesNext(cwd)) return { status: "skipped" };
  const roots = [
    { dir: join(cwd, "app"), label: "app", depth: 4 },
    { dir: join(cwd, "src/app"), label: "src/app", depth: 5 },
  ];
  const root = roots.find((item) => existsSync(item.dir));
  if (!root) return { status: "skipped" };
  const file = join(root.dir, routeName);
  if (existsSync(file)) return { status: "present" };
  await mkdir(join(root.dir, "api/rainman/[[...all]]"), { recursive: true });
  await writeFile(file, routeSource(root.depth));
  return { status: "wrote", path: join(root.label, routeName) };
}

function usesNext(cwd: string) {
  if (["next.config.ts", "next.config.mjs", "next.config.js"].some((name) => existsSync(join(cwd, name)))) return true;
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(pkg.dependencies?.next || pkg.devDependencies?.next);
  } catch {
    return false;
  }
}

async function ignoreRainman(cwd: string) {
  const file = join(cwd, ".gitignore");
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  if (text.split("\n").some((line) => line.trim() === ".rainman" || line.trim() === ".rainman/")) return false;
  const prefix = text.endsWith("\n") || text.length === 0 ? "" : "\n";
  await writeFile(file, `${text}${prefix}.rainman/\n`);
  return true;
}
