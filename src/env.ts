import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Load Rainman env files into `env`. A value already set in the shell stays. Returns the environment name when one was found. */
export function loadRainmanEnv(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  const shell = new Set(Object.keys(env).filter((key) => env[key] !== undefined));
  const assign = (values: Record<string, string>) => {
    for (const [key, value] of Object.entries(values)) {
      if (!shell.has(key)) env[key] = value;
    }
  };
  assign(readEnvFile(resolve(cwd, ".env")));
  assign(readEnvFile(resolve(cwd, ".env.local")));
  const environment = env.RAINMAN_ENVIRONMENT?.trim().toLowerCase() ?? "";
  if (!environment) return "";
  assign(readEnvFile(resolve(cwd, `.env.${environment}`)));
  assign(readEnvFile(resolve(cwd, `.env.${environment}.local`)));
  return environment;
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}
