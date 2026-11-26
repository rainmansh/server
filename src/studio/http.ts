import { readFile } from "node:fs/promises";
import { database } from "@rain-man/db";
import { drizzleAdapter } from "@rain-man/db/adapters/drizzle";
import {
  getApplication,
  getCustomer,
  getEntitlementGrants,
  getLatestPaywallVersion,
  getProject,
  getStoreConnection,
  listApplications,
  listCustomerEvents,
  listCustomerMembers,
  listCustomerOrganizations,
  listCustomers,
  listEntitlementHolders,
  listEvents,
  listStoreConnections,
  resetCustomer,
  storeSecret,
  campaignStats,
  getAccessWebhook,
} from "@rain-man/db/internal/data";
import { organization } from "../plugins/index.ts";
import { rainman } from "../rainman.ts";
import { accountActions, listAccountSessions } from "./account.ts";
import { migrateStudioAuth, studioAuth } from "./auth.ts";
import { runStudio } from "./context.ts";
import { studioAsset } from "./files.ts";
import { getMetrics } from "./metrics.ts";
import { studioActions } from "./actions.ts";
import { catalogEditMessage } from "./catalog-lock.ts";
import { studioFailure } from "./redirect.ts";
import { requireStudio, startedEnvironment } from "./session.ts";
import { stripeCatalog } from "./stripe.ts";
import { ensureWorkspace, localStudioReady, openLocalSession, seedsDemo } from "./workspace.ts";

const actions = { ...studioActions, ...accountActions };

let sdk: ReturnType<typeof rainman> | null = null;

function studioSdk() {
  sdk ??= rainman({
    basePath: "/api/rainman",
    database: drizzleAdapter(database, { provider: "pg" }),
    plugins: [organization()],
  });
  return sdk;
}

export async function handleStudioRequest(request: Request, staticDir?: string): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";
  const method = request.method;
  try {
    if (path.startsWith("/api/auth") || path.startsWith("/api/rainman") || path.startsWith("/api/studio")) {
      await ensureWorkspace();
    }
    if (path.startsWith("/api/auth")) {
      await migrateStudioAuth();
      return studioAuth().handler(request);
    }
    if (path.startsWith("/api/rainman")) return studioSdk().handler(request);
    if (path.startsWith("/api/studio")) return studioApi(request, path, method);
  } catch (error) {
    return studioFailure(error, method);
  }
  if (!staticDir || method !== "GET" && method !== "HEAD") {
    return Response.json({ error: "Not found." }, { status: 404 });
  }
  const asset = studioAsset(staticDir, url.pathname);
  if (!asset) return Response.json({ error: "Not found." }, { status: 404 });
  const bytes = await readFile(asset.file);
  return new Response(method === "HEAD" ? null : bytes, {
    headers: { "content-type": asset.type },
  });
}

async function studioApi(request: Request, path: string, method: string) {
  if (method === "GET" && path === "/api/studio/meta") {
    return Response.json({
      seedDemo: seedsDemo(),
      local: localStudioReady(),
      startedEnvironment: startedEnvironment(),
    });
  }
  if (method === "POST" && path === "/api/studio/local-session") return openLocalSession(request);
  if (method === "GET" && path === "/api/studio/session") {
    const scope = await runStudio(request.headers, () => requireStudio());
    return Response.json({
      user: {
        id: scope.session.user.id,
        name: scope.session.user.name,
        email: scope.session.user.email,
        image: scope.session.user.image,
      },
      projects: scope.projects,
      startedEnvironment: startedEnvironment(),
    });
  }
  if (method === "GET" && path === "/api/studio/account/sessions") {
    const sessions = await runStudio(request.headers, () => listAccountSessions());
    return Response.json(sessions);
  }
  const actionName = method === "POST" ? actionPath(path) : null;
  if (actionName) {
    const action = actions[actionName as keyof typeof actions];
    if (!action) return Response.json({ error: "Unknown studio action." }, { status: 404 });
    const formData = await request.formData();
    await runStudio(request.headers, () => (action as (formData: FormData) => Promise<void>)(formData));
    return Response.json({ redirect: null });
  }
  const projectMatch = /^\/api\/studio\/projects\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (!projectMatch) return Response.json({ error: "Not found." }, { status: 404 });
  const projectId = decodeURIComponent(projectMatch[1] ?? "");
  const rest = projectMatch[2] ?? "";
  return runStudio(request.headers, () => projectRequest(request, method, projectId, rest));
}

function actionPath(path: string) {
  const match = /^\/api\/studio\/actions\/([^/]+)$/.exec(path);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

async function projectRequest(request: Request, method: string, projectId: string, rest: string) {
  await requireStudio(projectId);
  if (method === "GET" && rest === "") return Response.json(await getProject(projectId));
  if (method === "GET" && rest === "metrics") {
    const project = await getProject(projectId);
    return Response.json(await getMetrics(projectId, project.paywalls.map((paywall) => paywall.id)));
  }
  if (method === "GET" && rest === "customers") return Response.json(await listCustomers(projectId));
  if (method === "GET" && rest === "applications") return Response.json(await listApplications(projectId));
  if (method === "GET" && rest === "events") return Response.json(await listEvents(projectId, 40));
  if (method === "GET" && rest === "campaign-stats") return Response.json(await campaignStats(projectId));
  if (method === "GET" && rest === "stores") return Response.json(await listStoreConnections(projectId));
  if (method === "GET" && rest === "webhook") return Response.json(await getAccessWebhook(projectId));
  const customer = /^customers\/([^/]+)$/.exec(rest);
  if (method === "GET" && customer?.[1]) {
    const userId = decodeURIComponent(customer[1]);
    const [project, grants, profile, events] = await Promise.all([
      getProject(projectId),
      getEntitlementGrants(projectId, userId),
      getCustomer(projectId, userId, { history: true }),
      listCustomerEvents(projectId, userId),
    ]);
    const members = profile?.kind === "organization" ? await listCustomerMembers(projectId, userId) : [];
    const organizations = profile?.kind === "organization" ? [] : await listCustomerOrganizations(projectId, userId);
    return Response.json({ project, grants, customer: profile, events, members, organizations });
  }
  const application = /^applications\/([^/]+)$/.exec(rest);
  if (method === "GET" && application?.[1]) {
    return Response.json(await getApplication(projectId, decodeURIComponent(application[1])));
  }
  const holders = /^entitlements\/([^/]+)\/holders$/.exec(rest);
  if (method === "GET" && holders?.[1]) {
    return Response.json(await listEntitlementHolders(projectId, decodeURIComponent(holders[1])));
  }
  const version = /^paywalls\/([^/]+)\/version$/.exec(rest);
  if (method === "GET" && version?.[1]) {
    return Response.json(await getLatestPaywallVersion(projectId, decodeURIComponent(version[1])));
  }
  const store = /^stores\/([^/]+)$/.exec(rest);
  if (method === "GET" && store?.[1]) {
    const provider = decodeURIComponent(store[1]);
    const connection = await getStoreConnection(projectId, provider);
    if (provider !== "stripe" || !connection) return Response.json({ connection, catalog: [], catalogError: "" });
    const secret = await storeSecret(projectId, "stripe");
    if (!secret) return Response.json({ connection, catalog: [], catalogError: "" });
    try {
      return Response.json({ connection, catalog: await stripeCatalog(secret), catalogError: "" });
    } catch (error) {
      const catalogError = error instanceof Error ? error.message : "Could not read this Stripe account.";
      return Response.json({ connection, catalog: [], catalogError });
    }
  }
  if (method === "POST" && rest === "paywalls") {
    return Response.json({ error: catalogEditMessage }, { status: 409 });
  }
  const paywallUpdate = /^paywalls\/([^/]+)$/.exec(rest);
  if (method === "PATCH" && paywallUpdate?.[1]) {
    const id = decodeURIComponent(paywallUpdate[1]);
    const body = (await request.json()) as { html?: string };
    if (body.html !== undefined) return Response.json({ error: catalogEditMessage }, { status: 409 });
    const project = await getProject(projectId);
    const paywall = project.paywalls.find((item) => item.id === id);
    if (!paywall) return Response.json({ error: "Unknown paywall." }, { status: 404 });
    return Response.json({ paywall });
  }
  if (method === "POST" && rest === "customers/reset") {
    const body = (await request.json()) as { customerId?: string };
    const customerId = body.customerId?.trim() ?? "";
    if (!customerId) return Response.json({ error: "A customer id is required." }, { status: 400 });
    await resetCustomer(projectId, customerId);
    return Response.json({ entitlements: [] });
  }
  return Response.json({ error: "Not found." }, { status: 404 });
}
