import { database } from "@rain-man/db";
import { migrateStudioAuth as migrateAuthSchema, studioAuthSchema } from "@rain-man/db/internal/studio-auth";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

export const authCookiePrefix = "rainman";

function requiredEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

let cached: ReturnType<typeof createAuth> | null = null;

function createAuth() {
  return betterAuth({
    appName: "Rainman",
    baseURL: requiredEnv("BETTER_AUTH_URL"),
    secret: requiredEnv("BETTER_AUTH_SECRET"),
    database: drizzleAdapter(database, {
      provider: "pg",
      schema: studioAuthSchema,
    }),
    emailAndPassword: {
      enabled: true,
    },
    advanced: {
      cookiePrefix: authCookiePrefix,
    },
  });
}

/** Operator login lives in schema `auth`. Rainman migrate does not create it. */
export function migrateStudioAuth() {
  return migrateAuthSchema();
}

export function studioAuth() {
  if (cached) return cached;
  const created = createAuth();
  cached = created;
  return created;
}
