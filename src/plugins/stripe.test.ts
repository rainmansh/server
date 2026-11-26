import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

test("a stripe webhook opens the mapped subscription and plugins hear access changes", async () => {
  const { defineProject } = await import("@rain-man/schema");
  const { migrateDatabase } = await import("@rain-man/db/migrate");
  const db = await import("@rain-man/db");
  const { getCustomer, pushProject } = await import("@rain-man/db/internal/data");
  const { rainman } = await import("../rainman.ts");
  const { stripe } = await import("./stores.ts");

  type Sql = { unsafe: (query: string, params?: unknown[]) => Promise<Array<{ name?: string }>> };
  const sql = (db.database as { $client: Sql }).$client;
  const rows = await sql.unsafe("SELECT current_database() AS name");
  if (rows[0]?.name !== "rainman_test") throw new Error(`Refusing to write database "${rows[0]?.name ?? "unknown"}".`);
  await migrateDatabase();

  const notices: string[] = [];
  const subscriptionNotices: string[] = [];
  const catalog = defineProject({
    id: "stripe_plugin",
    name: "Stripe plugin",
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

  try {
    await cleanup(sql);
    const pushed = await pushProject({
      organizationId: "self",
      project: catalog,
      publicKey: "rm_stripe_plugin",
      secretKey: "rm_secret_stripe_plugin",
      environment: "production",
    });
    const billing = rainman({
      plugins: [
        stripe({ secretKey: "sk_test", webhookSecret: "whsec_test" }),
        {
          id: "listener",
          accessChanged: (event) => {
            if (event.projectId !== pushed.id) return;
            notices.push(event.customerId);
          },
          subscriptionChanged: (event) => {
            if (event.projectId !== pushed.id) return;
            subscriptionNotices.push(`${event.next.status}:${event.next.cancelAtPeriodEnd}`);
          },
        },
      ],
    });

    const unsigned = await billing.handler(
      new Request("http://localhost/stores/stripe/webhook?key=rm_stripe_plugin", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=nope", "content-type": "application/json" },
        body: "{}",
      }),
    );
    assert.equal(unsigned.status, 400);

    const periodEnd = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
    const created = Math.floor(Date.now() / 1000);
    const wrongVersion = JSON.stringify({
      api_version: "2024-11-20.acacia",
      id: "evt_wrong_version",
      created,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_plugin",
          customer: "cus_plugin",
          status: "active",
          metadata: { customerId: "stripe_user" },
          items: { data: [{ id: "si_plugin", quantity: 1, price: { id: "price_pro" }, current_period_end: periodEnd }] },
        },
      },
    });
    const rejected = await postStripe(billing, wrongVersion);
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /2026-09-30\.endive/);
    const raw = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_open",
      created,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_plugin",
          customer: "cus_plugin",
          status: "active",
          metadata: { customerId: "stripe_user" },
          items: { data: [{ id: "si_plugin", quantity: 1, price: { id: "price_pro" }, current_period_end: periodEnd }] },
          pending_update: {
            cancel_at_period_end: true,
            subscription_items: [{ id: "si_next", quantity: 1, price: { id: "price_plus" }, current_period_end: periodEnd }],
          },
        },
      },
    });
    const applied = await billing.handler(
      new Request("http://localhost/stores/stripe/webhook?key=rm_stripe_plugin", {
        method: "POST",
        headers: { "stripe-signature": sign("whsec_test", raw), "content-type": "application/json" },
        body: raw,
      }),
    );
    assert.equal(applied.status, 200);
    const appliedBody = (await applied.json()) as { applied: boolean };
    assert.equal(appliedBody.applied, true);
    assert.equal(notices.includes("stripe_user"), true);
    assert.deepEqual(subscriptionNotices, ["active:false"]);

    const replay = await postStripe(billing, raw);
    assert.equal(replay.status, 200);
    assert.equal(((await replay.json()) as { applied: boolean }).applied, false);
    assert.deepEqual(subscriptionNotices, ["active:false"]);

    const older = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_old",
      created: created - 7200,
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_plugin",
          customer: "cus_plugin",
          status: "canceled",
          metadata: { customerId: "stripe_user" },
          items: { data: [{ id: "si_plugin", quantity: 1, price: { id: "price_pro" }, current_period_end: periodEnd }] },
        },
      },
    });
    const ignored = await postStripe(billing, older);
    assert.equal(ignored.status, 200);
    assert.equal(((await ignored.json()) as { applied: boolean }).applied, false);

    const canceling = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_cancel",
      created: created + 1,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_plugin",
          customer: "cus_plugin",
          status: "active",
          cancel_at_period_end: true,
          metadata: { customerId: "stripe_user" },
          items: { data: [{ id: "si_plugin", quantity: 1, price: { id: "price_pro" }, current_period_end: periodEnd }] },
        },
      },
    });
    const due = await postStripe(billing, canceling);
    assert.equal(((await due.json()) as { applied: boolean }).applied, true);
    assert.deepEqual(subscriptionNotices, ["active:false", "active:true"]);
    assert.equal(notices.length, 1);
    const scheduled = await getCustomer(pushed.id, "stripe_user");
    assert.equal(scheduled?.subscriptions[0]?.cancelAtPeriodEnd, true);
    assert.equal(scheduled?.subscriptions[0]?.currentPeriodEnd, new Date(periodEnd * 1000).toISOString());

    const access = await billing.handler(
      new Request("http://localhost/access", {
        method: "POST",
        headers: { authorization: "Bearer rm_secret_stripe_plugin", "content-type": "application/json" },
        body: JSON.stringify({ customerId: "stripe_user" }),
      }),
    );
    const reading = (await access.json()) as { entitlements: string[] };
    assert.equal(reading.entitlements.includes("pro"), true);
    assert.equal(reading.entitlements.includes("plus"), false);

    const kept = await billing.handler(
      new Request("http://localhost/subscriptions", {
        method: "POST",
        headers: { authorization: "Bearer rm_secret_stripe_plugin", "content-type": "application/json" },
        body: JSON.stringify({
          customerId: "stripe_user",
          store: "stripe",
          externalId: "sub_plugin",
          items: [{ priceId: "pro_monthly", quantity: 2 }],
        }),
      }),
    );
    assert.equal(kept.status, 200);
    const customer = await getCustomer(pushed.id, "stripe_user");
    assert.equal(customer?.subscriptions[0]?.cancelAtPeriodEnd, true);
    assert.equal(customer?.priceLinks.find((link) => link.priceId === "pro_monthly")?.quantity, 2);

    const failed = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_payment_failed",
      created: created + 2,
      type: "invoice.payment_failed",
      data: {
        object: {
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_plugin" } },
          attempt_count: 2,
          next_payment_attempt: created + 86_400,
          payments: {
            data: [
              {
                id: "inpay_fail",
                is_default: true,
                status: "open",
                payment: {
                  type: "payment_intent",
                  payment_intent: {
                    id: "pi_fail",
                    latest_charge: "ch_fail",
                    last_payment_error: {
                      code: "card_declined",
                      decline_code: "insufficient_funds",
                      payment_method_type: "card",
                    },
                  },
                },
              },
            ],
          },
        },
      },
    });
    const failing = await postStripe(billing, failed);
    assert.equal(((await failing.json()) as { applied: boolean }).applied, true);
    const retrying = await getCustomer(pushed.id, "stripe_user");
    assert.equal(retrying?.subscriptions[0]?.status, "past_due");
    assert.equal(retrying?.subscriptions[0]?.recovery?.state, "retrying");
    assert.equal(retrying?.subscriptions[0]?.recovery?.attempts, 2);
    assert.equal(retrying?.subscriptions[0]?.recovery?.code, "insufficient_funds");
    const duringRetry = await billing.handler(
      new Request("http://localhost/access", {
        method: "POST",
        headers: { authorization: "Bearer rm_secret_stripe_plugin", "content-type": "application/json" },
        body: JSON.stringify({ customerId: "stripe_user" }),
      }),
    );
    assert.equal(((await duringRetry.json()) as { entitlements: string[] }).entitlements.includes("pro"), true);

    const unpaid = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_unpaid",
      created: created + 3,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_plugin",
          customer: "cus_plugin",
          status: "unpaid",
          metadata: { customerId: "stripe_user" },
          items: { data: [{ id: "si_plugin", quantity: 2, price: { id: "price_pro" }, current_period_end: periodEnd }] },
        },
      },
    });
    const exhausted = await postStripe(billing, unpaid);
    assert.equal(((await exhausted.json()) as { applied: boolean }).applied, true);
    const stopped = await getCustomer(pushed.id, "stripe_user");
    assert.equal(stopped?.subscriptions[0]?.recovery?.state, "exhausted");
    const afterExhausted = await billing.handler(
      new Request("http://localhost/access", {
        method: "POST",
        headers: { authorization: "Bearer rm_secret_stripe_plugin", "content-type": "application/json" },
        body: JSON.stringify({ customerId: "stripe_user" }),
      }),
    );
    assert.equal(((await afterExhausted.json()) as { entitlements: string[] }).entitlements.includes("pro"), false);

    const staleFailure = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_payment_failed_old",
      created: created + 2,
      type: "invoice.payment_failed",
      data: {
        object: {
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_plugin" } },
          attempt_count: 3,
          payments: {
            data: [
              {
                is_default: true,
                payment: { type: "payment_intent", payment_intent: { id: "pi_fail_old", latest_charge: "ch_fail_old" } },
              },
            ],
          },
        },
      },
    });
    const ignoredFailure = await postStripe(billing, staleFailure);
    assert.equal(((await ignoredFailure.json()) as { applied: boolean }).applied, false);
    assert.equal((await getCustomer(pushed.id, "stripe_user"))?.subscriptions[0]?.recovery?.state, "exhausted");

    const invoice = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_invoice",
      created: created + 4,
      type: "invoice.paid",
      data: {
        object: {
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_plugin" } },
          payments: {
            data: [
              {
                id: "inpay_plugin",
                is_default: true,
                status: "paid",
                payment: { type: "payment_intent", payment_intent: { id: "pi_plugin", latest_charge: "ch_plugin" } },
              },
            ],
          },
        },
      },
    });
    const linked = await postStripe(billing, invoice);
    assert.equal(((await linked.json()) as { applied: boolean }).applied, true);
    const recovered = await getCustomer(pushed.id, "stripe_user");
    assert.equal(recovered?.subscriptions[0]?.status, "active");
    assert.equal(recovered?.subscriptions[0]?.recovery, null);

    const missing = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_payment_missing",
      created: created + 4,
      type: "invoice.payment_failed",
      data: {
        object: {
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_missing" } },
          attempt_count: 1,
          payments: {
            data: [
              {
                is_default: true,
                payment: { type: "payment_intent", payment_intent: { id: "pi_missing", latest_charge: "ch_missing" } },
              },
            ],
          },
        },
      },
    });
    const waitingForSubscription = await postStripe(billing, missing);
    assert.equal(waitingForSubscription.status, 500);

    const paused = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_paused",
      created: created + 5,
      type: "customer.subscription.paused",
      data: {
        object: {
          id: "sub_plugin",
          customer: "cus_plugin",
          status: "paused",
          metadata: { customerId: "stripe_user" },
          items: { data: [{ id: "si_plugin", quantity: 2, price: { id: "price_pro" }, current_period_end: periodEnd }] },
        },
      },
    });
    const held = await postStripe(billing, paused);
    assert.equal(((await held.json()) as { applied: boolean }).applied, true);
    assert.equal((await getCustomer(pushed.id, "stripe_user"))?.subscriptions[0]?.status, "paused");
    const whilePaused = await billing.handler(
      new Request("http://localhost/access", {
        method: "POST",
        headers: { authorization: "Bearer rm_secret_stripe_plugin", "content-type": "application/json" },
        body: JSON.stringify({ customerId: "stripe_user" }),
      }),
    );
    assert.equal(((await whilePaused.json()) as { entitlements: string[] }).entitlements.includes("pro"), false);

    const resumed = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_resumed",
      created: created + 6,
      type: "customer.subscription.resumed",
      data: {
        object: {
          id: "sub_plugin",
          customer: "cus_plugin",
          status: "active",
          metadata: { customerId: "stripe_user" },
          items: { data: [{ id: "si_plugin", quantity: 2, price: { id: "price_pro" }, current_period_end: periodEnd }] },
        },
      },
    });
    const restored = await postStripe(billing, resumed);
    assert.equal(((await restored.json()) as { applied: boolean }).applied, true);
    const afterResume = await billing.handler(
      new Request("http://localhost/access", {
        method: "POST",
        headers: { authorization: "Bearer rm_secret_stripe_plugin", "content-type": "application/json" },
        body: JSON.stringify({ customerId: "stripe_user" }),
      }),
    );
    assert.equal(((await afterResume.json()) as { entitlements: string[] }).entitlements.includes("pro"), true);

    const openDispute = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_dispute_open",
      created: created + 5,
      type: "charge.dispute.created",
      data: { object: { id: "dp_plugin", status: "needs_response", charge: "ch_plugin" } },
    });
    const waiting = await postStripe(billing, openDispute);
    assert.equal(((await waiting.json()) as { applied: boolean }).applied, false);

    const lost = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_dispute_lost",
      created: created + 7,
      type: "charge.dispute.closed",
      data: { object: { id: "dp_plugin", status: "lost", charge: "ch_plugin", payment_intent: "pi_plugin" } },
    });
    const refunded = await postStripe(billing, lost);
    assert.equal(refunded.status, 200);
    assert.equal(((await refunded.json()) as { applied: boolean }).applied, true);
    const afterRefund = await getCustomer(pushed.id, "stripe_user");
    assert.equal(afterRefund?.subscriptions[0]?.status, "refunded");

    const taken = JSON.stringify({
      api_version: "2026-09-30.endive",
      id: "evt_taken",
      created: created + 5,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_other",
          customer: "cus_plugin",
          status: "active",
          metadata: { customerId: "someone_else" },
          items: { data: [{ id: "si_other", quantity: 1, price: { id: "price_pro" }, current_period_end: periodEnd }] },
        },
      },
    });
    const conflict = await postStripe(billing, taken);
    assert.equal(conflict.status, 200);
    assert.equal(((await conflict.json()) as { applied: boolean }).applied, false);
  } finally {
    await cleanup(sql);
  }
});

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
        table === "projects" ? "= 'rm_stripe_plugin'" : "IN (SELECT id FROM projects WHERE public_key = 'rm_stripe_plugin')"
      }`,
    );
  }
}

function postStripe(billing: { handler: (request: Request) => Promise<Response> }, raw: string) {
  return billing.handler(
    new Request("http://localhost/stores/stripe/webhook?key=rm_stripe_plugin", {
      method: "POST",
      headers: { "stripe-signature": sign("whsec_test", raw), "content-type": "application/json" },
      body: raw,
    }),
  );
}

function sign(secret: string, raw: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}
