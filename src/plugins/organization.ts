import {
  addCustomerMember,
  adoptCustomerPlan,
  clearCustomerMembers,
  createCustomerOrganization,
  reconcileCustomerMembers,
  renameCustomerOrganization,
  CustomerAccessError,
  memberAccess,
  removeCustomerMember,
  resolveSdkProject,
  resolveServerProject,
} from "@rain-man/db/internal/data";
import { createEndpoint, type RainmanContext, type RainmanPlugin } from "../plugin.ts";
import { bearer, optionalId, readJson, serverProject } from "../request.ts";

/**
 * The billing list for one customer whose members share its plan.
 * The app owns every other relationship and sends only this list.
 */

/**
 * The billing list for one customer whose members share its plan.
 * The app owns every other relationship and sends only this list.
 */

async function secretRoute(
  request: Request,
  run: (projectId: string, body: Record<string, unknown>) => Promise<unknown>,
  fallback: string,
) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  try {
    return Response.json(await run(project.id, body));
  } catch (error) {
    const message = error instanceof Error ? error.message : fallback;
    return Response.json({ error: message }, { status: 400 });
  }
}

function createOrganization(request: Request) {
  return secretRoute(
    request,
    (projectId, body) => {
      const ownerId = body.ownerId;
      if (ownerId == null || (typeof ownerId === "string" && !ownerId.trim())) {
        return renameCustomerOrganization(projectId, String(body.id ?? ""), String(body.name ?? ""));
      }
      return createCustomerOrganization(projectId, {
        id: String(body.id ?? ""),
        name: String(body.name ?? ""),
        ownerId: String(ownerId),
      });
    },
    "Could not create that organization.",
  );
}

function addOrganizationMember(request: Request) {
  return secretRoute(
    request,
    (projectId, body) =>
      addCustomerMember(projectId, String(body.organizationId ?? ""), String(body.userId ?? ""), String(body.role ?? "")),
    "Could not add that member.",
  );
}

function adoptOrganizationPlan(request: Request) {
  return secretRoute(
    request,
    async (projectId, body) => {
      await adoptCustomerPlan(projectId, String(body.organizationId ?? ""), String(body.userId ?? ""));
      return { ok: true };
    },
    "Could not move that plan.",
  );
}

function clearOrganizationMembers(request: Request) {
  return secretRoute(
    request,
    async (projectId, body) => {
      await clearCustomerMembers(projectId, String(body.organizationId ?? ""));
      return { ok: true };
    },
    "Could not clear that organization.",
  );
}

function reconcileOrganizationMembers(request: Request) {
  return secretRoute(
    request,
    async (projectId, body) => {
      if (!Array.isArray(body.members)) throw new Error("Expected a member list.");
      const members = body.members.map((entry) => {
        const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
        return { userId: String(record.userId ?? ""), role: String(record.role ?? "") };
      });
      const roster = await reconcileCustomerMembers(projectId, String(body.organizationId ?? ""), members);
      return { members: roster };
    },
    "Could not reconcile those members.",
  );
}

function removeOrganizationMember(request: Request) {
  return secretRoute(
    request,
    async (projectId, body) => {
      await removeCustomerMember(projectId, String(body.organizationId ?? ""), String(body.userId ?? ""));
      return { ok: true };
    },
    "Could not remove that member.",
  );
}

async function organizationAccess(context: RainmanContext) {
  const organizationId = optionalId(context.body?.organizationId);
  if (!organizationId || organizationId === "invalid") return;
  const userId = String(context.body?.userId ?? "").trim();
  if (!userId) return;
  const token = bearer(context.request);
  const secretProject = token ? await resolveServerProject(token) : null;
  if (token && !secretProject) return;
  const resolved = secretProject
    ? { project: secretProject }
    : await resolveSdkProject(context.request.headers.get("x-rainman-key"));
  if (!resolved) return;
  try {
    const reading = await memberAccess(resolved.project.id, userId, organizationId);
    return { context: { accessReading: reading } };
  } catch (error) {
    if (error instanceof CustomerAccessError) {
      return { response: Response.json({ error: error.message }, { status: error.status }) };
    }
    throw error;
  }
}

export function organization(): RainmanPlugin {
  return {
    id: "organization",
    endpoints: {
      createOrganization: createEndpoint("/organizations", { method: "POST" }, (ctx) => createOrganization(ctx.request)),
      addMember: createEndpoint("/organizations/members", { method: "POST" }, (ctx) => addOrganizationMember(ctx.request)),
      reconcileMembers: createEndpoint("/organizations/members/reconcile", { method: "POST" }, (ctx) =>
        reconcileOrganizationMembers(ctx.request),
      ),
      removeMember: createEndpoint("/organizations/members/remove", { method: "POST" }, (ctx) =>
        removeOrganizationMember(ctx.request),
      ),
      clearMembers: createEndpoint("/organizations/members/clear", { method: "POST" }, (ctx) =>
        clearOrganizationMembers(ctx.request),
      ),
      adoptPlan: createEndpoint("/organizations/adopt", { method: "POST" }, (ctx) => adoptOrganizationPlan(ctx.request)),
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/access" || ctx.path === "/register",
          handler: organizationAccess,
        },
      ],
    },
  };
}
