import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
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
  const signature = sign("RSA-SHA256", Buffer.from(unsigned), playPushKeys.privateKey).toString("base64url");
  return `Bearer ${unsigned}.${signature}`;
}

test("store webhooks reconcile each merchant into the same billing record", async () => {
  const { defineProject } = await import("@rain-man/schema");
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { getCustomer, pushProject } = await import("@rain-man/db/internal/data");
  const { rainman } = await import("../rainman.ts");
  const { appStore, gumroad, play, shopify } = await import("./stores.ts");

  type Sql = { unsafe: (query: string, params?: unknown[]) => Promise<Array<{ name?: string }>> };
  const sql = (db.database as { $client: Sql }).$client;
  const rows = await sql.unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}".`);
  await migrateDatabase();

  const chain = appleChain();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccount = JSON.stringify({
    client_email: "play@example.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  const calls: string[] = [];
  const voidedTokens = new Set<string>();
  let productState = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.test" });
    if (url.includes("/purchases/subscriptionsv2/tokens/")) {
      return Response.json({
        subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD",
        lineItems: [{ expiryTime: "2099-06-01T00:00:00.000Z" }],
      });
    }
    if (url.includes("/purchases/voidedpurchases")) {
      return Response.json({ voidedPurchases: [...voidedTokens].map((purchaseToken) => ({ purchaseToken })) });
    }
    if (url.includes("/purchases/products/")) return Response.json({ purchaseState: productState });
    if (url.includes("/v2/subscribers/")) {
      return Response.json({ success: true, subscribers: { status: "pending_failure", cancelled_at: null } });
    }
    if (url.includes("/v2/sales/")) {
      return Response.json({ success: true, sale: { refunded: true, subscription_id: "sub_gum" } });
    }
    return originalFetch(input, init);
  };

  const catalog = defineProject({
    id: "store_plugins",
    name: "Store plugins",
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

  try {
    await cleanup(sql);
    const pushed = await pushProject({
      organizationId: "self",
      project: catalog,
      publicKey: "rm_stores_plugin",
      secretKey: "rm_secret_stores_plugin",
      environment: "production",
    });
    const billing = rainman({
      plugins: [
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

    const unsigned = await billing.handler(
      new Request("http://localhost/stores/shopify/webhook?key=rm_stores_plugin", {
        method: "POST",
        headers: { "x-shopify-hmac-sha256": "nope", "content-type": "application/json" },
        body: "{}",
      }),
    );
    assert.equal(unsigned.status, 400);

    const periodEnd = "2099-01-01T00:00:00.000Z";
    for (const subscription of [
      { store: "app_store", externalId: "orig_apple" },
      { store: "play", externalId: "token_play" },
      { store: "shopify", externalId: "gid://shopify/SubscriptionContract/1" },
      { store: "gumroad", externalId: "sub_gum" },
    ]) {
      const opened = await billing.handler(
        new Request("http://localhost/subscriptions", {
          method: "POST",
          headers: { authorization: "Bearer rm_secret_stores_plugin", "content-type": "application/json" },
          body: JSON.stringify({
            customerId: "ada",
            ...subscription,
            status: "active",
            currentPeriodEnd: periodEnd,
            items: [{ priceId: "pro_monthly" }],
          }),
        }),
      );
      assert.equal(opened.status, 200);
    }

    const graceEnd = Date.now() + 86_400_000;
    const apple = appleNotification(chain, {
      notificationType: "DID_FAIL_TO_RENEW",
      subtype: "GRACE_PERIOD",
      notificationUUID: "apple-grace",
      version: "2.0",
      signedDate: Date.now(),
      data: {
        bundleId: "com.example.app",
        signedTransactionInfo: appleNotification(chain, {
          originalTransactionId: "orig_apple",
          expiresDate: Date.parse(periodEnd),
        }),
        signedRenewalInfo: appleNotification(chain, {
          originalTransactionId: "orig_apple",
          gracePeriodExpiresDate: graceEnd,
        }),
      },
    });
    const appleApplied = await billing.handler(
      new Request("http://localhost/stores/app-store/webhook?key=rm_stores_plugin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signedPayload: apple }),
      }),
    );
    assert.equal(appleApplied.status, 200);
    assert.equal(((await appleApplied.json()) as { applied: boolean }).applied, true);

    const playBody = JSON.stringify({
      message: {
        messageId: "play-hold",
        data: Buffer.from(
          JSON.stringify({
            packageName: "com.example.app",
            eventTimeMillis: String(Date.now()),
            subscriptionNotification: { notificationType: 5, purchaseToken: "token_play", subscriptionId: "pro" },
          }),
        ).toString("base64"),
      },
    });
    const playApplied = await billing.handler(
      new Request("http://localhost/stores/play/webhook?key=rm_stores_plugin", {
        method: "POST",
        headers: { authorization: playAuthorization(), "content-type": "application/json" },
        body: playBody,
      }),
    );
    assert.equal(playApplied.status, 200);
    assert.equal(((await playApplied.json()) as { applied: boolean }).applied, true);
    assert.equal(calls.some((url) => url.includes("tokens/token_play")), true);

    const shopifyBody = JSON.stringify({
      admin_graphql_api_subscription_contract_id: "gid://shopify/SubscriptionContract/1",
      error_code: "INSUFFICIENT_FUNDS",
    });
    const shopifyApplied = await billing.handler(
      new Request("http://localhost/stores/shopify/webhook?key=rm_stores_plugin", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shopify-hmac-sha256": createHmac("sha256", "shpss_test").update(shopifyBody).digest("base64"),
          "x-shopify-topic": "subscription_billing_attempts/failure",
          "x-shopify-webhook-id": "shopify-fail",
        },
        body: shopifyBody,
      }),
    );
    assert.equal(shopifyApplied.status, 200);
    assert.equal(((await shopifyApplied.json()) as { applied: boolean }).applied, true);

    const gumroadApplied = await billing.handler(
      new Request("http://localhost/stores/gumroad/webhook?key=rm_stores_plugin", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          resource_name: "sale",
          seller_id: "seller_1",
          subscription_id: "sub_gum",
          sale_id: "sale_1",
        }).toString(),
      }),
    );
    assert.equal(gumroadApplied.status, 200);
    assert.equal(((await gumroadApplied.json()) as { applied: boolean }).applied, true);

    const profile = await getCustomer(pushed.id, "ada");
    const byStore = new Map(profile?.subscriptions.map((subscription) => [subscription.store, subscription]));
    assert.equal(byStore.get("app_store")?.status, "past_due");
    assert.equal(byStore.get("app_store")?.recovery?.access, "until");
    assert.equal(byStore.get("play")?.recovery?.access, "stop");
    assert.equal(byStore.get("play")?.recovery?.state, "retrying");
    assert.equal(byStore.get("shopify")?.recovery?.access, "grace");
    assert.equal(byStore.get("shopify")?.recovery?.code, "INSUFFICIENT_FUNDS");
    assert.equal(byStore.get("gumroad")?.recovery?.access, "retain");

    const refunded = await billing.handler(
      new Request("http://localhost/stores/gumroad/webhook?key=rm_stores_plugin", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          resource_name: "refund",
          seller_id: "seller_1",
          subscription_id: "sub_gum",
          sale_id: "sale_1",
        }).toString(),
      }),
    );
    assert.equal(refunded.status, 200);
    const after = await getCustomer(pushed.id, "ada");
    assert.equal(after?.subscriptions.find((subscription) => subscription.store === "gumroad")?.status, "refunded");

    await openPlay(billing, "token_void");
    const unlisted = await postPlay(billing, "play-void-missing", {
      voidedPurchaseNotification: { purchaseToken: "token_void", productType: 1, refundType: 1 },
    });
    assert.equal(unlisted.status, 500);
    assert.equal(calls.some((url) => url.includes("/purchases/voidedpurchases") && url.includes("type=1")), true);
    assert.equal(await playStatus(getCustomer, pushed.id, "token_void"), "active");
    voidedTokens.add("token_void");
    const listed = await postPlay(billing, "play-void-listed", {
      voidedPurchaseNotification: { purchaseToken: "token_void", productType: 1, refundType: 1 },
    });
    assert.equal(listed.status, 200);
    assert.equal(((await listed.json()) as { applied: boolean }).applied, true);
    assert.equal(await playStatus(getCustomer, pushed.id, "token_void"), "refunded");

    await openPlay(billing, "token_partial");
    const partial = await postPlay(billing, "play-void-partial", {
      voidedPurchaseNotification: { purchaseToken: "token_partial", productType: 1, refundType: 2 },
    });
    assert.equal(partial.status, 200);
    assert.equal(((await partial.json()) as { applied: boolean }).applied, false);
    assert.equal(await playStatus(getCustomer, pushed.id, "token_partial"), "active");

    await openPlay(billing, "token_once");
    const stillPurchased = await postPlay(billing, "play-once-open", {
      oneTimeProductNotification: { notificationType: 2, purchaseToken: "token_once", sku: "pro_once" },
    });
    assert.equal(stillPurchased.status, 500);
    assert.equal(calls.some((url) => url.includes("/purchases/products/pro_once/tokens/token_once")), true);
    assert.equal(await playStatus(getCustomer, pushed.id, "token_once"), "active");
    productState = 1;
    const canceled = await postPlay(billing, "play-once-canceled", {
      oneTimeProductNotification: { notificationType: 2, purchaseToken: "token_once", sku: "pro_once" },
    });
    assert.equal(canceled.status, 200);
    assert.equal(((await canceled.json()) as { applied: boolean }).applied, true);
    assert.equal(await playStatus(getCustomer, pushed.id, "token_once"), "refunded");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(chain.dir, { recursive: true, force: true });
    await cleanup(sql);
    await (db.database as { $client: { end: () => Promise<void> } }).$client.end();
  }
});

async function openPlay(billing: { handler: (request: Request) => Promise<Response> }, externalId: string) {
  const opened = await billing.handler(
    new Request("http://localhost/subscriptions", {
      method: "POST",
      headers: { authorization: "Bearer rm_secret_stores_plugin", "content-type": "application/json" },
      body: JSON.stringify({
        customerId: "ada",
        store: "play",
        externalId,
        status: "active",
        currentPeriodEnd: new Date(Date.now() + 86_400_000).toISOString(),
        items: [{ priceId: "pro_monthly" }],
      }),
    }),
  );
  assert.equal(opened.status, 200);
}

function postPlay(
  billing: { handler: (request: Request) => Promise<Response> },
  messageId: string,
  notice: Record<string, unknown>,
) {
  return billing.handler(
    new Request("http://localhost/stores/play/webhook?key=rm_stores_plugin", {
      method: "POST",
      headers: { authorization: playAuthorization(), "content-type": "application/json" },
      body: JSON.stringify({
        message: {
          messageId,
          data: Buffer.from(
            JSON.stringify({ packageName: "com.example.app", eventTimeMillis: String(Date.now()), ...notice }),
          ).toString("base64"),
        },
      }),
    }),
  );
}

async function playStatus(
  getCustomer: (projectId: string, userId: string) => Promise<{ subscriptions: Array<{ store: string; externalId: string; status: string }> } | null>,
  projectId: string,
  externalId: string,
) {
  const profile = await getCustomer(projectId, "ada");
  return profile?.subscriptions.find((subscription) => subscription.store === "play" && subscription.externalId === externalId)?.status;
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

function appleNotification(
  chain: { leaf: string; x5c: string[] },
  payload: Record<string, unknown>,
) {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", x5c: chain.x5c })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key: chain.leaf, dsaEncoding: "ieee-p1363" }).toString("base64url");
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
        table === "projects" ? "= 'rm_stores_plugin'" : "IN (SELECT id FROM projects WHERE public_key = 'rm_stores_plugin')"
      }`,
    );
  }
}
