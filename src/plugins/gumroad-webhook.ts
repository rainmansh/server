import { applyStoreSignal } from "@rain-man/db/internal/data";
import { acceptStoreReport, storeTime } from "./store-report.ts";

const statuses: Record<string, string> = {
  alive: "paid",
  pending_failure: "pending_failure",
  payment_method_update_required: "payment_method",
  pending_cancellation: "pending_cancellation",
  failed_payment: "failed_payment",
  fixed_subscription_period_ended: "ended",
  cancelled: "pending_cancellation",
};

export function gumroadWebhook(request: Request, options: { accessToken: string; sellerId?: string }) {
  return receiveGumroad(request, options);
}

async function receiveGumroad(request: Request, options: { accessToken: string; sellerId?: string }) {
  const raw = await request.text();
  const form = new URLSearchParams(raw);
  const resource = form.get("resource_name")?.trim() ?? "";
  const sellerId = options.sellerId?.trim() ?? "";
  const seller = form.get("seller_id")?.trim() ?? "";
  if (sellerId && seller && seller !== sellerId) {
    return Response.json({ error: "That notification is for a different seller." }, { status: 400 });
  }
  if (!resource) return Response.json({ error: "Expected a store notification." }, { status: 400 });
  if (resource === "dispute" || resource === "dispute_won") {
    const ignoredSubscription = form.get("subscription_id")?.trim() ?? "";
    const ignoredSale = form.get("sale_id")?.trim() ?? "";
    return acceptStoreReport(request, "gumroad", `${resource}:${ignoredSubscription}:${ignoredSale}`, async () => false);
  }
  const subscriptionId = form.get("subscription_id")?.trim() ?? "";
  const saleId = form.get("sale_id")?.trim() ?? "";
  const eventId = `${resource}:${subscriptionId}:${saleId}`;
  const when = storeTime(form.get("sale_timestamp") ?? "");
  if (resource === "refund") {
    if (!saleId) return Response.json({ error: "Expected a store notification." }, { status: 400 });
    return acceptStoreReport(request, "gumroad", eventId, async (projectId) => {
      const sale = await gumroadSale(options.accessToken, saleId);
      const externalId = sale.subscription_id?.trim() ?? "";
      if (!sale.refunded || !externalId) return false;
      await applyStoreSignal(projectId, {
        store: "gumroad",
        externalId,
        signal: "refunded",
        ...(when ? { storeEventAt: when } : {}),
      });
      return true;
    });
  }
  if (!subscriptionId) return acceptStoreReport(request, "gumroad", eventId, async () => false);
  return acceptStoreReport(request, "gumroad", eventId, async (projectId) => {
    const subscriber = await gumroadSubscriber(options.accessToken, subscriptionId);
    const signal = statuses[subscriber.status?.trim() ?? ""];
    if (!signal) return false;
    const periodEnd = signal === "pending_cancellation" ? storeTime(subscriber.cancelled_at) : undefined;
    await applyStoreSignal(projectId, {
      store: "gumroad",
      externalId: subscriptionId,
      signal,
      ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
      ...(when ? { storeEventAt: when } : {}),
    });
    return true;
  });
}

async function gumroadSubscriber(accessToken: string, id: string) {
  const url = new URL(`https://api.gumroad.com/v2/subscribers/${encodeURIComponent(id)}`);
  url.searchParams.set("access_token", accessToken);
  const response = await fetch(url);
  if (!response.ok) throw new Error("Gumroad did not return that subscriber.");
  const body = (await response.json()) as { success?: boolean; subscribers?: GumroadSubscriber | GumroadSubscriber[] };
  if (body.success === false) throw new Error("Gumroad did not return that subscriber.");
  const subscriber = Array.isArray(body.subscribers) ? body.subscribers[0] : body.subscribers;
  if (!subscriber) throw new Error("Gumroad did not return that subscriber.");
  return subscriber;
}

async function gumroadSale(accessToken: string, id: string) {
  const url = new URL(`https://api.gumroad.com/v2/sales/${encodeURIComponent(id)}`);
  url.searchParams.set("access_token", accessToken);
  const response = await fetch(url);
  if (!response.ok) throw new Error("Gumroad did not return that sale.");
  const body = (await response.json()) as { success?: boolean; sale?: { refunded?: boolean; subscription_id?: string } };
  if (body.success === false || !body.sale) throw new Error("Gumroad did not return that sale.");
  return body.sale;
}

type GumroadSubscriber = { status?: string; cancelled_at?: string | null };
