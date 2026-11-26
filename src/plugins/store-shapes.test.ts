import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

const playAudience = "https://example.com/stores/play/webhook";
const playPushAccount = "pubsub@example.iam.gserviceaccount.com";
const playPushKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const playPushCertificate = playPushKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

function playAuthorization() {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claim = Buffer.from(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud: playAudience,
      email: playPushAccount,
      email_verified: true,
      iat: now,
      exp: now + 3600,
    }),
  ).toString("base64url");
  const unsigned = `${header}.${claim}`;
  const signature = cryptoSign("RSA-SHA256", Buffer.from(unsigned), playPushKeys.privateKey).toString("base64url");
  return `Bearer ${unsigned}.${signature}`;
}

const rejectedVersions = [
  "2024-06-20",
  "2024-09-30.acacia",
  "2024-10-28.acacia",
  "2024-11-20.acacia",
  "2024-12-18.acacia",
  "2025-01-27.acacia",
  "2025-02-24.acacia",
  "2025-03-31.basil",
  "2025-08-27.basil",
  "2025-09-30.clover",
  "2026-02-25.clover",
  "2026-03-25.dahlia",
  "2026-08-26.dahlia",
  "2026-09-29.endive",
  "2026-09-30.ENDIVE",
  "2026-09-30.preview",
  "2026-09-30.endive-preview",
  "2027-03-31.fennel",
];

test("a mismatched store version or object shape leaves the subscription where it was", async () => {
  const { defineProject } = await import("@rain-man/schema");
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { getCustomer, pushProject } = await import("@rain-man/db/internal/data");
  const { rainman } = await import("../rainman.ts");
  const { appStore, gumroad, play, shopify, stripe } = await import("./stores.ts");
  const { stripeApiVersion, stripeSnapshotError, stripeWebhookVersion } = await import("./stripe-webhook.ts");

  assert.equal(stripeWebhookVersion(stripeApiVersion), true);
  assert.equal(stripeWebhookVersion("2026-10-29.endive"), true);
  for (const version of rejectedVersions) assert.equal(stripeWebhookVersion(version), false, version);
  assert.equal(stripeWebhookVersion(undefined), false);
  assert.equal(stripeWebhookVersion(""), false);

  type Sql = { unsafe: (query: string, params?: unknown[]) => Promise<Array<{ name?: string }>> };
  const sql = (db.database as { $client: Sql }).$client;
  const rows = await sql.unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}".`);
  await migrateDatabase();

  const catalog = defineProject({
    id: "store_shapes",
    name: "Store shapes",
    entitlements: [{ id: "pro", name: "Pro" }, { id: "plus", name: "Plus" }],
    products: [
      {
        id: "pro",
        name: "Pro",
        entitlements: [{ entitlementId: "pro" }],
        prices: [
          {
            id: "pro_monthly",
            amount: 500,
            currency: "USD",
            type: "recurring",
            interval: "month",
            mappings: [{ provider: "stripe", kind: "price", externalId: "price_pro" }],
          },
          {
            id: "plus_monthly",
            amount: 900,
            currency: "USD",
            type: "recurring",
            interval: "month",
            entitlementOverride: true,
            entitlements: [{ entitlementId: "plus" }],
            mappings: [{ provider: "stripe", kind: "price", externalId: "price_plus" }],
          },
        ],
      },
    ],
  });

  const chain = appleChain();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccount = JSON.stringify({
    client_email: "play@example.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  const playPurchases: unknown[] = [];
  const gumroadBodies: Array<{ success?: boolean; subscribers?: { status?: string; cancelled_at?: string | null } }> = [];
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.test" });
    if (url.includes("/purchases/subscriptionsv2/tokens/")) return Response.json(playPurchases.shift() ?? {});
    if (url.includes("/v2/subscribers/")) return Response.json(gumroadBodies.shift() ?? { success: false });
    return originalFetch(input, init);
  };

  try {
    await cleanup(sql);
    const pushed = await pushProject({
      organizationId: "self",
      project: catalog,
      publicKey: "rm_store_shapes",
      secretKey: "rm_secret_store_shapes",
      environment: "production",
    });
    const billing = rainman({
      plugins: [
        stripe({ secretKey: "sk_test", webhookSecret: "whsec_test" }),
        appStore({ bundleId: "com.example.app", rootCertificate: chain.root }),
        play({
          packageName: "com.example.app",
          serviceAccount,
          pushAudience: playAudience,
          pushServiceAccount: playPushAccount,
          pushCertificate: playPushCertificate,
        }),
        shopify({ shop: "example.myshopify.com", accessToken: "shpat_test", webhookSecret: "shpss_test" }),
        gumroad({ accessToken: "gum_test", sellerId: "seller_1" }),
      ],
    });

    const periodEnd = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
    const laterPeriod = periodEnd + 60 * 60 * 24 * 15;
    const created = Math.floor(Date.now() / 1000);
    const opened = await postStripe(billing, stripeEvent("evt_open", created, "customer.subscription.updated", subscriptionObject(periodEnd)));
    assert.equal(opened.status, 200);
    assert.equal(((await opened.json()) as { applied: boolean }).applied, true);
    const settled = await subscriptionReading(getCustomer, pushed.id, "stripe_user");

    for (const version of rejectedVersions) {
      const raw = JSON.stringify({
        api_version: version,
        id: "evt_rejected",
        created: created + 1,
        type: "customer.subscription.updated",
        data: { object: { ...subscriptionObject(periodEnd), current_period_end: periodEnd + 86_400, status: "canceled" } },
      });
      const rejected = await postStripe(billing, raw);
      assert.equal(rejected.status, 400, version);
      assert.match(await rejected.text(), /2026-09-30\.endive/);
    }
    const missingVersion = await postStripe(
      billing,
      JSON.stringify({
        id: "evt_rejected",
        created: created + 1,
        type: "customer.subscription.updated",
        data: { object: { ...subscriptionObject(periodEnd), status: "canceled" } },
      }),
    );
    assert.equal(missingVersion.status, 400);
    assert.deepEqual(await subscriptionReading(getCustomer, pushed.id, "stripe_user"), settled);

    const removedFieldSubscription = {
      api_version: stripeApiVersion,
      id: "evt_removed_subscription",
      created: created + 2,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_shapes",
          object: "subscription",
          customer: "cus_shapes",
          status: "past_due",
          current_period_start: created,
          current_period_end: periodEnd + 86_400,
          cancel_at_period_end: true,
          metadata: { customerId: "stripe_user" },
          items: { object: "list", data: [{ id: "si_shapes", object: "subscription_item", quantity: 1, price: { id: "price_pro" } }] },
        },
      },
    };
    assert.match(stripeSnapshotError(removedFieldSubscription), /removed field current_period_end/);
    const removedSubscription = await postStripe(billing, JSON.stringify(removedFieldSubscription));
    assert.equal(removedSubscription.status, 400);
    assert.match(await removedSubscription.text(), /removed field current_period_end/);

    const removedFieldInvoice = {
      api_version: stripeApiVersion,
      id: "evt_removed_invoice",
      created: created + 2,
      type: "invoice.payment_failed",
      data: {
        object: {
          id: "in_old",
          object: "invoice",
          subscription: "sub_shapes",
          charge: "ch_old",
          payment_intent: "pi_old",
          paid: false,
          attempt_count: 4,
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_shapes" } },
        },
      },
    };
    assert.match(stripeSnapshotError(removedFieldInvoice), /removed field subscription/);
    const invoiceRejected = await postStripe(billing, JSON.stringify(removedFieldInvoice));
    assert.equal(invoiceRejected.status, 400);

    const thin = {
      api_version: stripeApiVersion,
      id: "evt_thin",
      object: "v2.core.event",
      type: "customer.subscription.updated",
      created: created + 2,
      related_object: { id: "sub_shapes", type: "subscription", url: "/v1/subscriptions/sub_shapes" },
    };
    assert.match(stripeSnapshotError(thin), /snapshot/);
    const thinRejected = await postStripe(billing, JSON.stringify(thin));
    assert.equal(thinRejected.status, 400);
    assert.deepEqual(await subscriptionReading(getCustomer, pushed.id, "stripe_user"), settled);

    const corrected = await postStripe(billing, stripeEvent("evt_rejected", created + 3, "customer.subscription.updated", subscriptionObject(periodEnd)));
    assert.equal(corrected.status, 200);
    assert.equal(((await corrected.json()) as { applied: boolean }).applied, true);

    const flexible = stripeEvent("evt_flexible", created + 4, "customer.subscription.updated", {
      ...subscriptionObject(periodEnd),
      items: {
        object: "list",
        data: [
          { id: "si_shapes", object: "subscription_item", quantity: 1, price: { id: "price_pro" }, current_period_end: periodEnd },
          { id: "si_plus", object: "subscription_item", quantity: 1, price: { id: "price_plus" }, current_period_end: laterPeriod },
        ],
      },
    });
    const flexibleBody = JSON.parse(flexible) as { api_version: string };
    flexibleBody.api_version = "2026-10-29.endive";
    const moved = await postStripe(billing, JSON.stringify(flexibleBody));
    assert.equal(((await moved.json()) as { applied: boolean }).applied, true);
    const split = await subscriptionReading(getCustomer, pushed.id, "stripe_user");
    assert.equal(split.period, new Date(laterPeriod * 1000).toISOString());

    const failed = stripeEvent("evt_default_payment", created + 5, "invoice.payment_failed", {
      id: "in_shapes",
      object: "invoice",
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_shapes" } },
      attempt_count: 1,
      next_payment_attempt: created + 86_400,
      payments: {
        object: "list",
        data: [
          {
            id: "inpay_other",
            object: "invoice_payment",
            is_default: false,
            status: "open",
            payment: {
              type: "payment_intent",
              payment_intent: {
                id: "pi_other",
                latest_charge: "ch_other",
                last_payment_error: { code: "card_declined", decline_code: "stolen_card", payment_method_type: "card" },
              },
            },
          },
          {
            id: "inpay_default",
            object: "invoice_payment",
            is_default: true,
            status: "open",
            payment: {
              type: "payment_intent",
              payment_intent: {
                id: "pi_default",
                latest_charge: "ch_default",
                last_payment_error: { code: "card_declined", decline_code: "insufficient_funds", payment_method_type: "sepa_debit" },
              },
            },
          },
        ],
      },
    });
    const failing = await postStripe(billing, failed);
    assert.equal(((await failing.json()) as { applied: boolean }).applied, true);
    const retrying = await subscriptionReading(getCustomer, pushed.id, "stripe_user");
    assert.equal(retrying.recovery, "retrying");
    assert.equal(retrying.code, "insufficient_funds");

    const wrongCharge = await postStripe(
      billing,
      stripeEvent("evt_wrong_charge", created + 6, "charge.dispute.closed", {
        id: "dp_other",
        object: "dispute",
        status: "lost",
        charge: "ch_other",
        payment_intent: "pi_other",
      }),
    );
    assert.equal(wrongCharge.status, 500);
    assert.equal((await subscriptionReading(getCustomer, pushed.id, "stripe_user")).status, "past_due");

    const quote = await postStripe(
      billing,
      stripeEvent("evt_quote", created + 6, "invoice.paid", {
        id: "in_quote",
        object: "invoice",
        parent: { type: "quote_details", quote_details: { quote: "qt_shapes" } },
        payments: {
          data: [{ is_default: true, payment: { type: "payment_intent", payment_intent: { id: "pi_quote", latest_charge: "ch_quote" } } }],
        },
      }),
    );
    assert.equal(quote.status, 200);
    assert.equal(((await quote.json()) as { applied: boolean }).applied, false);
    assert.equal((await subscriptionReading(getCustomer, pushed.id, "stripe_user")).recovery, "retrying");

    const period = "2099-01-01T00:00:00.000Z";
    for (const subscription of [
      { store: "app_store", externalId: "orig_apple" },
      { store: "play", externalId: "token_play" },
      { store: "shopify", externalId: "gid://shopify/SubscriptionContract/1" },
      { store: "gumroad", externalId: "sub_gum" },
    ]) {
      const createdSubscription = await billing.handler(
        new Request("http://localhost/subscriptions", {
          method: "POST",
          headers: { authorization: "Bearer rm_secret_store_shapes", "content-type": "application/json" },
          body: JSON.stringify({ customerId: "ada", ...subscription, status: "active", currentPeriodEnd: period, items: [{ priceId: "pro_monthly" }] }),
        }),
      );
      assert.equal(createdSubscription.status, 200);
    }

    const appleV1 = await billing.handler(
      new Request("http://localhost/stores/app-store/webhook?key=rm_store_shapes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          notification_type: "CANCEL",
          password: "shared-secret",
          bid: "com.example.app",
          bvrs: "1.0",
          unified_receipt: { latest_receipt_info: [{ original_transaction_id: "orig_apple" }] },
        }),
      }),
    );
    assert.equal(appleV1.status, 400);

    const appleOld = await billing.handler(
      new Request("http://localhost/stores/app-store/webhook?key=rm_store_shapes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signedPayload: appleNotification(chain, {
            notificationType: "REVOKE",
            notificationUUID: "apple-version",
            version: "1.0",
            signedDate: Date.now(),
            data: {
              bundleId: "com.example.app",
              signedTransactionInfo: appleNotification(chain, { originalTransactionId: "orig_apple", expiresDate: Date.parse(period) }),
            },
          }),
        }),
      }),
    );
    assert.equal(appleOld.status, 400);
    assert.match(await appleOld.text(), /2\.0/);
    assert.equal(await storeStatus(getCustomer, pushed.id, "ada", "app_store"), "active");

    const appleCurrent = await billing.handler(
      new Request("http://localhost/stores/app-store/webhook?key=rm_store_shapes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signedPayload: appleNotification(chain, {
            notificationType: "DID_FAIL_TO_RENEW",
            subtype: "GRACE_PERIOD",
            notificationUUID: "apple-version",
            version: "2.0",
            signedDate: Date.now(),
            data: {
              bundleId: "com.example.app",
              environment: "Production",
              signedTransactionInfo: appleNotification(chain, { originalTransactionId: "orig_apple", expiresDate: Date.parse(period) }),
              signedRenewalInfo: appleNotification(chain, { originalTransactionId: "orig_apple", gracePeriodExpiresDate: Date.now() + 86_400_000 }),
            },
          }),
        }),
      }),
    );
    assert.equal(appleCurrent.status, 200);
    assert.equal(((await appleCurrent.json()) as { applied: boolean }).applied, true);
    assert.equal(await storeStatus(getCustomer, pushed.id, "ada", "app_store"), "past_due");

    playPurchases.push({
      kind: "androidpublisher#subscriptionPurchase",
      expiryTimeMillis: String(Date.parse(period)),
      paymentState: 1,
      autoRenewing: true,
    });
    const playV1 = await postPlay(billing, "play-shape", 2);
    assert.equal(playV1.status, 500);
    assert.equal(calls.some((url) => url.includes("/purchases/subscriptionsv2/tokens/token_play")), true);
    assert.equal(calls.some((url) => url.includes("/purchases/subscriptions/tokens/")), false);
    assert.equal(await storeStatus(getCustomer, pushed.id, "ada", "play"), "active");
    playPurchases.push({
      kind: "androidpublisher#subscriptionPurchaseV2",
      subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD",
      lineItems: [{ productId: "pro", expiryTime: "2099-06-01T00:00:00.000Z" }],
    });
    const playHeld = await postPlay(billing, "play-shape", 2);
    assert.equal(playHeld.status, 200);
    assert.equal(((await playHeld.json()) as { applied: boolean }).applied, true);
    const held = (await getCustomer(pushed.id, "ada"))?.subscriptions.find((subscription) => subscription.store === "play");
    assert.equal(held?.recovery?.state, "retrying");
    assert.equal(held?.recovery?.access, "stop");

    const restOnly = JSON.stringify({ id: 1, subscription_contract_id: 1, error_code: "CARD_DECLINED" });
    const restRejected = await postShopify(billing, restOnly, "shopify-shape", "2024-10");
    assert.equal(restRejected.status, 400);
    assert.equal(await storeStatus(getCustomer, pushed.id, "ada", "shopify"), "active");
    const shopifyBody = JSON.stringify({
      id: 1,
      admin_graphql_api_id: "gid://shopify/SubscriptionBillingAttempt/1",
      idempotency_key: "attempt-1",
      order_id: null,
      admin_graphql_api_order_id: null,
      subscription_contract_id: 1,
      admin_graphql_api_subscription_contract_id: "gid://shopify/SubscriptionContract/1",
      ready: true,
      error_message: "Insufficient funds",
      error_code: "INSUFFICIENT_FUNDS",
    });
    const shopifyApplied = await postShopify(billing, shopifyBody, "shopify-shape", "2024-10");
    assert.equal(shopifyApplied.status, 200);
    assert.equal(((await shopifyApplied.json()) as { applied: boolean }).applied, true);
    const shop = (await getCustomer(pushed.id, "ada"))?.subscriptions.find((subscription) => subscription.store === "shopify");
    assert.equal(shop?.recovery?.code, "INSUFFICIENT_FUNDS");

    gumroadBodies.push({ success: true });
    const gumroadMissing = await postGumroad(billing);
    assert.equal(gumroadMissing.status, 500);
    assert.equal(calls.some((url) => url.includes("https://api.gumroad.com/v2/subscribers/sub_gum")), true);
    assert.equal(await storeStatus(getCustomer, pushed.id, "ada", "gumroad"), "active");
    const wrongSeller = await billing.handler(
      new Request("http://localhost/stores/gumroad/webhook?key=rm_store_shapes", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ resource_name: "cancellation", seller_id: "seller_2", subscription_id: "sub_gum" }).toString(),
      }),
    );
    assert.equal(wrongSeller.status, 400);
    gumroadBodies.push({ success: true, subscribers: { status: "pending_failure", cancelled_at: null } });
    const gumroadApplied = await postGumroad(billing);
    assert.equal(gumroadApplied.status, 200);
    assert.equal(((await gumroadApplied.json()) as { applied: boolean }).applied, true);
    assert.equal((await getCustomer(pushed.id, "ada"))?.subscriptions.find((subscription) => subscription.store === "gumroad")?.recovery?.access, "retain");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(chain.dir, { recursive: true, force: true });
    await cleanup(sql);
    await (db.database as { $client: { end: () => Promise<void> } }).$client.end();
  }
});

function subscriptionObject(periodEnd: number) {
  return {
    id: "sub_shapes",
    object: "subscription",
    customer: "cus_shapes",
    status: "active",
    cancel_at_period_end: false,
    metadata: { customerId: "stripe_user" },
    items: {
      object: "list",
      data: [{ id: "si_shapes", object: "subscription_item", quantity: 1, price: { id: "price_pro" }, current_period_end: periodEnd }],
    },
  };
}

function stripeEvent(id: string, created: number, type: string, object: unknown) {
  return JSON.stringify({ api_version: "2026-09-30.endive", id, created, type, data: { object } });
}

async function subscriptionReading(
  getCustomer: (projectId: string, userId: string) => Promise<{ subscriptions: Array<{ status?: string; currentPeriodEnd?: string | null; cancelAtPeriodEnd?: boolean; recovery?: { state?: string; code?: string | null } | null }> } | null>,
  projectId: string,
  userId: string,
) {
  const subscription = (await getCustomer(projectId, userId))?.subscriptions[0];
  return {
    status: subscription?.status ?? "",
    period: subscription?.currentPeriodEnd ?? null,
    cancel: subscription?.cancelAtPeriodEnd ?? false,
    recovery: subscription?.recovery?.state ?? null,
    code: subscription?.recovery?.code ?? null,
  };
}

async function storeStatus(
  getCustomer: (projectId: string, userId: string) => Promise<{ subscriptions: Array<{ store?: string; status?: string }> } | null>,
  projectId: string,
  userId: string,
  store: string,
) {
  return (await getCustomer(projectId, userId))?.subscriptions.find((subscription) => subscription.store === store)?.status ?? "";
}

function postStripe(billing: { handler: (request: Request) => Promise<Response> }, raw: string) {
  return billing.handler(
    new Request("http://localhost/stores/stripe/webhook?key=rm_store_shapes", {
      method: "POST",
      headers: { "stripe-signature": stripeSign(raw), "content-type": "application/json" },
      body: raw,
    }),
  );
}

function stripeSign(raw: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", "whsec_test").update(`${timestamp}.${raw}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

function postPlay(billing: { handler: (request: Request) => Promise<Response> }, messageId: string, notificationType: number) {
  const raw = JSON.stringify({
    message: {
      messageId,
      data: Buffer.from(
        JSON.stringify({
          version: "1.0",
          packageName: "com.example.app",
          eventTimeMillis: String(Date.now()),
          subscriptionNotification: { version: "1.0", notificationType, purchaseToken: "token_play", subscriptionId: "pro" },
        }),
      ).toString("base64"),
    },
    subscription: "projects/example/subscriptions/play",
  });
  return billing.handler(
    new Request("http://localhost/stores/play/webhook?key=rm_store_shapes", {
      method: "POST",
      headers: { authorization: playAuthorization(), "content-type": "application/json" },
      body: raw,
    }),
  );
}

function postShopify(billing: { handler: (request: Request) => Promise<Response> }, raw: string, webhookId: string, apiVersion: string) {
  return billing.handler(
    new Request("http://localhost/stores/shopify/webhook?key=rm_store_shapes", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-hmac-sha256": createHmac("sha256", "shpss_test").update(raw).digest("base64"),
        "x-shopify-topic": "subscription_billing_attempts/failure",
        "x-shopify-webhook-id": webhookId,
        "x-shopify-api-version": apiVersion,
        "x-shopify-shop-domain": "example.myshopify.com",
      },
      body: raw,
    }),
  );
}

function postGumroad(billing: { handler: (request: Request) => Promise<Response> }) {
  return billing.handler(
    new Request("http://localhost/stores/gumroad/webhook?key=rm_store_shapes", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        resource_name: "sale",
        seller_id: "seller_1",
        subscription_id: "sub_gum",
        sale_id: "sale_shapes",
        sale_timestamp: "2026-10-01T00:00:00Z",
      }).toString(),
    }),
  );
}

function appleChain() {
  const dir = mkdtempSync(join(tmpdir(), "rainman-apple-"));
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "root.key");
  run("req", "-x509", "-new", "-key", "root.key", "-days", "2", "-subj", "/CN=Test Root", "-addext", "basicConstraints=critical,CA:TRUE", "-out", "root.pem");
  run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "mid.key");
  run("req", "-new", "-key", "mid.key", "-subj", "/CN=Test Intermediate", "-out", "mid.csr");
  run("x509", "-req", "-in", "mid.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial", "-days", "2", "-extfile", writeExt(dir, "mid.ext", "basicConstraints=critical,CA:TRUE\n1.2.840.113635.100.6.2.1=ASN1:NULL"), "-out", "mid.pem");
  run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "leaf.key");
  run("req", "-new", "-key", "leaf.key", "-subj", "/CN=Test Leaf", "-out", "leaf.csr");
  run("x509", "-req", "-in", "leaf.csr", "-CA", "mid.pem", "-CAkey", "mid.key", "-CAcreateserial", "-days", "2", "-extfile", writeExt(dir, "leaf.ext", "1.2.840.113635.100.6.11.1=ASN1:NULL"), "-out", "leaf.pem");
  return {
    dir,
    root: readFileSync(join(dir, "root.pem"), "utf8"),
    leaf: readFileSync(join(dir, "leaf.key"), "utf8"),
    x5c: ["leaf.pem", "mid.pem", "root.pem"].map((name) => {
      run("x509", "-in", name, "-outform", "DER", "-out", `${name}.der`);
      return readFileSync(join(dir, `${name}.der`)).toString("base64");
    }),
  };
}

function writeExt(dir: string, name: string, contents: string) {
  const path = join(dir, name);
  writeFileSync(path, `${contents}\n`);
  return path;
}

function appleNotification(chain: { leaf: string; x5c: string[] }, payload: Record<string, unknown>) {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", x5c: chain.x5c })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = cryptoSign("sha256", Buffer.from(`${header}.${body}`), { key: chain.leaf, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${header}.${body}.${signature}`;
}

async function cleanup(sql: { unsafe: (query: string) => Promise<unknown> }) {
  const tables = [
    "access_webhook_deliveries",
    "access_webhook_endpoints",
    "notice_outbox",
    "access_events",
    "entitlement_grants",
    "customer_store_accounts",
    "customer_price_links",
    "store_charges",
    "store_events",
    "subscriptions",
    "customers",
    "projects",
  ];
  for (const table of tables) {
    await sql.unsafe(
      `DELETE FROM ${table} WHERE ${table === "projects" ? "public_key" : "project_id"} ${
        table === "projects" ? "= 'rm_store_shapes'" : "IN (SELECT id FROM projects WHERE public_key = 'rm_store_shapes')"
      }`,
    );
  }
}
