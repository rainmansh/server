#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { postgresUrl, type RainmanConfig } from "./config.ts";
import { loadRainmanEnv } from "./env.ts";
import {
  defaultPullPath,
  studioDirectory,
  studioEnvironment,
  studioUsage,
  studioClientDir,
  studioHasSource,
  viteBinary,
  studioCommandArgs,
  localStudioEnv,
  parseStudioInvocation,
  type StudioCommand,
} from "./studio-cli.ts";

const parsed = parseStudioInvocation(process.argv.slice(2));
if ("help" in parsed) {
  console.log(studioUsage());
  process.exit(process.argv.length > 2 ? 0 : 1);
}
if ("error" in parsed) {
  console.error(parsed.error);
  console.error(studioUsage());
  process.exit(1);
}

loadRainmanEnv();

if (parsed.command === "init") {
  const { initRainman } = await import("./init.ts");
  const result = await initRainman(process.cwd());
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}

const config = await loadConfig();
const url = postgresUrl(config.database);
if (url) process.env.RAINMAN_DATABASE_URL = url;

if (parsed.command === "typegen") {
  const { emitSwiftCatalog } = await import("./typegen.ts");
  const relative = parsed.out === defaultPullPath ? "rainman/RainmanCatalog.swift" : parsed.out;
  const out = resolve(process.cwd(), relative);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, emitSwiftCatalog(config.catalog));
  console.log(`Wrote ${relative}.`);
  process.exit(0);
}

if (parsed.command === "deliver") {
  const { rainmanFromConfig } = await import("./config.ts");
  const delivered = await rainmanFromConfig(config).deliver();
  console.log(delivered === 1 ? "Delivered 1 notice." : `Delivered ${delivered} notices.`);
  const { closeDatabase } = await import("@rain-man/db");
  await closeDatabase();
  process.exit(0);
}

if (parsed.command === "migrate") {
  const { migrateCatalogDatabase } = await import("./migrate.ts");
  await migrateCatalogDatabase(config);
  console.log("Migrated.");
  process.exit(0);
}

if (parsed.command === "push") {
  const { pushCatalog } = await import("./push.ts");
  const result = await pushCatalog(config, readRevision());
  await writeRevision(result.revision);
  console.log(
    result.created
      ? `Created the ${result.environment} project ${result.slug}.`
      : `Updated the ${result.environment} project ${result.slug}.`,
  );
  const { closeDatabase } = await import("@rain-man/db");
  await closeDatabase();
  process.exit(0);
}

if (parsed.command === "pull") {
  const { pullCatalog } = await import("./pull.ts");
  const pulled = await pullCatalog(config);
  const out = resolve(process.cwd(), parsed.out);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(pulled.project, null, 2)}\n`);
  await writeRevision(pulled.revision);
  console.log(
    `Wrote ${parsed.out} from the ${config.environment} project. rainman/catalog.ts is unchanged. The app serves that file.`,
  );
  process.exit(0);
}

if (parsed.command === "start" || parsed.command === "serve") {
  if (!url) {
    console.error("rainman " + parsed.command + " needs a Postgres URL. Set database: { provider: \"pg\", url }, or set RAINMAN_DATABASE_URL.");
    process.exit(1);
  }
  const { migrateCatalogDatabase } = await import("./migrate.ts");
  await migrateCatalogDatabase(config);
}

const localOperator = localStudioEnv(parsed.command, parsed.host, config.operator);
if (localOperator) Object.assign(process.env, localOperator);

await runStudio(parsed.command, parsed.port, parsed.host, url ?? "", config.environment);

function readRevision() {
  const file = resolve(process.cwd(), ".rainman/revision");
  if (!existsSync(file)) return undefined;
  const parsed = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function writeRevision(revision: number) {
  const file = resolve(process.cwd(), ".rainman/revision");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${revision}\n`);
}

async function loadConfig(): Promise<RainmanConfig> {
  const file = resolve(process.cwd(), "rainman.config.ts");
  let loaded: { default?: RainmanConfig };
  try {
    loaded = (await import(pathToFileURL(file).href)) as { default?: RainmanConfig };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND";
    console.error(missing ? "Add rainman.config.ts in the app that owns the database." : error);
    process.exit(1);
  }
  const config = loaded.default;
  if (!config?.catalog || !config.database || (!("url" in config.database) && !("database" in config.database))) {
    console.error("rainman.config.ts needs a default export from defineConfig(). database is { provider: \"pg\", url } or an adapter.");
    process.exit(1);
  }
  return config;
}

async function runStudio(
  command: StudioCommand,
  port: number,
  host: string,
  databaseUrl: string,
  environment: string | undefined,
) {
  let dir: string;
  try {
    dir = studioDirectory();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const source = studioHasSource(dir);
  const env = studioEnvironment(databaseUrl, process.env, environment);
  applyEnv(env);
  if (command === "build") {
    if (!source) {
      console.error("rainman build needs the studio source. Set RAINMAN_STUDIO_DIR to the studio app.");
      process.exit(1);
    }
    console.log("Building the Rainman studio.");
    process.exit(await spawnVite(viteBinary(dir), studioCommandArgs(command, port), dir, env));
  }
  try {
    const { migrateStudioAuth, studioAuth } = await import("./studio/auth.ts");
    studioAuth();
    await migrateStudioAuth();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const { listenStudio } = await import("./studio/host.ts");
  if (command === "serve" || (command === "start" && !source)) {
    const dist = studioClientDir(dir);
    if (!existsSync(join(dist, "index.html"))) {
      console.error("Build the studio with rainman build before serve.");
      process.exit(1);
    }
    try {
      await listenStudio(port, dist, host);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
    const where = host === "0.0.0.0" || host === "::" ? `port ${port} on ${host}` : `http://${host}:${port}`;
    console.log(`Rainman studio\n${where}`);
    return;
  }
  let apiPort = 0;
  try {
    const api = await listenStudio(0, undefined, "127.0.0.1");
    apiPort = api.port;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  console.log(`Rainman studio\nhttp://localhost:${port}`);
  const code = await spawnVite(viteBinary(dir), studioCommandArgs(command, port), dir, {
    ...env,
    RAINMAN_API_PORT: String(apiPort),
  });
  process.exit(code);
}

function applyEnv(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env)) {
    if (!(key in env)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function spawnVite(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd, env, stdio: "inherit" });
    child.on("error", (error) => {
      console.error(error.message);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}
