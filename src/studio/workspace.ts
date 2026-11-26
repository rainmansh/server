import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { ensureProject } from "@rain-man/db/internal/data";
import type { Project } from "@rain-man/schema";
import { isAPIError } from "better-auth/api";
import { migrateStudioAuth, studioAuth } from "./auth.ts";

export const demoAccount = {
  email: "dev@rainman.dev",
  password: "rainman-dev",
  name: "Dev",
};

const demoProjectKey = "rm_dev_demo";
const demoSecretKey = "rm_secret_dev_demo";

let pending: Promise<void> | null = null;

export function seedsDemo(env: NodeJS.ProcessEnv = process.env) {
  return env.RAINMAN_SEED_DEMO === "1" && Boolean(env.RAINMAN_DEMO_CATALOG?.trim());
}

export function localStudioReady(env: NodeJS.ProcessEnv = process.env) {
  return env.RAINMAN_STUDIO_LOCAL === "1" && Boolean(env.RAINMAN_STUDIO_EMAIL?.trim()) && Boolean(env.RAINMAN_STUDIO_PASSWORD);
}

export async function openLocalSession(request: Request) {
  if (!localStudioReady()) return Response.json({ error: "Sign in." }, { status: 401 });
  const host = new URL(request.url).hostname;
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
    return Response.json({ error: "Sign in." }, { status: 401 });
  }
  const email = process.env.RAINMAN_STUDIO_EMAIL?.trim() ?? "";
  const password = process.env.RAINMAN_STUDIO_PASSWORD ?? "";
  const name = process.env.RAINMAN_STUDIO_NAME?.trim() || "Developer";
  await migrateStudioAuth();
  try {
    await studioAuth().api.signUpEmail({
      body: { email, password, name },
    });
  } catch (error) {
    if (!isAPIError(error) || error.body?.code !== "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL") throw error;
  }
  const headers = new Headers();
  const origin = request.headers.get("origin");
  if (origin) headers.set("origin", origin);
  headers.set("content-type", "application/json");
  return studioAuth().handler(
    new Request(new URL("/api/auth/sign-in/email", request.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ email, password }),
    }),
  );
}

export function ensureWorkspace() {
  if (!seedsDemo()) return Promise.resolve();
  pending ??= seed().catch((error: unknown) => {
    pending = null;
    throw error;
  });
  return pending;
}

async function seed() {
  await migrateStudioAuth();
  try {
    await studioAuth().api.signUpEmail({
      body: {
        email: demoAccount.email,
        password: demoAccount.password,
        name: demoAccount.name,
      },
    });
  } catch (error) {
    if (!isAPIError(error) || error.body?.code !== "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL") throw error;
  }
  const catalogPath = process.env.RAINMAN_DEMO_CATALOG?.trim();
  if (!catalogPath) return;
  const loaded = (await import(pathToFileURL(resolve(catalogPath)).href)) as { project?: Project };
  if (!loaded.project) throw new Error("RAINMAN_DEMO_CATALOG needs to export project.");
  await ensureProject("self", {
    project: loaded.project,
    publicKey: demoProjectKey,
    secretKey: demoSecretKey,
  });
}
