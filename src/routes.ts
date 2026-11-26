import { purchasables, storeForPlatform, type Platform, type Scalar } from "@rain-man/schema";
import { evaluatePlacement } from "@rain-man/placement";
import {
  assertBillingMember,
  clientEventTypes,
  completePurchase,
  createAccessPass,
  createAssignment,
  CustomerAccessError,
  customerAccess,
  endCustomerPrice,
  getActiveEntitlements,
  getCustomer,
  getProject,
  latestPaywallAssignment,
  grantManualEntitlement,
  identifyCustomer,
  applyStoreSignal,
  recordBillingRecovery,
  recordClientEvent,
  rememberCustomer,
  resolveCustomerId,
  resolveSdkProject,
  resolveServerProject,
  revokeCustomerGrant,
  holdCustomer,
  listAccessChanges,
  releaseCustomer,
  setAccessWebhook,
  updateSubscriptionStatus,
  upsertCustomerSubscription,
  type BillingRecoveryInput,
  type ClientEventType,
} from "@rain-man/db/internal/data";
import type { AccessReading } from "./plugin.ts";
import type { DeviceStoreId } from "./plugin.ts";
import { bearer, optionalId, readJson, serverProject } from "./request.ts";

const platforms = new Set<Platform>(["web", "ios", "android"]);

function attributesFrom(value: unknown): Record<string, Scalar> {
  if (!value || typeof value !== "object") return {};
  const attributes: Record<string, Scalar> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      attributes[key] = item;
    }
  }
  return attributes;
}

export async function register(request: Request, deviceStores?: readonly DeviceStoreId[], preset?: AccessReading) {
  const resolved = await resolveSdkProject(request.headers.get("x-rainman-key"));
  if (!resolved) return Response.json({ error: "Unknown project key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  const rejected = rejectedOrganization(body.organizationId, preset);
  if (rejected) return rejected;
  const requestedId = String((preset ? body.userId : body.customerId) ?? "").trim();
  if (!requestedId) {
    return Response.json({ error: preset ? "A user id is required." : "A customer id is required." }, { status: 400 });
  }
  const userId = await resolveCustomerId(resolved.project.id, requestedId);
  const placementId = String(body.placementId ?? "").trim();
  if (!platforms.has(body.platform as Platform)) {
    const message = typeof body.platform === "string" && body.platform.trim() ? "Unknown platform." : "A platform is required.";
    return Response.json({ error: message }, { status: 400 });
  }
  const platform = body.platform as Platform;
  const project = await getProject(resolved.project.id);
  const incoming = attributesFrom(body.attributes);
  await rememberCustomer(resolved.project.id, userId, incoming);
  const access = preset ? accessFromReading(preset) : await getActiveEntitlements(resolved.project.id, userId);
  const entitlements = access.map((item) => item.id);
  const customer = await getCustomer(resolved.project.id, userId);
  const sticky = await latestPaywallAssignment(resolved.project.id, userId, placementId);
  const decision = evaluatePlacement(
    project,
    placementId,
    {
      userId,
      platform,
      attributes: { ...(customer?.attributes ?? {}), ...incoming },
      entitlements,
    },
    sticky,
  );
  const assignment = await createAssignment({
    projectId: resolved.project.id,
    applicationId: resolved.applicationId,
    customerId: userId,
    placementId,
    platform,
    decision,
  });
  return Response.json({
    assignmentId: assignment.id,
    decision,
    organizationId: preset?.organizationId ?? null,
    role: preset?.role ?? null,
    seated: preset?.seated ?? null,
    entitlements,
    access,
    products: purchasables(project.products, {
      ...(deviceStores ? { stores: deviceStores } : {}),
      provider: storeForPlatform(platform),
    }),
  });
}

export async function track(request: Request) {
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  if (!body.type || !clientEventTypes.includes(body.type as ClientEventType)) {
    return Response.json({ error: "Unknown event type." }, { status: 400 });
  }
  const assignmentId = String(body.assignmentId ?? "").trim();
  if (!assignmentId) return Response.json({ error: "An assignment is required." }, { status: 400 });
  const result = await recordClientEvent({
    type: body.type as ClientEventType,
    assignmentId,
    priceId: typeof body.priceId === "string" ? body.priceId : undefined,
  });
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  return Response.json({ ok: true });
}

export async function purchase(request: Request) {
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  const assignmentId = String(body.assignmentId ?? "").trim();
  const priceId = String(body.priceId ?? "").trim();
  if (!assignmentId || !priceId) {
    return Response.json({ error: "An assignment and price are required." }, { status: 400 });
  }
  const secret = await resolveServerProject(bearer(request));
  const publishable = await resolveSdkProject(request.headers.get("x-rainman-key"));
  if (!secret && !publishable) return Response.json({ error: "Unknown project key." }, { status: 401 });
  const result = await completePurchase({
    assignmentId,
    priceId,
    transactionId: typeof body.transactionId === "string" ? body.transactionId : undefined,
    store: typeof body.store === "string" ? body.store : undefined,
    currency: typeof body.currency === "string" ? body.currency : undefined,
    serverProjectId: secret?.id ?? null,
    publishableProjectId: publishable?.project.id ?? null,
  });
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  return Response.json({
    entitlements: result.entitlements,
    access: result.access,
    priceId: result.priceId,
    trial: result.trial,
    duplicate: result.duplicate,
    verified: result.verified,
  });
}

export async function grant(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  const value = body.value;
  try {
    const result = await grantManualEntitlement(project.id, String(body.customerId ?? ""), {
      entitlementId: String(body.entitlementId ?? ""),
      value: typeof value === "number" || typeof value === "string" ? value : null,
      startsAt: typeof body.startsAt === "string" ? body.startsAt : null,
      expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null,
      reason: typeof body.reason === "string" ? body.reason : null,
      actor: typeof body.actor === "string" ? body.actor : null,
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : null,
    });
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not grant that entitlement.";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function revoke(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  try {
    const result = await revokeCustomerGrant(project.id, String(body.customerId ?? ""), {
      entitlementId: typeof body.entitlementId === "string" ? body.entitlementId : "",
      priceId: typeof body.priceId === "string" ? body.priceId : null,
      grantId: typeof body.grantId === "string" ? body.grantId : null,
      actor: typeof body.actor === "string" ? body.actor : null,
    });
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not revoke that entitlement.";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function endPrice(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  const userId = String(body.customerId ?? "").trim();
  const priceId = String(body.priceId ?? "").trim();
  if (!userId || !priceId) {
    return Response.json({ error: "A customer and a price are required." }, { status: 400 });
  }
  await endCustomerPrice(project.id, userId, priceId);
  return Response.json(await customerAccess(project.id, userId));
}

export async function updateSubscription(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  if (typeof body.memberId === "string" && body.memberId.trim()) {
    try {
      const organizationId = typeof body.customerId === "string" ? body.customerId.trim() : "";
      await assertBillingMember(project.id, organizationId, body.memberId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "That role cannot change this plan.";
      return Response.json({ error: message }, { status: 403 });
    }
  }
  try {
    const billing = billingFrom(body);
    if (typeof body.signal === "string" && !Array.isArray(body.items) && !Array.isArray(body.pendingItems)) {
      const result = await applyStoreSignal(project.id, {
        store: typeof body.store === "string" ? body.store : "",
        externalId: typeof body.externalId === "string" ? body.externalId : "",
        signal: body.signal,
        ...(body.accessUntil === null || typeof body.accessUntil === "string" ? { accessUntil: body.accessUntil } : {}),
        ...(typeof body.attempts === "number" ? { attempts: body.attempts } : {}),
        ...(body.nextAttemptAt === null || typeof body.nextAttemptAt === "string" ? { nextAttemptAt: body.nextAttemptAt } : {}),
        ...(typeof body.code === "string" ? { code: body.code } : {}),
      });
      return Response.json(result);
    }
    if (Array.isArray(body.items) || Array.isArray(body.pendingItems)) {
      const items = Array.isArray(body.items)
        ? body.items.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const record = item as {
              priceId?: unknown;
              quantity?: unknown;
              externalId?: unknown;
              freezeEntitlements?: unknown;
            };
            return [
              {
                priceId: String(record.priceId ?? ""),
                ...(typeof record.quantity === "number" ? { quantity: record.quantity } : {}),
                ...(typeof record.externalId === "string" ? { externalId: record.externalId } : {}),
                ...(typeof record.freezeEntitlements === "boolean" ? { freezeEntitlements: record.freezeEntitlements } : {}),
              },
            ];
          })
        : [];
      const pendingItems = Array.isArray(body.pendingItems)
        ? body.pendingItems.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const record = item as { priceId?: unknown; quantity?: unknown };
            return [
              {
                priceId: String(record.priceId ?? ""),
                ...(typeof record.quantity === "number" ? { quantity: record.quantity } : {}),
              },
            ];
          })
        : undefined;
      const result = await upsertCustomerSubscription(project.id, {
        customerId: typeof body.customerId === "string" ? body.customerId : undefined,
        store: String(body.store ?? ""),
        externalId: String(body.externalId ?? ""),
        storeCustomerId: typeof body.storeCustomerId === "string" ? body.storeCustomerId : undefined,
        status: typeof body.status === "string" ? body.status : undefined,
        currentPeriodEnd: periodEndFrom(body),
        ...(typeof body.cancelAtPeriodEnd === "boolean" ? { cancelAtPeriodEnd: body.cancelAtPeriodEnd } : {}),
        items,
        ...(pendingItems ? { pendingItems } : {}),
        ...(billing ? { billing } : {}),
      });
      return Response.json(result);
    }
    if (billing && typeof body.status !== "string") {
      const result = await recordBillingRecovery(project.id, {
        store: typeof body.store === "string" ? body.store : "",
        externalId: typeof body.externalId === "string" ? body.externalId : "",
        billing,
      });
      return Response.json(result);
    }
    const result = await updateSubscriptionStatus(project.id, {
      customerId: typeof body.customerId === "string" ? body.customerId : undefined,
      store: typeof body.store === "string" ? body.store : undefined,
      storeCustomerId: typeof body.storeCustomerId === "string" ? body.storeCustomerId : undefined,
      priceId: typeof body.priceId === "string" ? body.priceId : undefined,
      externalId: typeof body.externalId === "string" ? body.externalId : undefined,
      status: String(body.status ?? ""),
      ...(typeof body.cancelAtPeriodEnd === "boolean" ? { cancelAtPeriodEnd: body.cancelAtPeriodEnd } : {}),
      currentPeriodEnd: periodEndFrom(body),
      ...(billing ? { billing } : {}),
    });
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not update that subscription.";
    return Response.json({ error: message }, { status: 400 });
  }
}

function periodEndFrom(body: Record<string, unknown>) {
  if (body.currentPeriodEnd === null) return null;
  if (typeof body.currentPeriodEnd === "string") return body.currentPeriodEnd;
  return undefined;
}

function billingFrom(body: Record<string, unknown>): BillingRecoveryInput | undefined {
  if (body.billing == null) return undefined;
  if (!body.billing || typeof body.billing !== "object" || Array.isArray(body.billing)) {
    throw new Error("Billing state must be retrying, action_required, exhausted, or current.");
  }
  const record = body.billing as {
    state?: unknown;
    access?: unknown;
    accessUntil?: unknown;
    attempts?: unknown;
    nextAttemptAt?: unknown;
    code?: unknown;
  };
  const state = record.state;
  if (state !== "retrying" && state !== "action_required" && state !== "exhausted" && state !== "current") {
    throw new Error("Billing state must be retrying, action_required, exhausted, or current.");
  }
  if (record.attempts !== undefined && (typeof record.attempts !== "number" || !Number.isInteger(record.attempts) || record.attempts < 0)) {
    throw new Error("Billing attempts need a whole number.");
  }
  const access = record.access;
  if (access !== undefined && access !== "grace" && access !== "until" && access !== "retain" && access !== "stop") {
    throw new Error("Billing access must be grace, until, retain, or stop.");
  }
  return {
    state,
    ...(access === "grace" || access === "until" || access === "retain" || access === "stop" ? { access } : {}),
    ...(record.accessUntil === null || typeof record.accessUntil === "string" ? { accessUntil: record.accessUntil } : {}),
    ...(typeof record.attempts === "number" ? { attempts: record.attempts } : state === "current" ? {} : { advanceAttempt: true }),
    ...(record.nextAttemptAt === null || typeof record.nextAttemptAt === "string" ? { nextAttemptAt: record.nextAttemptAt } : {}),
    ...(record.code === null || typeof record.code === "string" ? { code: record.code } : {}),
  };
}

export async function hold(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  try {
    const result = await holdCustomer(
      project.id,
      String(body.customerId ?? ""),
      typeof body.reason === "string" ? body.reason : null,
    );
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not hold that customer.";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function release(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  try {
    const result = await releaseCustomer(project.id, String(body.customerId ?? ""));
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not release that customer.";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function saveWebhook(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  try {
    const result = await setAccessWebhook(project.id, typeof body.url === "string" ? body.url : null);
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that webhook.";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function accessChanges(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  const limit = typeof body.limit === "number" ? body.limit : undefined;
  const changes = await listAccessChanges(
    project.id,
    typeof body.customerId === "string" ? body.customerId : undefined,
    limit,
  );
  return Response.json({ changes });
}

export async function identify(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  try {
    const result = await identifyCustomer(project.id, String(body.customerId ?? ""), String(body.aliasId ?? ""));
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not identify that customer.";
    return Response.json({ error: message }, { status: 400 });
  }
}

export async function readAccess(request: Request, preset?: AccessReading) {
  const token = bearer(request);
  if (!token) {
    return Response.json({ error: "Access for a named customer needs the secret key." }, { status: 401 });
  }
  const secretProject = await resolveServerProject(token);
  if (!secretProject) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  const resolved = { project: secretProject };
  const body = await readJson(request);
  if (!body) return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  const rejected = rejectedOrganization(body.organizationId, preset);
  if (rejected) return rejected;
  const userId = String((preset ? body.userId : body.customerId) ?? "").trim();
  if (!userId) {
    return Response.json({ error: preset ? "A user id is required." : "A customer id is required." }, { status: 400 });
  }
  const requested = requestedEntitlements(body.entitlementIds);
  if (requested === "invalid") {
    return Response.json({ error: "Entitlement ids must be a list of ids." }, { status: 400 });
  }
  let reading;
  try {
    reading = preset
      ? preset
      : { ...(await customerAccess(resolved.project.id, userId)), organizationId: null, role: null, seated: null };
  } catch (error) {
    if (error instanceof CustomerAccessError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
  const access = requested
    ? reading.access.filter((item) => requested.has(item.id))
    : reading.access;
  let pass: { token: string; expiresAt: string } | undefined;
  if (body.pass === true) {
    try {
      pass = await createAccessPass(
        resolved.project.id,
        reading.userId ?? reading.customerId,
        accessFromReading(reading),
        reading.organizationId,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not sign that access pass.";
      return Response.json({ error: message }, { status: 400 });
    }
  }
  return Response.json({
    customerId: reading.customerId,
    ...(reading.userId ? { userId: reading.userId } : {}),
    organizationId: reading.organizationId,
    role: reading.role,
    seated: reading.seated,
    entitlements: access.map((item) => item.id),
    access,
    ...(pass ? { pass } : {}),
    grants: reading.grants,
  });
}

function rejectedOrganization(value: unknown, preset?: AccessReading) {
  const organizationId = optionalId(value);
  if (organizationId === "invalid") {
    return Response.json({ error: "An organization id must be a string." }, { status: 400 });
  }
  if (organizationId && !preset) {
    return Response.json({ error: "This server does not accept an organization id." }, { status: 400 });
  }
  return null;
}

function accessFromReading(preset: { access: AccessReading["access"] }) {
  return preset.access.flatMap((item) => {
    if (item.type !== "boolean" && item.type !== "number" && item.type !== "enum") return [];
    return [{ id: item.id, type: item.type, value: item.value ?? null, expiresAt: item.expiresAt ?? null }];
  });
}

function requestedEntitlements(value: unknown) {
  if (value == null) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) return "invalid" as const;
  return new Set(value.map((item) => item.trim()));
}

