import { createHmac, timingSafeEqual } from "node:crypto";
import { applyStoreSignal } from "@rain-man/db/internal/data";
import { acceptStoreReport } from "./store-report.ts";

const topics: Record<string, string> = {
  "subscription_billing_attempts/failure": "attempt_failed",
  "subscription_billing_attempts/success": "paid",
  "subscription_billing_attempts/challenged": "action_required",
  "subscription_contracts/fail": "contract_failed",
  "subscription_contracts/pause": "paused",
  "subscription_contracts/activate": "paid",
  "subscription_contracts/cancel": "canceled",
  "subscription_contracts/expire": "expired",
};

export function shopifyWebhook(request: Request, webhookSecret: string) {
  return receiveShopify(request, webhookSecret);
}

async function receiveShopify(request: Request, webhookSecret: string) {
  const raw = await request.text();
  const digest = request.headers.get("x-shopify-hmac-sha256") ?? "";
  const expected = createHmac("sha256", webhookSecret).update(raw).digest("base64");
  const left = Buffer.from(digest);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    return Response.json({ error: "The store signature did not match." }, { status: 400 });
  }
  const topic = request.headers.get("x-shopify-topic")?.trim() ?? "";
  const eventId = request.headers.get("x-shopify-webhook-id")?.trim() ?? "";
  if (!eventId) return Response.json({ error: "Expected a store notification." }, { status: 400 });
  let body: ShopifyBody;
  try {
    body = JSON.parse(raw) as ShopifyBody;
  } catch {
    return Response.json({ error: "Expected a store notification." }, { status: 400 });
  }
  const signal = topics[topic] ?? (topic === "subscription_contracts/update" ? contractSignal(body.status) : "");
  if (!signal) return acceptStoreReport(request, "shopify", eventId, async () => false);
  const externalId = (
    body.admin_graphql_api_subscription_contract_id ||
    (topic.startsWith("subscription_contracts/") ? body.admin_graphql_api_id : "") ||
    ""
  ).trim();
  if (!externalId) return Response.json({ error: "Expected a store notification." }, { status: 400 });
  const code = body.error_code?.trim() || undefined;
  return acceptStoreReport(request, "shopify", eventId, async (projectId) => {
    await applyStoreSignal(projectId, {
      store: "shopify",
      externalId,
      signal,
      ...(code ? { code } : {}),
    });
    return true;
  });
}

type ShopifyBody = {
  admin_graphql_api_id?: string;
  admin_graphql_api_subscription_contract_id?: string;
  error_code?: string;
  status?: string;
};

function contractSignal(status: string | undefined) {
  const value = status?.trim().toUpperCase() ?? "";
  if (value === "ACTIVE") return "paid";
  if (value === "PAUSED") return "paused";
  if (value === "CANCELLED") return "canceled";
  if (value === "EXPIRED") return "expired";
  if (value === "FAILED") return "contract_failed";
  return "";
}
