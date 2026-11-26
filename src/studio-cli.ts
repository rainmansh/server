import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const defaultStudioPort = 3333;
export const defaultStudioHost = "127.0.0.1";
export const defaultPullPath = ".rainman/project.json";

export type StudioCommand = "start" | "build" | "serve";
export type RainmanCommand = "init" | "migrate" | "push" | "pull" | "typegen" | "deliver" | StudioCommand;

export type ParsedInvocation =
  | { command: RainmanCommand; port: number; host: string; out: string }
  | { help: true }
  | { error: string };

export function parseStudioInvocation(argv: string[]): ParsedInvocation {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") return { help: true };
  if (
    command !== "init" &&
    command !== "migrate" &&
    command !== "push" &&
    command !== "pull" &&
    command !== "typegen" &&
    command !== "deliver" &&
    command !== "start" &&
    command !== "build" &&
    command !== "serve"
  ) {
    return { error: `Unknown command "${command}".` };
  }
  let port = defaultStudioPort;
  let host = defaultStudioHost;
  let out = defaultPullPath;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--port") {
      const value = rest[index + 1];
      index += 1;
      const parsed = readPort(value);
      if (parsed === undefined) return { error: "--port needs a port from 1 to 65535." };
      port = parsed;
      continue;
    }
    if (arg?.startsWith("--port=")) {
      const parsed = readPort(arg.slice("--port=".length));
      if (parsed === undefined) return { error: "--port needs a port from 1 to 65535." };
      port = parsed;
      continue;
    }
    if (arg === "--host") {
      const value = rest[index + 1];
      index += 1;
      const parsed = readHost(value);
      if (!parsed) return { error: "--host needs a hostname or an address." };
      host = parsed;
      continue;
    }
    if (arg?.startsWith("--host=")) {
      const parsed = readHost(arg.slice("--host=".length));
      if (!parsed) return { error: "--host needs a hostname or an address." };
      host = parsed;
      continue;
    }
    if (arg === "--out") {
      const value = rest[index + 1];
      index += 1;
      if (!value) return { error: "--out needs a file path." };
      out = value;
      continue;
    }
    if (arg?.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) return { error: "--out needs a file path." };
      out = value;
      continue;
    }
    return { error: `Unknown argument "${arg ?? ""}".` };
  }
  return { command, port, host, out };
}

export function packageRoot(moduleUrl = import.meta.url): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  for (let hop = 0; hop < 6; hop += 1) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      const name = (JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string }).name;
      if (name === "@rain-man/server") return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Could not find the Rainman server package.");
}

export function studioDirectory(moduleUrl = import.meta.url, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RAINMAN_STUDIO_DIR?.trim();
  if (override) {
    const dir = resolve(override);
    if (!existsSync(join(dir, "package.json")) && !existsSync(join(dir, "index.html"))) {
      throw new Error(`RAINMAN_STUDIO_DIR does not point at the Rainman studio (${dir}).`);
    }
    return dir;
  }
  const root = packageRoot(moduleUrl);
  const source = resolve(root, "../../apps/studio");
  if (existsSync(join(source, "package.json"))) return source;
  const packaged = join(root, "studio");
  if (existsSync(join(packaged, "index.html"))) return packaged;
  throw new Error(
    "The Rainman studio was not found next to this install. Set RAINMAN_STUDIO_DIR to the studio app.",
  );
}

export function studioClientDir(studioDir: string): string {
  if (existsSync(join(studioDir, "index.html"))) return studioDir;
  return join(studioDir, "dist");
}

export function studioHasSource(studioDir: string): boolean {
  return existsSync(join(studioDir, "package.json")) && existsSync(join(studioDir, "vite.config.ts"));
}

export function viteBinary(studioDir: string): string {
  const bin = join(studioDir, "node_modules/vite/bin/vite.js");
  if (!existsSync(bin)) throw new Error(`Vite was not found in the Rainman studio (${bin}).`);
  return bin;
}

export function studioCommandArgs(command: StudioCommand, port: number): string[] {
  if (command === "build") return ["build"];
  if (command === "serve") return [];
  return ["--port", String(port), "--strictPort"];
}

export function localStudioEnv(
  command: RainmanCommand,
  host: string,
  operator: { name: string; email: string; password: string } | undefined,
): Record<string, string> | undefined {
  if (command !== "start" || !operator) return undefined;
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return undefined;
  return {
    RAINMAN_STUDIO_LOCAL: "1",
    RAINMAN_STUDIO_EMAIL: operator.email,
    RAINMAN_STUDIO_PASSWORD: operator.password,
    RAINMAN_STUDIO_NAME: operator.name,
  };
}

export function studioEnvironment(
  databaseUrl: string,
  base: NodeJS.ProcessEnv,
  environment?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.RAINMAN_SEED_DEMO;
  env.RAINMAN_DATABASE_URL = databaseUrl;
  env.DATABASE_URL = databaseUrl;
  if (environment) env.RAINMAN_STUDIO_ENVIRONMENT = environment;
  return env;
}

export function studioUsage(): string {
  return [
    "Usage:",
    "  rainman init",
    "  rainman migrate",
    "  rainman deliver",
    "  rainman push",
    "  rainman pull [--out .rainman/project.json]",
    "  rainman typegen [--out rainman/RainmanCatalog.swift]",
    "  rainman start [--port 3333]",
    "  rainman build",
    "  rainman serve [--port 3333] [--host 127.0.0.1]",
    "",
    "init writes rainman.config.ts, rainman/catalog.ts, and .env.development with new keys. A Next.js app directory also gets the route. Existing files stay.",
    "migrate applies the Postgres schema.",
    "deliver sends pending access and subscription notices to the callbacks on this config and its plugins, and retries due access webhooks.",
    "push publishes rainman/catalog.ts to the environment row. The app serves the catalog in that file. A later push needs the revision from the last push.",
    "pull writes that environment's published row to a JSON file and writes .rainman/revision. The rainman folder stays the catalog.",
    "typegen writes Swift id enums from the catalog.",
    "start opens the studio against that database (migrates first). The studio is a client. This process is the API.",
    "build writes the client. serve hosts that build and the API on 127.0.0.1. Pass --host 0.0.0.0 to accept connections from outside the machine, and put a proxy in front of that bind.",
  ].join("\n");
}

function readHost(value: string | undefined): string | undefined {
  const host = value?.trim() ?? "";
  if (!host || host.length > 253 || /[\s/]/.test(host) || host.includes("://")) return undefined;
  return host;
}

function readPort(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return port;
}
