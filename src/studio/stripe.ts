import { stripeApiVersion } from "../plugins/index.ts";
import { formatPrice, type BillingInterval } from "@rain-man/schema";

const stripeVersion = stripeApiVersion;

const zeroDecimal = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "ugx",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
]);

export type StripeAccount = {
  id: string;
  name: string;
  livemode: boolean;
};

export type StripePriceOffer = {
  id: string;
  nickname: string;
  active: boolean;
  amount: number | null;
  currency: string;
  type: "one_time" | "recurring" | null;
  interval: BillingInterval | null;
  lookupKey: string;
  trialDays: number | null;
  label: string;
  importable: boolean;
  skipReason: string | null;
};

export type StripeProductOffer = {
  id: string;
  name: string;
  description: string;
  active: boolean;
  prices: StripePriceOffer[];
};

export async function stripeAccount(secret: string): Promise<StripeAccount> {
  try {
    const body = await stripeGet(secret, "/v1/account");
    const id = text(body.id);
    if (!id.startsWith("acct_")) throw new Error("Stripe did not return an account.");
    const profile = record(body.business_profile);
    const settings = record(body.settings);
    const dashboard = record(settings?.dashboard);
    const name = text(profile?.name) || text(dashboard?.display_name) || id;
    return { id, name, livemode: body.livemode === true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const id = message.match(/acct_[A-Za-z0-9]+/)?.[0];
    if (!id || !message.includes("Permission denied")) throw error;
    return { id, name: "Stripe", livemode: secret.includes("_live_") };
  }
}

export async function createStripeProduct(
  secret: string,
  input: { name: string; description: string; active: boolean },
) {
  const body = new URLSearchParams({ name: input.name, active: String(input.active) });
  if (input.description) body.set("description", input.description);
  const payload = await stripeSend(secret, "/v1/products", body);
  const id = text(payload.id);
  if (!id.startsWith("prod_")) throw new Error("Stripe did not return a product.");
  return id;
}

export async function createStripePrice(
  secret: string,
  input: {
    productId: string;
    nickname: string;
    amount: number;
    currency: string;
    type: "one_time" | "recurring";
    interval: BillingInterval | null;
    trialDays: number | null;
    lookupKey: string;
    active: boolean;
  },
) {
  const currency = input.currency.toLowerCase();
  const unit = zeroDecimal.has(currency) ? Math.round(input.amount / 100) : input.amount;
  const body = new URLSearchParams({
    product: input.productId,
    currency,
    unit_amount: String(unit),
    active: String(input.active),
  });
  if (input.nickname) body.set("nickname", input.nickname);
  if (input.lookupKey) body.set("lookup_key", input.lookupKey);
  if (input.type === "recurring" && input.interval) {
    if (input.interval === "quarter") {
      body.set("recurring[interval]", "month");
      body.set("recurring[interval_count]", "3");
    } else {
      body.set("recurring[interval]", input.interval);
    }
    if (input.trialDays) body.set("recurring[trial_period_days]", String(input.trialDays));
  }
  const payload = await stripeSend(secret, "/v1/prices", body);
  const id = text(payload.id);
  if (!id.startsWith("price_")) throw new Error("Stripe did not return a price.");
  return id;
}

export async function stripeCatalog(secret: string): Promise<StripeProductOffer[]> {
  const [products, prices] = await Promise.all([
    stripeList(secret, "/v1/products"),
    stripeList(secret, "/v1/prices"),
  ]);
  const offers = new Map<string, StripePriceOffer[]>();
  for (const price of prices) {
    const productId = text(price.product);
    if (!productId) continue;
    const offer = priceOffer(price);
    const list = offers.get(productId) ?? [];
    list.push(offer);
    offers.set(productId, list);
  }
  return products.flatMap((product) => {
    const id = text(product.id);
    const name = text(product.name);
    if (!id || !name) return [];
    return [
      {
        id,
        name,
        description: text(product.description),
        active: product.active !== false,
        prices: offers.get(id) ?? [],
      },
    ];
  });
}

function priceOffer(price: Record<string, unknown>): StripePriceOffer {
  const id = text(price.id);
  const nickname = text(price.nickname);
  const currency = text(price.currency).toLowerCase();
  const lookupKey = text(price.lookup_key);
  const recurring = record(price.recurring);
  const trialDays = positive(recurring?.trial_period_days);
  const billing = rainmanBilling(price, recurring);
  const amount = amountCents(price.unit_amount, currency);
  const active = price.active !== false;
  const skipReason = skip(id, currency, billing, amount, price);
  const label = skipReason ?? amountLabel(amount, currency, billing);
  return {
    id,
    nickname,
    active,
    amount,
    currency,
    type: billing?.type ?? null,
    interval: billing?.interval ?? null,
    lookupKey,
    trialDays,
    label,
    importable: skipReason === null,
    skipReason,
  };
}

function skip(
  id: string,
  currency: string,
  billing: { type: "one_time" | "recurring"; interval: BillingInterval | null } | null,
  amount: number | null,
  price: Record<string, unknown>,
) {
  if (!id.startsWith("price_")) return "This price has no Stripe id.";
  if (price.unit_amount == null) return "Metered prices stay in Stripe.";
  if (!billing) return "Only monthly, quarterly, yearly, and one-time prices import.";
  if (currency.length !== 3 || amount == null) return "This price has no amount.";
  return null;
}

function rainmanBilling(
  price: Record<string, unknown>,
  recurring: Record<string, unknown> | null,
): { type: "one_time" | "recurring"; interval: BillingInterval | null } | null {
  if (price.type === "one_time" || !recurring) return { type: "one_time", interval: null };
  const count = positive(recurring.interval_count) ?? 1;
  if (recurring.interval === "month" && count === 3) return { type: "recurring", interval: "quarter" };
  if (count !== 1) return null;
  if (recurring.interval === "month" || recurring.interval === "year") {
    return { type: "recurring", interval: recurring.interval };
  }
  return null;
}

function amountCents(unitAmount: unknown, currency: string) {
  if (typeof unitAmount !== "number" || !Number.isInteger(unitAmount) || unitAmount < 0) return null;
  return zeroDecimal.has(currency) ? unitAmount * 100 : unitAmount;
}

function amountLabel(
  amount: number | null,
  currency: string,
  billing: { type: "one_time" | "recurring"; interval: BillingInterval | null } | null,
) {
  if (amount == null || !billing || currency.length !== 3) return "";
  if (billing.type === "recurring" && !billing.interval) return "";
  try {
    return formatPrice(
      billing.type === "one_time"
        ? { amount, currency, type: "one_time" }
        : { amount, currency, type: "recurring", interval: billing.interval ?? "month" },
    );
  } catch {
    return `${amount} ${currency}`;
  }
}

async function stripeList(secret: string, path: string) {
  const items: Record<string, unknown>[] = [];
  let startingAfter = "";
  for (let page = 0; page < 10; page += 1) {
    const query = new URLSearchParams({ limit: "100" });
    if (startingAfter) query.set("starting_after", startingAfter);
    const body = await stripeGet(secret, `${path}?${query}`);
    const data = Array.isArray(body.data)
      ? body.data.flatMap((item) => {
          const row = record(item);
          return row ? [row] : [];
        })
      : [];
    items.push(...data);
    const last = data.at(-1);
    if (body.has_more !== true || !last) break;
    startingAfter = text(last.id);
    if (!startingAfter) break;
  }
  return items;
}

async function stripeGet(secret: string, path: string) {
  return stripeSend(secret, path);
}

async function stripeSend(secret: string, path: string, body?: URLSearchParams) {
  const response = await fetch(`https://api.stripe.com${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Stripe-Version": stripeVersion,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body,
    cache: "no-store",
  });
  const payload = record(await response.json());
  if (!response.ok || !payload) {
    const error = record(payload?.error);
    throw new Error(text(error?.message) || "Stripe refused that request.");
  }
  return payload;
}

function record(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function positive(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}
