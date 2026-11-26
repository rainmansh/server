import { projectEnvironment } from "@rain-man/db/internal/environment";
import { projectSchema, type Project } from "@rain-man/schema";
import type { RainmanDatabaseConfig } from "@rain-man/db/adapter";
import type { AccessChanged, RainmanPlugin, SubscriptionChanged } from "./plugin.ts";
import { rainman } from "./rainman.ts";

export type RainmanEnvironment = string;

export type RainmanConfig = {
  catalog: Project;
  /** Column stored on the project row. Omitted means this app owns the database. */
  organizationId?: string;
  publishableKey: string;
  secretKey: string;
  environment?: RainmanEnvironment;
  database: RainmanDatabaseConfig;
  basePath?: string;
  plugins?: RainmanPlugin[];
  /** Runs after an access change is stored. A plugin `accessChanged` runs after this one. */
  accessChanged?: AccessChanged;
  /** Runs when a subscription changes, including when resolved access stays the same. */
  subscriptionChanged?: SubscriptionChanged;
  /** Developer who opens `rainman start` on this machine. `rainman serve` still asks for an account. */
  operator?: {
    name: string;
    email: string;
    password: string;
  };
};

/** The URL migrations and the studio open. An adapter uses `RAINMAN_DATABASE_URL`, then `DATABASE_URL`. */
export function postgresUrl(database: RainmanDatabaseConfig, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if ("url" in database) {
    const url = database.url.trim();
    return url || undefined;
  }
  const fromEnv = (env.RAINMAN_DATABASE_URL ?? env.DATABASE_URL)?.trim();
  return fromEnv || undefined;
}

export function defineConfig(config: RainmanConfig): RainmanConfig & { organizationId: string } {
  const organizationId = config.organizationId?.trim() || "self";
  const publishableKey = config.publishableKey.trim();
  const secretKey = config.secretKey.trim();
  if (!publishableKey || !secretKey) {
    throw new Error("A Rainman config needs a publishable key and a secret key.");
  }
  const environment = projectEnvironment(config.environment);
  const operator = studioOperator(config.operator);
  return {
    ...config,
    catalog: projectSchema.parse(config.catalog),
    organizationId,
    publishableKey,
    secretKey,
    environment,
    ...(operator ? { operator } : {}),
  };
}

function studioOperator(operator: RainmanConfig["operator"]) {
  if (!operator) return undefined;
  const name = operator.name.trim();
  const email = operator.email.trim();
  const password = operator.password;
  if (!name || !email || !password) {
    throw new Error("A studio operator needs a name, an email, and a password.");
  }
  return { name, email, password };
}

export function rainmanFromConfig(config: RainmanConfig) {
  return rainman({
    basePath: config.basePath,
    database: config.database,
    plugins: config.plugins,
    accessChanged: config.accessChanged,
    subscriptionChanged: config.subscriptionChanged,
    catalog: config.catalog,
    publishableKey: config.publishableKey,
  });
}
