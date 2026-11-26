import { createHmac, timingSafeEqual } from "node:crypto";
import {
  customerIdForStoreSubscription,
  getProject,
  oneTimeBillingMessage,
  reconcileBilling,
  recordBillingRecovery,
  rememberStoreCharge,
  rememberStoreEvent,
  resolveSdkProject,
  storeChargeUnlinkedMessage,
  storeCustomerTakenMessage,
  storeEventSeen,
  storeEventStaleMessage,
  subscriptionForStoreCharge,
  updateSubscriptionStatus,
  upsertCustomerSubscription,
} from "@rain-man/db/internal/data";
import type { Project } from "@rain-man/schema";

const toleranceSeconds = 300;

// Billing webhook snapshots. This parser reads the Endive release.
// When the Stripe account moves to another release, this parser moves with it.
export const stripeApiVersion = "2026-09-30.endive";

export function stripeWebhookVersion(version: string | undefined) {
  const match = /^(\d{4}-\d{2}-\d{2})\.([a-z0-9]+)$/.exec(version?.trim() ?? "");
  if (!match) return false;
  const date = match[1] ?? "";
  const release = match[2] ?? "";
  return release === "endive" && date >= "2026-09-30";
}

const statuses: Record<string, string> = {
  trialing: "trialing",
  active: "active",
  past_due: "past_due",
  unpaid: "past_due",
  paused: "paused",
  incomplete: "paused",
  canceled: "canceled",
  incomplete_expired: "expired",
};

const quietMessages = new Set([
  "A customer is required.",
  oneTimeBillingMessage,
  storeCustomerTakenMessage,
  storeEventStaleMessage,
]);

export async function stripeWebhook(request: Request, webhookSecret: string) {
  const raw = await request.text();
  const header = request.headers.get("stripe-signature") ?? "";
  if (!verifyStripeSignature(webhookSecret, header, raw)) {
    return Response.json({ error: "Stripe signature did not match." }, { status: 400 });
  }
  let event: StripeEvent;
  try {
    event = JSON.parse(raw) as StripeEvent;
  } catch {
    return Response.json({ error: "Expected a Stripe event." }, { status: 400 });
  }
  if (!stripeWebhookVersion(event.api_version)) {
    return Response.json(
      { error: `This Stripe webhook must use API version ${stripeApiVersion} or a later Endive version.` },
      { status: 400 },
    );
  }
  const snapshot = stripeSnapshotError(event);
  if (snapshot) return Response.json({ error: snapshot }, { status: 400 });
  const key = new URL(request.url).searchParams.get("key")?.trim() || request.headers.get("x-rainman-key")?.trim() || "";
  const resolved = key ? await resolveSdkProject(key) : null;
  if (!resolved) return Response.json({ error: "Unknown project key." }, { status: 401 });
  const eventId = typeof event.id === "string" ? event.id.trim() : "";
  if (eventId && (await storeEventSeen(resolved.project.id, "stripe", eventId))) {
    return Response.json({ received: true, applied: false });
  }
  try {
    const applied = await applyStripeEvent(resolved.project.id, event);
    if (applied && eventId) await rememberStoreEvent(resolved.project.id, "stripe", eventId);
    return Response.json({ received: true, applied });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not apply that subscription.";
    if (message === storeEventStaleMessage && eventId) await rememberStoreEvent(resolved.project.id, "stripe", eventId);
    if (quietMessages.has(message)) return Response.json({ received: true, applied: false });
    return Response.json({ error: message }, { status: 500 });
  }
}

async function applyStripeEvent(projectId: string, event: StripeEvent) {
  const type = event.type ?? "";
  if (type.startsWith("customer.subscription.")) {
    return applyStripeSubscription(projectId, event.data?.object, type, eventTime(event.created));
  }
  if (type.startsWith("invoice.")) return applyStripeInvoice(projectId, event.data?.object, type, eventTime(event.created));
  if (type === "charge.dispute.closed") return applyLostDispute(projectId, event.data?.object, eventTime(event.created));
  return false;
}

async function applyStripeSubscription(
  projectId: string,
  subscription: StripeSubscription | undefined,
  type: string,
  storeEventAt: string | undefined,
) {
  if (!subscription?.id) return false;
  const project = await getProject(projectId);
  const items = mapItems(project, subscription.items?.data);
  const pending = pendingPriceItems(project, subscription);
  const customerId = metadataCustomer(subscription.metadata);
  const storeCustomerId = referenceId(subscription.customer);
  if (items.length === 0) return false;
  const status = subscriptionStatus(type, subscription.status);
  await upsertCustomerSubscription(projectId, {
    ...(customerId ? { customerId } : {}),
    store: "stripe",
    externalId: subscription.id,
    ...(storeCustomerId ? { storeCustomerId } : {}),
    status,
    currentPeriodEnd: periodEnd(subscription),
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
    items,
    ...(pending !== undefined ? { pendingItems: pending } : {}),
    ...(subscription.status === "unpaid"
      ? { billing: recoveryBilling(reconcileBilling({ store: "stripe", signal: "unpaid", nextAttemptAt: null })) }
      : {}),
    ...(storeEventAt ? { storeEventAt } : {}),
  });
  return true;
}

async function applyStripeInvoice(
  projectId: string,
  invoice: StripeSubscription | undefined,
  type: string,
  storeEventAt: string | undefined,
) {
  const remembered = await rememberInvoiceCharge(projectId, invoice);
  const signal = stripeInvoiceSignal(type);
  const subscriptionExternalId = invoiceSubscriptionId(invoice);
  if (!signal || !subscriptionExternalId) return remembered;
  const code = failureCode(invoice);
  const report = reconcileBilling({
    store: "stripe",
    signal,
    ...(typeof invoice?.attempt_count === "number" ? { attempts: invoice.attempt_count } : {}),
    ...(signal === "paid" ? {} : { nextAttemptAt: unixTime(invoice?.next_payment_attempt), ...(code ? { code } : {}) }),
  });
  await recordBillingRecovery(projectId, {
    store: "stripe",
    externalId: subscriptionExternalId,
    ...(storeEventAt ? { storeEventAt } : {}),
    billing: {
      ...recoveryBilling(report),
      ...(signal === "paid" || !storeEventAt ? {} : { failedAt: storeEventAt }),
    },
  });
  return true;
}

// These keys were removed from the Endive subscription and invoice snapshots.
const removedSubscriptionFields = ["current_period_end", "current_period_start"];
const removedInvoiceFields = ["subscription", "charge", "payment_intent", "paid", "paid_out_of_band", "quote", "subscription_details"];

export function stripeSnapshotError(event: StripeEvent) {
  const type = event.type ?? "";
  const subscription = type.startsWith("customer.subscription.");
  const invoice = type === "invoice.payment_failed" || type === "invoice.payment_action_required" || type === "invoice.paid";
  const dispute = type === "charge.dispute.closed";
  if (!subscription && !invoice && !dispute) return "";
  const object = event.data?.object;
  if (!object) return "This Stripe webhook must send a snapshot of the object.";
  if (subscription) {
    const field = removedSnapshotField(object, removedSubscriptionFields);
    if (field) return `This Stripe snapshot includes the removed field ${field}. Rainman reads the ${stripeApiVersion} subscription.`;
    const items = object.items?.data ?? [];
    const dated = items.some((item) => typeof item.current_period_end === "number" && Number.isFinite(item.current_period_end));
    if (items.length > 0 && !dated) return "This Stripe subscription needs current_period_end on an item.";
  }
  if (invoice) {
    const field = removedSnapshotField(object, removedInvoiceFields);
    if (field) return `This Stripe snapshot includes the removed field ${field}. Rainman reads the ${stripeApiVersion} invoice.`;
  }
  return "";
}

function removedSnapshotField(object: object, fields: readonly string[]) {
  return fields.find((key) => Object.prototype.hasOwnProperty.call(object, key)) ?? "";
}

function stripeInvoiceSignal(type: string) {
  if (type === "invoice.payment_failed") return "payment_failed";
  if (type === "invoice.payment_action_required") return "payment_action_required";
  if (type === "invoice.paid") return "paid";
  return null;
}

function recoveryBilling(report: ReturnType<typeof reconcileBilling>) {
  if (report.kind !== "recovery") throw new Error("That billing signal is not one Rainman reconciles.");
  return report.billing;
}

function failureCode(invoice: StripeSubscription | undefined) {
  const intent = expandedPaymentIntent(invoice);
  const code = (intent?.last_payment_error?.decline_code || intent?.last_payment_error?.code || "").trim();
  return code || null;
}

function unixTime(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return new Date(value * 1000).toISOString();
}

async function rememberInvoiceCharge(projectId: string, invoice: StripeSubscription | undefined) {
  const subscriptionExternalId = invoiceSubscriptionId(invoice);
  const chargeId = invoiceChargeId(invoice);
  const paymentIntentId = referenceId(invoicePaymentIntent(invoice));
  if (!subscriptionExternalId) return false;
  return rememberStoreCharge(projectId, "stripe", { chargeId, paymentIntentId, subscriptionExternalId });
}

async function applyLostDispute(projectId: string, dispute: StripeSubscription | undefined, storeEventAt: string | undefined) {
  if (dispute?.status !== "lost") return false;
  const chargeId = referenceId(dispute.charge);
  const paymentIntentId = referenceId(dispute.payment_intent);
  const externalId = (await subscriptionForStoreCharge(projectId, "stripe", { chargeId, paymentIntentId })) || "";
  if (!externalId) throw new Error(storeChargeUnlinkedMessage);
  const customerId = await customerIdForStoreSubscription(projectId, "stripe", externalId);
  if (!customerId) throw new Error(storeChargeUnlinkedMessage);
  await updateSubscriptionStatus(projectId, {
    customerId,
    store: "stripe",
    externalId,
    status: "refunded",
    ...(storeEventAt ? { storeEventAt } : {}),
  });
  return true;
}

function mapItems(project: Project, items: StripeItem[] | undefined) {
  return (items ?? []).flatMap((item) => {
    const stripePriceId = typeof item.price === "string" ? item.price : item.price?.id;
    if (!stripePriceId) return [];
    const priceId = rainmanPriceId(project, stripePriceId);
    if (!priceId) return [];
    const quantity = typeof item.quantity === "number" && item.quantity > 0 ? item.quantity : 1;
    return [{ priceId, quantity, ...(item.id ? { externalId: item.id } : {}) }];
  });
}

function rainmanPriceId(project: Project, stripePriceId: string) {
  for (const product of project.products) {
    for (const price of product.prices) {
      const mapped = price.mappings.some(
        (mapping) => mapping.provider === "stripe" && mapping.kind === "price" && mapping.externalId === stripePriceId,
      );
      if (mapped) return price.id;
    }
  }
  return null;
}

function subscriptionStatus(type: string, status: string | undefined) {
  if (type === "customer.subscription.deleted") return "canceled";
  if (type === "customer.subscription.paused") return "paused";
  return statuses[status ?? ""] ?? "active";
}

function pendingPriceItems(project: Project, subscription: StripeSubscription) {
  const pending = subscription.pending_update;
  if (pending == null) return [];
  if (!pending.subscription_items) return undefined;
  return mapItems(project, pending.subscription_items);
}

function periodEnd(subscription: StripeSubscription) {
  const ends = (subscription.items?.data ?? []).flatMap((item) =>
    typeof item.current_period_end === "number" && Number.isFinite(item.current_period_end) ? [item.current_period_end] : [],
  );
  if (ends.length === 0) return null;
  return new Date(Math.max(...ends) * 1000).toISOString();
}

function invoiceSubscriptionId(invoice: StripeSubscription | undefined) {
  const parent = invoice?.parent;
  if (parent?.type !== "subscription_details") return "";
  return referenceId(parent.subscription_details?.subscription);
}

function defaultInvoicePayment(invoice: StripeSubscription | undefined) {
  const payments = invoice?.payments?.data ?? [];
  return payments.find((payment) => payment.is_default === true);
}

function invoicePaymentIntent(invoice: StripeSubscription | undefined): string | StripePaymentIntent | undefined {
  const details = defaultInvoicePayment(invoice)?.payment;
  if (details?.type !== "payment_intent") return undefined;
  return details.payment_intent;
}

function expandedPaymentIntent(invoice: StripeSubscription | undefined): StripePaymentIntent | undefined {
  const intent = invoicePaymentIntent(invoice);
  if (!intent || typeof intent === "string") return undefined;
  return intent;
}

function invoiceChargeId(invoice: StripeSubscription | undefined) {
  return referenceId(expandedPaymentIntent(invoice)?.latest_charge);
}

function referenceId(value: StripeRef | StripePaymentIntent | null | undefined) {
  if (typeof value === "string") return value;
  return value?.id ?? "";
}

function metadataCustomer(metadata: StripeSubscription["metadata"]) {
  return metadata?.customerId?.trim() ?? "";
}

function eventTime(created: number | undefined) {
  if (typeof created !== "number" || !Number.isFinite(created)) return undefined;
  return new Date(created * 1000).toISOString();
}

function verifyStripeSignature(secret: string, header: string, raw: string) {
  const pieces = header.split(",").map((part) => part.trim()).filter(Boolean);
  const timestamp = pieces.find((part) => part.startsWith("t="))?.slice(2);
  const signatures = pieces.filter((part) => part.startsWith("v1=")).map((part) => part.slice(3));
  const issued = Number(timestamp);
  if (!timestamp || !Number.isFinite(issued) || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - issued) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  return signatures.some((signature) => safeEqual(expected, signature));
}

function safeEqual(expected: string, actual: string) {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

type StripeRef = string | { id?: string };

type StripeItem = {
  id?: string;
  quantity?: number;
  price?: string | { id?: string };
  current_period_end?: number;
};

type StripePaymentIntent = {
  id?: string;
  latest_charge?: StripeRef;
  last_payment_error?: { code?: string; decline_code?: string; payment_method_type?: string };
};

type StripeSubscription = {
  id?: string;
  customer?: StripeRef;
  status?: string;
  cancel_at_period_end?: boolean;
  metadata?: Record<string, string>;
  items?: { data?: StripeItem[] };
  pending_update?: { subscription_items?: StripeItem[]; cancel_at_period_end?: boolean } | null;
  parent?: {
    type?: string;
    subscription_details?: { subscription?: StripeRef };
  };
  charge?: StripeRef;
  payment_intent?: StripeRef;
  payments?: {
    data?: Array<{
      is_default?: boolean;
      payment?: {
        type?: string;
        payment_intent?: string | StripePaymentIntent;
      };
    }>;
  };
  attempt_count?: number;
  next_payment_attempt?: number | null;
};

type StripeEvent = {
  id?: string;
  api_version?: string;
  created?: number;
  type?: string;
  data?: { object?: StripeSubscription };
};
