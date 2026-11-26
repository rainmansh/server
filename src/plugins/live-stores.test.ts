import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { delimiter } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

const stripeWebhookSecret = "whsec_live_stripe";
const publicKeys = {
  stripe: "rm_live_stripe",
  apple: "rm_live_apple",
  play: "rm_live_play",
  shopify: "rm_live_shopify",
  gumroad: "rm_live_gumroad",
} as const;

describe("live store sandboxes", () => {
  test("a Stripe test clock opens, pauses, resumes, and fails a renewal", { skip: stripeSkip(), timeout: 240_000 }, async () => {
    const key = stripeKey();
    const { stripeApiVersion, stripeWebhookVersion } = await import("./stripe-webhook.ts");
    const { defineProject } = await import("@rain-man/schema");
    const { getCustomer, pushProject } = await import("@rain-man/db/internal/data");
    const { rainman } = await import("../rainman.ts");
    const { stripe } = await import("./stores.ts");
    const db = await openDatabase();
    const stripeApi = stripeClient(key);
    let clockId = "";
    let productId = "";
    try {
      await cleanup(db, publicKeys.stripe);
      const frozen = Math.floor(Date.now() / 1000);
      const clock = await stripeApi.send("POST", "/v1/test_helpers/test_clocks", { frozen_time: String(frozen), name: "rainman-live" });
      clockId = text(clock.id);
      const product = await stripeApi.send("POST", "/v1/products", { name: "Rainman live test", "metadata[rainman]": "live" });
      productId = text(product.id);
      const price = await stripeApi.send("POST", "/v1/prices", {
        product: productId,
        unit_amount: "500",
        currency: "usd",
        "recurring[interval]": "month",
      });
      const priceId = text(price.id);
      const customer = await stripeApi.send("POST", "/v1/customers", {
        test_clock: clockId,
        email: "rainman-live@example.com",
        "metadata[customerId]": "live_stripe_user",
      });
      const customerId = text(customer.id);
      const paymentMethod = await stripeApi.send("POST", "/v1/payment_methods", { type: "card", "card[token]": "tok_visa" });
      const paymentMethodId = text(paymentMethod.id);
      await stripeApi.send("POST", `/v1/payment_methods/${paymentMethodId}/attach`, { customer: customerId });
      await stripeApi.send("POST", `/v1/customers/${customerId}`, { "invoice_settings[default_payment_method]": paymentMethodId });
      const opened = await stripeApi.send("POST", "/v1/subscriptions", {
        customer: customerId,
        "items[0][price]": priceId,
        default_payment_method: paymentMethodId,
        "billing_mode[type]": "flexible",
        "metadata[customerId]": "live_stripe_user",
      });
      const subscriptionId = text(opened.id);
      const catalog = defineProject({
        id: "live_stripe",
        name: "Live Stripe",
        entitlements: [{ id: "pro", name: "Pro" }],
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
                mappings: [{ provider: "stripe", kind: "price", externalId: priceId }],
              },
            ],
          },
        ],
      });
      const pushed = await pushProject({
        organizationId: "self",
        project: catalog,
        publicKey: publicKeys.stripe,
        secretKey: "rm_secret_live_stripe",
        environment: "production",
      });
      const billing = rainman({ plugins: [stripe({ secretKey: key, webhookSecret: stripeWebhookSecret })] });
      const seen = new Set<string>();

      const active = await waitFor(`Stripe subscription ${subscriptionId} to become active`, async () => {
        const subscription = await stripeApi.send("GET", `/v1/subscriptions/${subscriptionId}`);
        return text(subscription.status) === "active" ? subscription : undefined;
      });
      const created = await waitFor("the Endive subscription event", async () =>
        unseenEvent(stripeApi, seen, subscriptionId, "active"),
      );
      assert.equal(
        stripeWebhookVersion(text(created.api_version)),
        true,
        `Stripe rendered this event as ${text(created.api_version)}. Set the test account API version to ${stripeApiVersion}.`,
      );
      const applied = await postStripe(billing, created);
      assert.equal(applied.status, 200);
      assert.equal(((await applied.json()) as { applied: boolean }).applied, true);
      const period = periodEnd(active);
      assert.equal((await getCustomer(pushed.id, "live_stripe_user"))?.subscriptions[0]?.currentPeriodEnd, period);
      assert.equal(await entitled(billing, "rm_secret_live_stripe", "live_stripe_user"), true);

      await stripeApi.send("POST", `/v1/subscriptions/${subscriptionId}/pause`, {
        "bill_for[unused_time_from][type]": "now",
        "bill_for[outstanding_usage_through][type]": "none",
        invoicing_behavior: "pending_invoice_item",
      });
      const paused = await waitFor("the paused subscription event", async () => unseenEvent(stripeApi, seen, subscriptionId, "paused"));
      assert.equal(stripeWebhookVersion(text(paused.api_version)), true, `Stripe rendered this event as ${text(paused.api_version)}.`);
      const held = await postStripe(billing, paused);
      assert.equal(((await held.json()) as { applied: boolean }).applied, true);
      assert.equal((await getCustomer(pushed.id, "live_stripe_user"))?.subscriptions[0]?.status, "paused");
      assert.equal(await entitled(billing, "rm_secret_live_stripe", "live_stripe_user"), false);

      await stripeApi.send("POST", `/v1/subscriptions/${subscriptionId}/resume`, {
        payment_behavior: "resume_on_payment_success",
        "billing_cycle_anchor[type]": "now",
        proration_behavior: "create_prorations",
      });
      await waitFor(`Stripe subscription ${subscriptionId} to resume`, async () => {
        const subscription = await stripeApi.send("GET", `/v1/subscriptions/${subscriptionId}`);
        return text(subscription.status) === "active" ? subscription : undefined;
      });
      const resumed = await waitFor("the resumed subscription event", async () => unseenEvent(stripeApi, seen, subscriptionId, "active"));
      const restored = await postStripe(billing, resumed);
      assert.equal(((await restored.json()) as { applied: boolean }).applied, true);
      assert.equal(await entitled(billing, "rm_secret_live_stripe", "live_stripe_user"), true);

      const failing = await stripeApi.send("POST", "/v1/payment_methods", { type: "card", "card[token]": "tok_chargeCustomerFail" });
      const failingId = text(failing.id);
      await stripeApi.send("POST", `/v1/payment_methods/${failingId}/attach`, { customer: customerId });
      await stripeApi.send("POST", `/v1/subscriptions/${subscriptionId}`, { default_payment_method: failingId });
      const current = await stripeApi.send("GET", `/v1/subscriptions/${subscriptionId}`);
      const renewAt = itemPeriodEnd(current) + 120;
      await stripeApi.send("POST", `/v1/test_helpers/test_clocks/${clockId}/advance`, { frozen_time: String(renewAt) });
      await waitFor("the Stripe test clock", async () => {
        const reading = await stripeApi.send("GET", `/v1/test_helpers/test_clocks/${clockId}`);
        const status = text(reading.status);
        if (status === "internal_failure") throw new Error("Stripe could not advance the test clock.");
        return status === "ready" ? reading : undefined;
      });
      const renewed = await waitFor("the renewal to leave the subscription active", async () => {
        const subscription = await stripeApi.send("GET", `/v1/subscriptions/${subscriptionId}`);
        const status = text(subscription.status);
        return status === "active" || status === "trialing" ? undefined : subscription;
      }, 60_000);
      const invoiceId = stripeId(renewed.latest_invoice);
      const failed = await waitFor("the failed invoice event", async () => unseenInvoiceEvent(stripeApi, seen, subscriptionId, invoiceId));
      assert.equal(stripeWebhookVersion(text(failed.api_version)), true, `Stripe rendered this event as ${text(failed.api_version)}.`);
      const failingEvent = await postStripe(billing, failed);
      assert.equal(((await failingEvent.json()) as { applied: boolean }).applied, true);
      const updated = await waitFor("the renewal subscription event", async () => unseenEvent(stripeApi, seen, subscriptionId));
      const renewal = await postStripe(billing, updated);
      assert.equal(((await renewal.json()) as { applied: boolean }).applied, true);
      const after = (await getCustomer(pushed.id, "live_stripe_user"))?.subscriptions[0];
      const stripeStatus = text(renewed.status);
      if (stripeStatus === "past_due") {
        assert.equal(after?.recovery?.state, "retrying");
        assert.equal(await entitled(billing, "rm_secret_live_stripe", "live_stripe_user"), true);
      } else if (stripeStatus === "unpaid") {
        assert.equal(after?.status, "past_due");
        assert.equal(after?.recovery?.state, "exhausted");
        assert.equal(await entitled(billing, "rm_secret_live_stripe", "live_stripe_user"), false);
      } else if (stripeStatus === "incomplete" || stripeStatus === "paused") {
        assert.equal(after?.status, "paused");
        assert.equal(await entitled(billing, "rm_secret_live_stripe", "live_stripe_user"), false);
      } else {
        assert.fail(`Stripe left the renewal ${stripeStatus}.`);
      }
    } finally {
      if (clockId) await stripeApi.send("DELETE", `/v1/test_helpers/test_clocks/${clockId}`).catch(() => undefined);
      if (productId) await stripeApi.send("POST", `/v1/products/${productId}`, { active: "false" }).catch(() => undefined);
      await cleanup(db, publicKeys.stripe);
    }
  });

  test("an App Store sandbox notification verifies as version 2.0", { skip: appleSkip(), timeout: 60_000 }, async () => {
    const { verifyStoreJws, appleRootCertificate } = await import("./app-store-webhook.ts");
    const { defineProject } = await import("@rain-man/schema");
    const { pushProject } = await import("@rain-man/db/internal/data");
    const { rainman } = await import("../rainman.ts");
    const { appStore } = await import("./stores.ts");
    const db = await openDatabase();
    const issuerId = env("APP_STORE_ISSUER_ID");
    const keyId = env("APP_STORE_KEY_ID");
    const bundleId = env("APP_STORE_BUNDLE_ID");
    const privateKey = material("APP_STORE_PRIVATE_KEY");
    try {
      await cleanup(db, publicKeys.apple);
      const catalog = defineProject({
        id: "live_apple",
        name: "Live App Store",
        entitlements: [{ id: "pro", name: "Pro" }],
        products: [
          {
            id: "pro",
            name: "Pro",
            entitlements: [{ entitlementId: "pro" }],
            prices: [{ id: "pro_monthly", amount: 500, currency: "USD", type: "recurring", interval: "month" }],
          },
        ],
      });
      await pushProject({
        organizationId: "self",
        project: catalog,
        publicKey: publicKeys.apple,
        secretKey: "rm_secret_live_apple",
        environment: "production",
      });
      const token = appleJwt(issuerId, keyId, privateKey, bundleId);
      const requested = await appleSend(token, "POST", "/inApps/v1/notifications/test");
      const testToken = text(requested.testNotificationToken);
      assert.ok(testToken, "Apple did not return a test notification token.");
      const status = await waitFor("Apple's test notification", async () => {
        const reading = await appleSend(token, "GET", `/inApps/v1/notifications/test/${encodeURIComponent(testToken)}`);
        return text(reading.signedPayload) ? reading : undefined;
      }, 30_000);
      const signedPayload = text(status.signedPayload);
      const billing = rainman({ plugins: [appStore({ bundleId, issuerId, keyId, privateKey })] });
      const response = await billing.handler(
        new Request(`http://localhost/stores/app-store/webhook?key=${publicKeys.apple}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ signedPayload }),
        }),
      );
      const body = await response.json() as { applied?: boolean; error?: string };
      assert.equal(response.status, 200, body.error ?? "");
      assert.equal(body.applied, false);

      const originalTransactionId = env("APP_STORE_ORIGINAL_TRANSACTION_ID");
      if (!originalTransactionId) return;
      const history = await appleSend(token, "GET", `/inApps/v1/subscriptions/${encodeURIComponent(originalTransactionId)}`);
      const groups = Array.isArray(history.data) ? history.data : [];
      const signed = groups.flatMap((group) => {
        const last = group && typeof group === "object" && "lastTransactions" in group ? group.lastTransactions : [];
        return Array.isArray(last) ? last : [];
      }).flatMap((entry) => {
        if (!entry || typeof entry !== "object" || !("signedTransactionInfo" in entry)) return [];
        const value = text(entry.signedTransactionInfo);
        return value ? [value] : [];
      });
      assert.ok(signed[0], "Apple did not return a signed transaction for that original transaction id.");
      const transaction = verifyStoreJws(signed[0], appleRootCertificate);
      assert.equal(text(transaction.originalTransactionId), originalTransactionId);
    } finally {
      await cleanup(db, publicKeys.apple);
    }
  });

  test("Play subscriptionsv2 is the subscription Rainman stores", { skip: playSkip(), timeout: 60_000 }, async () => {
    const { defineProject } = await import("@rain-man/schema");
    const { getCustomer, pushProject } = await import("@rain-man/db/internal/data");
    const { rainman } = await import("../rainman.ts");
    const { play } = await import("./stores.ts");
    const db = await openDatabase();
    const serviceAccount = material("PLAY_SERVICE_ACCOUNT");
    const packageName = env("PLAY_PACKAGE_NAME");
    const purchaseToken = env("PLAY_PURCHASE_TOKEN") || "rainman-live-probe";
    const probe = purchaseToken === "rainman-live-probe";
    try {
      await cleanup(db, publicKeys.play);
      const account = JSON.parse(serviceAccount) as { client_email?: string; private_key?: string };
      const accessToken = await playAccessToken(text(account.client_email), text(account.private_key));
      const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`;
      const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
      if (probe) {
        assert.ok(response.status === 400 || response.status === 404, `Play rejected the service account with ${response.status}.`);
        return;
      }
      assert.equal(response.status, 200, "Play did not return that subscription.");
      const purchase = (await response.json()) as { subscriptionState?: string; lineItems?: Array<{ expiryTime?: string }> };
      const state = text(purchase.subscriptionState);
      const catalog = defineProject({
        id: "live_play",
        name: "Live Play",
        entitlements: [{ id: "pro", name: "Pro" }],
        products: [
          {
            id: "pro",
            name: "Pro",
            entitlements: [{ entitlementId: "pro" }],
            prices: [{ id: "pro_monthly", amount: 500, currency: "USD", type: "recurring", interval: "month" }],
          },
        ],
      });
      const pushed = await pushProject({
        organizationId: "self",
        project: catalog,
        publicKey: publicKeys.play,
        secretKey: "rm_secret_live_play",
        environment: "production",
      });
      const pushKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pushAudience = "https://example.com/stores/play/webhook";
      const pushServiceAccount = "pubsub@example.iam.gserviceaccount.com";
      const billing = rainman({
        plugins: [
          play({
            packageName,
            serviceAccount,
            pushAudience,
            pushServiceAccount,
            pushCertificate: pushKeys.publicKey.export({ type: "spki", format: "pem" }).toString(),
          }),
        ],
      });
      const opened = await billing.handler(
        new Request("http://localhost/subscriptions", {
          method: "POST",
          headers: { authorization: "Bearer rm_secret_live_play", "content-type": "application/json" },
          body: JSON.stringify({
            customerId: "live_play_user",
            store: "play",
            externalId: purchaseToken,
            status: "active",
            currentPeriodEnd: "2099-01-01T00:00:00.000Z",
            items: [{ priceId: "pro_monthly" }],
          }),
        }),
      );
      assert.equal(opened.status, 200);
      const notice = JSON.stringify({
        version: "1.0",
        packageName,
        eventTimeMillis: String(Date.now()),
        subscriptionNotification: { version: "1.0", notificationType: 2, purchaseToken, subscriptionId: "pro" },
      });
      const delivered = await billing.handler(
        new Request(`http://localhost/stores/play/webhook?key=${publicKeys.play}`, {
          method: "POST",
          headers: {
            authorization: playAuthorization(pushKeys.privateKey, pushAudience, pushServiceAccount),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            message: { messageId: `play-live-${Date.now()}`, data: Buffer.from(notice).toString("base64") },
            subscription: "projects/rainman/subscriptions/play",
          }),
        }),
      );
      const body = await delivered.json() as { applied?: boolean; error?: string };
      assert.equal(delivered.status, 200, body.error ?? "");
      assert.equal(body.applied, true);
      const stored = (await getCustomer(pushed.id, "live_play_user"))?.subscriptions[0];
      const expected = playExpectation(state);
      assert.equal(stored?.status, expected.status, state);
      assert.equal(stored?.recovery?.access ?? null, expected.access, state);
    } finally {
      await cleanup(db, publicKeys.play);
    }
  });

  test("a Shopify CLI sample billing attempt updates the contract", { skip: shopifySkip(), timeout: 60_000 }, async () => {
    const { defineProject } = await import("@rain-man/schema");
    const { getCustomer, pushProject } = await import("@rain-man/db/internal/data");
    const { rainman } = await import("../rainman.ts");
    const { shopify } = await import("./stores.ts");
    const db = await openDatabase();
    const secret = env("SHOPIFY_API_SECRET") || env("SHOPIFY_WEBHOOK_SECRET");
    const shop = env("SHOPIFY_SHOP") || "rainman-live.myshopify.com";
    const accessToken = env("SHOPIFY_ACCESS_TOKEN") || "shpat_live_unused";
    try {
      await cleanup(db, publicKeys.shopify);
      const catalog = defineProject({
        id: "live_shopify",
        name: "Live Shopify",
        entitlements: [{ id: "pro", name: "Pro" }],
        products: [
          {
            id: "pro",
            name: "Pro",
            entitlements: [{ entitlementId: "pro" }],
            prices: [{ id: "pro_monthly", amount: 500, currency: "USD", type: "recurring", interval: "month" }],
          },
        ],
      });
      const pushed = await pushProject({
        organizationId: "self",
        project: catalog,
        publicKey: publicKeys.shopify,
        secretKey: "rm_secret_live_shopify",
        environment: "production",
      });
      const billing = rainman({
        plugins: [shopify({ shop, accessToken, webhookSecret: secret })],
      });
      const captured: Array<{ raw: Buffer; headers: Record<string, string | string[] | undefined>; url: string }> = [];
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const raw = Buffer.concat(chunks);
        captured.push({ raw, headers: request.headers, url: request.url ?? "/" });
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ received: false }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      try {
        const target = `http://127.0.0.1:${port}/stores/shopify/webhook?key=${publicKeys.shopify}`;
        try {
          await triggerShopify(secret, target);
        } catch (error) {
          if (!captured[0]) throw error;
        }
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      }
      const delivery = captured[0];
      assert.ok(delivery, "Shopify CLI did not deliver a webhook.");
      const version = header(delivery.headers, "x-shopify-api-version");
      assert.match(version, /^\d{4}-\d{2}$/);
      const payload = JSON.parse(delivery.raw.toString("utf8")) as {
        admin_graphql_api_subscription_contract_id?: string;
        admin_graphql_api_id?: string;
        error_code?: string;
      };
      const externalId = (payload.admin_graphql_api_subscription_contract_id || payload.admin_graphql_api_id || "").trim();
      assert.ok(externalId.startsWith("gid://shopify/"), "Shopify did not send a GraphQL contract id.");
      const opened = await billing.handler(
        new Request("http://localhost/subscriptions", {
          method: "POST",
          headers: { authorization: "Bearer rm_secret_live_shopify", "content-type": "application/json" },
          body: JSON.stringify({
            customerId: "live_shopify_user",
            store: "shopify",
            externalId,
            status: "active",
            currentPeriodEnd: "2099-01-01T00:00:00.000Z",
            items: [{ priceId: "pro_monthly" }],
          }),
        }),
      );
      assert.equal(opened.status, 200);
      const replay = await billing.handler(shopifyRequest(delivery, secret));
      const body = await replay.json() as { applied?: boolean; error?: string };
      assert.equal(replay.status, 200, body.error ?? "");
      assert.equal(body.applied, true);
      const stored = (await getCustomer(pushed.id, "live_shopify_user"))?.subscriptions[0];
      if (payload.error_code) assert.equal(stored?.recovery?.code, payload.error_code);
      else assert.equal(stored?.status, "active");
    } finally {
      await cleanup(db, publicKeys.shopify);
    }
  });

  test("a Gumroad v2 subscriber ping matches the live subscriber", { skip: gumroadSkip(), timeout: 60_000 }, async () => {
    const { defineProject } = await import("@rain-man/schema");
    const { getCustomer, pushProject } = await import("@rain-man/db/internal/data");
    const { rainman } = await import("../rainman.ts");
    const { gumroad } = await import("./stores.ts");
    const db = await openDatabase();
    const accessToken = env("GUMROAD_ACCESS_TOKEN");
    const sellerId = env("GUMROAD_SELLER_ID");
    const subscriptionId = env("GUMROAD_SUBSCRIPTION_ID");
    try {
      await cleanup(db, publicKeys.gumroad);
      const subscriberUrl = new URL(`https://api.gumroad.com/v2/subscribers/${encodeURIComponent(subscriptionId)}`);
      subscriberUrl.searchParams.set("access_token", accessToken);
      const subscriberResponse = await fetch(subscriberUrl);
      assert.equal(subscriberResponse.status, 200, "Gumroad did not return that subscriber.");
      const subscriberBody = (await subscriberResponse.json()) as { success?: boolean; subscribers?: { status?: string } | Array<{ status?: string }> };
      const subscriber = Array.isArray(subscriberBody.subscribers) ? subscriberBody.subscribers[0] : subscriberBody.subscribers;
      const status = text(subscriber?.status);
      assert.equal(subscriberBody.success, true);
      const catalog = defineProject({
        id: "live_gumroad",
        name: "Live Gumroad",
        entitlements: [{ id: "pro", name: "Pro" }],
        products: [
          {
            id: "pro",
            name: "Pro",
            entitlements: [{ entitlementId: "pro" }],
            prices: [{ id: "pro_monthly", amount: 500, currency: "USD", type: "recurring", interval: "month" }],
          },
        ],
      });
      const pushed = await pushProject({
        organizationId: "self",
        project: catalog,
        publicKey: publicKeys.gumroad,
        secretKey: "rm_secret_live_gumroad",
        environment: "production",
      });
      const billing = rainman({ plugins: [gumroad({ accessToken, sellerId })] });
      const opened = await billing.handler(
        new Request("http://localhost/subscriptions", {
          method: "POST",
          headers: { authorization: "Bearer rm_secret_live_gumroad", "content-type": "application/json" },
          body: JSON.stringify({
            customerId: "live_gumroad_user",
            store: "gumroad",
            externalId: subscriptionId,
            status: "active",
            currentPeriodEnd: "2099-01-01T00:00:00.000Z",
            items: [{ priceId: "pro_monthly" }],
          }),
        }),
      );
      assert.equal(opened.status, 200);
      const ping = await billing.handler(
        new Request(`http://localhost/stores/gumroad/webhook?key=${publicKeys.gumroad}`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            resource_name: "sale",
            seller_id: sellerId,
            subscription_id: subscriptionId,
            sale_id: `sale_live_${Date.now()}`,
            sale_timestamp: new Date().toISOString(),
          }).toString(),
        }),
      );
      const body = await ping.json() as { applied?: boolean; error?: string };
      assert.equal(ping.status, 200, body.error ?? "");
      const stored = (await getCustomer(pushed.id, "live_gumroad_user"))?.subscriptions[0];
      const expected = gumroadExpectation(status);
      if (!expected) {
        assert.equal(body.applied, false);
        assert.equal(stored?.status, "active");
        return;
      }
      assert.equal(body.applied, true);
      assert.equal(stored?.status, expected.status, status);
      assert.equal(stored?.recovery?.access ?? null, expected.access, status);
    } finally {
      await cleanup(db, publicKeys.gumroad);
    }
  });
});

function stripeSkip() {
  const key = stripeKey();
  if (!key) return "Set STRIPE_TEST_SECRET_KEY to an sk_test_ or rk_test_ key.";
  if (!/^(?:sk|rk)_test_/.test(key)) return "The live store suite uses a Stripe test key.";
  return false;
}

function appleSkip() {
  if (!env("APP_STORE_ISSUER_ID") || !env("APP_STORE_KEY_ID") || !env("APP_STORE_BUNDLE_ID") || !env("APP_STORE_PRIVATE_KEY")) {
    return "Set APP_STORE_ISSUER_ID, APP_STORE_KEY_ID, APP_STORE_BUNDLE_ID, and APP_STORE_PRIVATE_KEY.";
  }
  return false;
}

function playSkip() {
  if (!env("PLAY_SERVICE_ACCOUNT") || !env("PLAY_PACKAGE_NAME")) return "Set PLAY_SERVICE_ACCOUNT and PLAY_PACKAGE_NAME.";
  return false;
}

function shopifySkip() {
  const secret = env("SHOPIFY_API_SECRET") || env("SHOPIFY_WEBHOOK_SECRET");
  if (!secret) return "Set SHOPIFY_API_SECRET to the app client secret.";
  if (!shopifyBin()) return "Install the Shopify CLI and log in before running this suite.";
  return false;
}

function gumroadSkip() {
  if (!env("GUMROAD_ACCESS_TOKEN") || !env("GUMROAD_SELLER_ID") || !env("GUMROAD_SUBSCRIPTION_ID")) {
    return "Set GUMROAD_ACCESS_TOKEN, GUMROAD_SELLER_ID, and GUMROAD_SUBSCRIPTION_ID.";
  }
  return false;
}

function stripeKey() {
  return env("STRIPE_TEST_SECRET_KEY") || env("STRIPE_SECRET_KEY");
}

function env(name: string) {
  return process.env[name]?.trim() ?? "";
}

function material(name: string) {
  const value = env(name);
  if (!value) return "";
  if (value.includes("BEGIN") || value.startsWith("{")) return value.replace(/\\n/g, "\n");
  if (existsSync(value)) return readFileSync(value, "utf8");
  return value.replace(/\\n/g, "\n");
}

function stripeClient(key: string) {
  return {
    async send(method: string, path: string, fields?: Record<string, string>) {
      const body = fields ? new URLSearchParams(fields) : undefined;
      const response = await fetch(`https://api.stripe.com${path}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          "stripe-version": "2026-09-30.endive",
          ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        },
        body,
      });
      const payload = (await response.json().catch(() => ({}))) as StripeRecord;
      if (!response.ok) {
        const error = payload.error && typeof payload.error === "object" ? text((payload.error as StripeRecord).message) : "";
        throw new Error(error || `Stripe ${method} ${path} returned ${response.status}.`);
      }
      return payload;
    },
  };
}

async function unseenEvent(stripeApi: ReturnType<typeof stripeClient>, seen: Set<string>, subscriptionId: string, status?: string) {
  const types = ["customer.subscription.created", "customer.subscription.updated", "customer.subscription.paused", "customer.subscription.resumed"];
  let found: StripeRecord | undefined;
  for (const type of types) {
    const page = await stripeApi.send("GET", `/v1/events?type=${encodeURIComponent(type)}&limit=20`);
    for (const event of events(page)) {
      const object = record(event.data);
      const subscription = record(object?.object);
      const id = text(event.id);
      if (!id || seen.has(id) || text(subscription?.id) !== subscriptionId) continue;
      if (status && text(subscription?.status) !== status) continue;
      if (!found || number(event.created) >= number(found.created)) found = event;
    }
  }
  if (found) seen.add(text(found.id));
  return found;
}

async function unseenInvoiceEvent(stripeApi: ReturnType<typeof stripeClient>, seen: Set<string>, subscriptionId: string, invoiceId: string) {
  const page = await stripeApi.send("GET", "/v1/events?type=invoice.payment_failed&limit=20");
  const found = events(page).find((event) => {
    const id = text(event.id);
    const invoice = record(record(event.data)?.object);
    if (!id || seen.has(id) || !invoice) return false;
    const parent = record(invoice.parent);
    const details = record(parent?.subscription_details);
    const linked = stripeId(details?.subscription) || stripeId(invoice.subscription);
    return text(invoice.id) === invoiceId || linked === subscriptionId;
  });
  if (found) seen.add(text(found.id));
  return found;
}

function postStripe(billing: { handler: (request: Request) => Promise<Response> }, event: StripeRecord) {
  const raw = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", stripeWebhookSecret).update(`${timestamp}.${raw}`).digest("hex");
  return billing.handler(
    new Request(`http://localhost/stores/stripe/webhook?key=${publicKeys.stripe}`, {
      method: "POST",
      headers: { "stripe-signature": `t=${timestamp},v1=${digest}`, "content-type": "application/json" },
      body: raw,
    }),
  );
}

async function entitled(billing: { handler: (request: Request) => Promise<Response> }, secret: string, userId: string) {
  const response = await billing.handler(
    new Request("http://localhost/access", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ customerId: userId }),
    }),
  );
  const body = (await response.json()) as { entitlements?: string[] };
  return body.entitlements?.includes("pro") === true;
}

function playAuthorization(privateKey: KeyObject, audience: string, email: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claim = Buffer.from(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud: audience,
      email,
      email_verified: true,
      iat: now,
      exp: now + 3600,
    }),
  ).toString("base64url");
  const unsigned = `${header}.${claim}`;
  const signature = cryptoSign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url");
  return `Bearer ${unsigned}.${signature}`;
}

function appleJwt(issuerId: string, keyId: string, privateKey: string, bundleId: string) {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" })).toString("base64url");
  const issued = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    iss: issuerId,
    iat: issued,
    exp: issued + 300,
    aud: "appstoreconnect-v1",
    bid: bundleId,
  })).toString("base64url");
  const unsigned = `${header}.${payload}`;
  const signature = cryptoSign("SHA256", Buffer.from(unsigned), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${unsigned}.${signature}`;
}

async function appleSend(token: string, method: string, path: string) {
  const response = await fetch(`https://api.storekit-sandbox.apple.com${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });
  const payload = (await response.json().catch(() => ({}))) as StripeRecord;
  if (!response.ok) throw new Error(text(payload.errorMessage) || `Apple ${method} ${path} returned ${response.status}.`);
  return payload;
}

async function playAccessToken(clientEmail: string, privateKey: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claim = Buffer.from(JSON.stringify({
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })).toString("base64url");
  const unsigned = `${header}.${claim}`;
  const signature = cryptoSign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });
  const token = (await response.json()) as { access_token?: string };
  if (!response.ok || !token.access_token) throw new Error("Play did not return an access token.");
  return token.access_token;
}

function playExpectation(state: string) {
  if (state === "SUBSCRIPTION_STATE_ACTIVE") return { status: "active", access: null };
  if (state === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD") return { status: "past_due", access: "until" };
  if (state === "SUBSCRIPTION_STATE_ON_HOLD") return { status: "past_due", access: "stop" };
  if (state === "SUBSCRIPTION_STATE_PAUSED" || state === "SUBSCRIPTION_STATE_PENDING") return { status: "paused", access: null };
  if (state === "SUBSCRIPTION_STATE_CANCELED") return { status: "canceled", access: null };
  if (state === "SUBSCRIPTION_STATE_EXPIRED" || state === "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED") return { status: "expired", access: null };
  return { status: state, access: null };
}

function gumroadExpectation(status: string) {
  if (status === "alive") return { status: "active", access: null };
  if (status === "pending_failure") return { status: "past_due", access: "retain" };
  if (status === "payment_method_update_required") return { status: "past_due", access: "retain" };
  if (status === "failed_payment") return { status: "past_due", access: "stop" };
  if (status === "pending_cancellation" || status === "cancelled") return { status: "canceled", access: null };
  if (status === "fixed_subscription_period_ended") return { status: "expired", access: null };
  return null;
}

async function triggerShopify(secret: string, address: string) {
  const bin = shopifyBin();
  const args = ["app", "webhook", "trigger", "--topic", "subscription_billing_attempts/failure", "--address", address, "--delivery-method", "http", "--client-secret", secret];
  const childEnv = { ...process.env, SHOPIFY_API_SECRET: secret, SHOPIFY_FLAG_CLIENT_SECRET: secret };
  try {
    await execFileAsync(bin, args, { env: childEnv, timeout: 45_000 });
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
    if (!stderr.includes("Nonexistent flag")) throw error;
    await execFileAsync(bin, args.filter((arg) => arg !== "--client-secret" && arg !== secret), { env: childEnv, timeout: 45_000 });
  }
}

function shopifyBin() {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = `${dir}${dir.endsWith("/") ? "" : "/"}shopify`;
    if (existsSync(candidate)) return candidate;
  }
  return "";
}

function shopifyRequest(
  delivery: { raw: Buffer; headers: Record<string, string | string[] | undefined>; url: string },
  secret: string,
) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(delivery.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(", "));
  }
  if (!headers.get("x-shopify-hmac-sha256")) {
    headers.set("x-shopify-hmac-sha256", createHmac("sha256", secret).update(delivery.raw).digest("base64"));
  }
  return new Request(`http://localhost${delivery.url}`, { method: "POST", headers, body: new Uint8Array(delivery.raw) });
}

function header(headers: Record<string, string | string[] | undefined>, name: string) {
  const value = headers[name];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

async function openDatabase() {
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  type Sql = { unsafe: (query: string) => Promise<Array<{ name?: string }>> };
  const sql = (db.database as { $client: Sql }).$client;
  const rows = await sql.unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}".`);
  await migrateDatabase();
  return sql;
}

async function cleanup(sql: { unsafe: (query: string) => Promise<unknown> }, publicKey: string) {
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
        table === "projects" ? `= '${publicKey}'` : `IN (SELECT id FROM projects WHERE public_key = '${publicKey}')`
      }`,
    );
  }
}

async function waitFor<T>(label: string, read: () => Promise<T | undefined>, timeoutMs = 90_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`${label} was not ready.`);
}

function periodEnd(subscription: StripeRecord) {
  const ends = (record(subscription.items)?.data as unknown[] | undefined)?.flatMap((item) => {
    const recordItem = record(item);
    return typeof recordItem?.current_period_end === "number" ? [recordItem.current_period_end] : [];
  }) ?? [];
  assert.ok(ends.length > 0, "Stripe did not return current_period_end on a subscription item.");
  return new Date(Math.max(...ends) * 1000).toISOString();
}

function itemPeriodEnd(subscription: StripeRecord) {
  const ends = (record(subscription.items)?.data as unknown[] | undefined)?.flatMap((item) => {
    const recordItem = record(item);
    return typeof recordItem?.current_period_end === "number" ? [recordItem.current_period_end] : [];
  }) ?? [];
  assert.ok(ends.length > 0, "Stripe did not return current_period_end on a subscription item.");
  return Math.max(...ends);
}

function events(page: StripeRecord) {
  return Array.isArray(page.data) ? page.data.flatMap((entry) => (record(entry) ? [record(entry) as StripeRecord] : [])) : [];
}

function record(value: unknown) {
  return value && typeof value === "object" ? value as StripeRecord : undefined;
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stripeId(value: unknown) {
  if (typeof value === "string") return value;
  return text(record(value)?.id);
}

type StripeRecord = Record<string, unknown>;
