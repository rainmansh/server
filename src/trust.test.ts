import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { defaultTokens, definePaywall, defineProject } from "@rain-man/schema";

const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

const { migrateDatabase } = await import("@rain-man/db/migrate");
const db = await import("@rain-man/db");
const data = await import("@rain-man/db/internal/data");
const { signAccessPass, verifyAccessPass } = await import("@rain-man/db/access-pass");
const { accessWebhookDeliveries, assignments, noticeOutbox } = await import("@rain-man/db/schema");
const { rainman } = await import("./rainman.ts");
const { manage } = await import("./manage.ts");
const { organization, stripe } = await import("./plugins/index.ts");

const publicKey = "rm_trust";
const secret = "rm_secret_trust";
const otherPublic = "rm_trust_other";
const otherSecret = "rm_secret_trust_other";
const devPublic = "rm_trust_dev";
const devSecret = "rm_secret_trust_dev";
const keys = [publicKey, otherPublic, devPublic];
const stripeSecret = "whsec_trust";

type Sql = { unsafe: (query: string) => Promise<Array<{ name?: string }>> };

function catalog(id: string) {
  return defineProject({
    id,
    name: id,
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
}

const billing = rainman({
  plugins: [organization(), stripe({ secretKey: "sk_test_trust", webhookSecret: stripeSecret })],
});
const personal = rainman();

let projectId = "";
let otherId = "";
let devId = "";

async function databaseName() {
  const rows = await (db.database as { $client: Sql }).$client.unsafe("SELECT current_database() AS name");
  return rows[0]?.name;
}

async function deleteProjects() {
  const list = keys.map((key) => `'${key}'`).join(", ");
  await (db.database as { $client: Sql }).$client.unsafe(`DELETE FROM projects WHERE public_key IN (${list})`);
}

async function call(
  handler: (request: Request) => Promise<Response> | Response,
  path: string,
  input: { key?: string; secret?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers = new Headers(input.headers);
  if (input.body !== undefined) headers.set("content-type", "application/json");
  if (input.key) headers.set("x-rainman-key", input.key);
  if (input.secret) headers.set("authorization", `Bearer ${input.secret}`);
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers,
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
    }),
  );
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

function post(path: string, input: { key?: string; secret?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  return call(billing.handler, path, input);
}

async function present(id: string, userId: string) {
  return data.createAssignment({
    projectId: id,
    customerId: userId,
    placementId: "gate",
    platform: "web",
    decision: {
      type: "present",
      campaignId: "gate",
      audienceId: "everyone",
      paywall: definePaywall({
        id: "offer",
        name: "Offer",
        status: "ready",
        platforms: ["web"],
        priceIds: ["pro_monthly"],
        tokens: defaultTokens,
        html: "<p>offer</p>",
      }),
    },
  });
}

async function buy(id: string, userId: string, input: { key?: string; secret?: string; store: string; transactionId: string }) {
  const assignment = await present(id, userId);
  return post("/purchases", {
    key: input.key,
    secret: input.secret,
    body: { assignmentId: assignment.id, priceId: "pro_monthly", store: input.store, transactionId: input.transactionId },
  });
}

function stripeSignature(raw: string, issued = Math.floor(Date.now() / 1000), signingSecret = stripeSecret) {
  const signature = createHmac("sha256", signingSecret).update(`${issued}.${raw}`).digest("hex");
  return `t=${issued},v1=${signature}`;
}

describe("trust boundaries", { concurrency: 1 }, () => {
  before(async () => {
    const name = await databaseName();
    if (name !== "rainman_test") throw new Error(`Refusing to write database "${name ?? "unknown"}".`);
    await migrateDatabase();
    await deleteProjects();
    projectId = (await data.pushProject({ organizationId: "trust", project: catalog("trust"), publicKey, secretKey: secret, environment: "production" })).id;
    otherId = (await data.pushProject({ organizationId: "trust", project: catalog("trust_other"), publicKey: otherPublic, secretKey: otherSecret, environment: "production" })).id;
    devId = (await data.pushProject({ organizationId: "trust", project: catalog("trust_dev"), publicKey: devPublic, secretKey: devSecret, environment: "development" })).id;
  });

  after(async () => {
    await deleteProjects();
  });

  test("secret routes reject a missing key, a publishable key, and a secret sent as the client key", async () => {
    const paths = [
      "/grants",
      "/grants/revoke",
      "/customers/hold",
      "/customers/release",
      "/customers/identify",
      "/organizations",
      "/organizations/members",
      "/organizations/members/reconcile",
      "/organizations/members/clear",
      "/webhooks",
      "/subscriptions",
    ];
    for (const path of paths) {
      const anonymous = await post(path, { body: { customerId: "ada" } });
      const publishable = await post(path, { key: publicKey, body: { customerId: "ada" } });
      const bearerPublishable = await post(path, { secret: publicKey, body: { customerId: "ada" } });
      const secretAsClient = await post(path, { key: secret, body: { customerId: "ada" } });
      const rawSecret = await post(path, { body: { customerId: "ada" }, headers: { authorization: secret } });
      assert.equal(anonymous.status, 401, path);
      assert.equal(publishable.status, 401, path);
      assert.equal(bearerPublishable.status, 401, path);
      assert.equal(secretAsClient.status, 401, path);
      assert.equal(rawSecret.status, 401, path);
    }
    const query = await call(
      billing.handler,
      `/grants?key=${encodeURIComponent(secret)}`,
      { body: { customerId: "ada", entitlementId: "pro" } },
    );
    assert.equal(query.status, 401);
    const managed = await manage(
      new Request("http://localhost/manage", {
        method: "POST",
        headers: { authorization: `Bearer ${publicKey}`, "content-type": "application/json" },
        body: JSON.stringify({ project: catalog("trust") }),
      }),
    );
    assert.equal(managed.status, 401);
  });

  test("the secret key reads the named user, and the publishable key does not", async () => {
    const odd = "ada' OR '1'='1";
    const granted = await post("/grants", { secret, body: { customerId: odd, entitlementId: "pro" } });
    assert.equal(granted.status, 200);
    const client = await post("/access", { key: publicKey, body: { customerId: odd } });
    const server = await post("/access", { secret, body: { customerId: odd } });
    const neighbor = await post("/access", { secret, body: { customerId: "plain-user" } });
    const elsewhere = await post("/access", { secret: otherSecret, body: { customerId: odd } });
    assert.equal(client.status, 401);
    assert.equal(server.status, 200);
    assert.deepEqual(server.body.entitlements, ["pro"]);
    assert.ok(Array.isArray(server.body.grants));
    assert.equal((server.body.grants as unknown[]).length > 0, true);
    assert.deepEqual(neighbor.body.entitlements, []);
    assert.deepEqual(elsewhere.body.entitlements, []);
  });

  test("an idempotency key cannot grant the same entitlement to a second customer", async () => {
    const first = await post("/grants", {
      secret,
      body: { customerId: "idem-a", entitlementId: "pro", idempotencyKey: "trust-once" },
    });
    const second = await post("/grants", {
      secret,
      body: { customerId: "idem-b", entitlementId: "pro", idempotencyKey: "trust-once" },
    });
    const replay = await post("/grants", {
      secret,
      body: { customerId: "idem-a", entitlementId: "pro", idempotencyKey: "trust-once" },
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 400);
    assert.match(String(second.body.error), /idempotency key/);
    assert.equal(replay.status, 200);
    const other = await post("/access", { secret, body: { customerId: "idem-b" } });
    assert.deepEqual(other.body.entitlements, []);
  });

  test("one project's secret does not grant on another project", async () => {
    const granted = await post("/grants", { secret: otherSecret, body: { customerId: "shared", entitlementId: "pro" } });
    const here = await post("/access", { secret, body: { customerId: "shared" } });
    const there = await post("/access", { secret: otherSecret, body: { customerId: "shared" } });
    assert.equal(granted.status, 200);
    assert.equal(here.body.entitlements instanceof Array && (here.body.entitlements as string[]).includes("pro"), false);
    assert.deepEqual(there.body.entitlements, ["pro"]);
    assert.notEqual(projectId, otherId);
  });

  test("a publishable purchase stays unverified until the secret key confirms it", async () => {
    const productionStripe = await buy(projectId, "prod-stripe", { key: publicKey, store: "stripe", transactionId: "txn_prod_stripe" });
    const productionShopify = await buy(projectId, "prod-shopify", { key: publicKey, store: "shopify", transactionId: "txn_prod_shopify" });
    const developmentStripe = await buy(devId, "dev-stripe", { key: devPublic, store: "stripe", transactionId: "txn_dev_stripe" });
    const developmentShopify = await buy(devId, "dev-shopify", { key: devPublic, store: "shopify", transactionId: "txn_dev_shopify" });
    const missing = await post("/purchases", { body: { assignmentId: "missing", priceId: "pro_monthly" } });
    const unknown = await post("/purchases", {
      key: publicKey,
      body: { assignmentId: "00000000-0000-0000-0000-000000000000", priceId: "pro_monthly", store: "stripe" },
    });
    assert.equal(productionStripe.status, 200);
    assert.equal(productionStripe.body.verified, false);
    assert.deepEqual(productionStripe.body.entitlements, []);
    assert.equal(productionShopify.body.verified, false);
    assert.deepEqual(productionShopify.body.entitlements, []);
    assert.equal(developmentStripe.body.verified, false);
    assert.deepEqual(developmentStripe.body.entitlements, []);
    assert.equal(developmentShopify.body.verified, false);
    assert.deepEqual(developmentShopify.body.entitlements, []);
    assert.equal(missing.status, 401);
    assert.equal(unknown.status, 404);
  });

  test("the secret key promotes a production purchase, and another customer cannot reuse the transaction", async () => {
    const assignment = await present(projectId, "prod-confirmed");
    const client = await post("/purchases", {
      key: publicKey,
      body: { assignmentId: assignment.id, priceId: "pro_monthly", store: "stripe", transactionId: "txn_promote" },
    });
    const confirmed = await post("/purchases", {
      secret,
      body: { assignmentId: assignment.id, priceId: "pro_monthly", store: "stripe", transactionId: "txn_promote" },
    });
    const thiefAssignment = await present(projectId, "thief");
    const stolen = await post("/purchases", {
      secret,
      body: { assignmentId: thiefAssignment.id, priceId: "pro_monthly", store: "stripe", transactionId: "txn_promote" },
    });
    const untouched = await present(projectId, "untouched");
    const foreign = await post("/purchases", {
      secret: otherSecret,
      body: { assignmentId: untouched.id, priceId: "pro_monthly", store: "stripe", transactionId: "txn_foreign" },
    });
    const [row] = await db.database
      .select({ presentedAt: assignments.presentedAt })
      .from(assignments)
      .where(eq(assignments.id, untouched.id))
      .limit(1);
    assert.equal(client.body.verified, false);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.verified, true);
    assert.deepEqual(confirmed.body.entitlements, ["pro"]);
    assert.equal(stolen.status, 409);
    assert.equal(foreign.status, 401);
    assert.equal(row?.presentedAt ?? null, null);
  });

  test("an assignment id is the capability for an event, and an unknown id records nothing", async () => {
    const assignment = await present(projectId, "viewer");
    const unknown = await post("/events", { body: { type: "paywall_dismissed", assignmentId: "00000000-0000-0000-0000-000000000000" } });
    const missing = await post("/events", { body: { type: "paywall_dismissed" } });
    const recorded = await post("/events", { body: { type: "paywall_dismissed", assignmentId: assignment.id } });
    assert.equal(unknown.status, 404);
    assert.equal(missing.status, 400);
    assert.equal(recorded.status, 200);
  });

  test("organization membership decides company access and rejects a forged roster", async () => {
    const created = await post("/organizations", { secret, body: { id: "acme", name: "Acme", ownerId: "owner-ada" } });
    const self = await post("/organizations/members", { secret, body: { organizationId: "acme", userId: "acme", role: "member" } });
    const oddRole = await post("/organizations/members", {
      secret,
      body: { organizationId: "acme", userId: "guest", role: "owner'; drop table projects" },
    });
    const empty = await post("/organizations/members/reconcile", { secret, body: { organizationId: "acme", members: [] } });
    const duplicate = await post("/organizations/members/reconcile", {
      secret,
      body: { organizationId: "acme", members: [{ userId: "owner-ada", role: "owner" }, { userId: "owner-ada", role: "admin" }] },
    });
    const demoted = await post("/organizations/members/reconcile", {
      secret,
      body: { organizationId: "acme", members: [{ userId: "owner-ada", role: "admin" }] },
    });
    const cleared = await post("/organizations/members/clear", { key: publicKey, body: { organizationId: "acme" } });
    await post("/grants", { secret, body: { customerId: "acme", entitlementId: "pro" } });
    const seated = await post("/access", { secret, body: { userId: "owner-ada", organizationId: "acme" } });
    const personalAccess = await post("/access", { secret, body: { customerId: "owner-ada" } });
    const stranger = await post("/access", { secret, body: { userId: "stranger", organizationId: "acme" } });
    const strangerRegister = await post("/register", {
      key: publicKey,
      body: { userId: "stranger", organizationId: "acme", placementId: "gate", platform: "web" },
    });
    const invalid = await post("/access", { secret, body: { userId: "owner-ada", organizationId: 4 } });
    const unmounted = await call(personal.handler, "/access", {
      secret,
      body: { userId: "owner-ada", organizationId: "acme" },
    });
    const identified = await post("/customers/identify", { secret, body: { customerId: "owner-ada", aliasId: "acme" } });
    assert.equal(created.status, 200);
    assert.equal(created.body.ownerId, "owner-ada");
    assert.equal(self.status, 400);
    assert.match(String(self.body.error), /member of itself/);
    assert.equal(oddRole.status, 400);
    assert.equal(empty.status, 400);
    assert.equal(duplicate.status, 400);
    assert.match(String(duplicate.body.error), /more than once/);
    assert.equal(demoted.status, 400);
    assert.match(String(demoted.body.error), /one owner/);
    assert.equal(cleared.status, 401);
    assert.equal(seated.status, 200);
    assert.equal(seated.body.role, "owner");
    assert.equal(seated.body.seated, true);
    assert.deepEqual(seated.body.entitlements, ["pro"]);
    assert.deepEqual(personalAccess.body.entitlements, []);
    assert.equal(stranger.status, 403);
    assert.equal(strangerRegister.status, 403);
    assert.equal(invalid.status, 400);
    assert.match(String(unmounted.body.error), /does not accept an organization id/);
    assert.equal(identified.status, 400);
    assert.match(String(identified.body.error), /Organizations stay/);
  });

  test("holding a person keeps the company plan until the organization is held", async () => {
    const person = await post("/customers/hold", { secret, body: { customerId: "owner-ada", reason: "review" } });
    const stillSeated = await post("/access", { secret, body: { userId: "owner-ada", organizationId: "acme" } });
    const company = await post("/customers/hold", { secret, body: { customerId: "acme", reason: "review" } });
    const stopped = await post("/access", { secret, body: { userId: "owner-ada", organizationId: "acme" } });
    await post("/customers/release", { secret, body: { customerId: "acme" } });
    await post("/customers/release", { secret, body: { customerId: "owner-ada" } });
    const restored = await post("/access", { secret, body: { userId: "owner-ada", organizationId: "acme" } });
    assert.equal(person.status, 200);
    assert.deepEqual(stillSeated.body.entitlements, ["pro"]);
    assert.equal(company.status, 200);
    assert.deepEqual(stopped.body.entitlements, []);
    assert.deepEqual(restored.body.entitlements, ["pro"]);
  });

  test("a production webhook refuses private targets and embedded credentials", async () => {
    const refused = [
      ["http://169.254.169.254/latest/meta-data", /private address/],
      ["http://10.1.2.3/hook", /private address/],
      ["http://192.168.1.9/hook", /private address/],
      ["https://10.1.2.3/hook", /private address/],
      ["https://metadata.google.internal/computeMetadata/v1/", /private address/],
      ["http://[::ffff:169.254.169.254]/latest", /private address/],
      ["http://example.com/hook", /uses https/],
      ["http://user:pass@127.0.0.1/hook", /username or password/],
      ["javascript:alert(1)", /http or https/],
      ["file:///etc/passwd", /http or https/],
      ["not a url", /needs a URL/],
    ] as const;
    for (const [url, message] of refused) {
      await assert.rejects(() => data.setAccessWebhook(projectId, url), message);
    }
    const local = await data.setAccessWebhook(projectId, "http://127.0.0.1:9/hook");
    await assert.rejects(() => data.setAccessWebhook(projectId, "http://10.1.2.3/hook"), /private address/);
    const kept = await data.getAccessWebhook(projectId);
    const development = await data.setAccessWebhook(devId, "http://10.1.2.3/hook");
    await data.setAccessWebhook(devId, null);
    assert.equal(local.secret?.startsWith("whsec_"), true);
    assert.equal(kept?.url, "http://127.0.0.1:9/hook");
    assert.equal(kept !== null && "secret" in kept, false);
    assert.match(development.url ?? "", /^http:\/\/10\.1\.2\.3\/hook/);
  });

  test("a leased access webhook is signed once and is not posted again until it is due", async () => {
    const hits: { body: string; signature: string }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const header = request.headers["rainman-signature"];
        hits.push({ body: Buffer.concat(chunks).toString("utf8"), signature: Array.isArray(header) ? header[0] ?? "" : header ?? "" });
        response.writeHead(200);
        response.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const saved = await data.setAccessWebhook(projectId, `http://127.0.0.1:${port}/hook`);
      const granted = await post("/grants", { secret, body: { customerId: "hook-user", entitlementId: "pro" } });
      assert.equal(granted.status, 200);
      assert.equal(hits.length, 1);
      const timestamp = hits[0]?.signature.match(/t=(\d+)/)?.[1] ?? "";
      const signature = hits[0]?.signature.match(/v1=([a-f0-9]+)/)?.[1] ?? "";
      const expected = createHmac("sha256", saved.secret ?? "").update(`${timestamp}.${hits[0]?.body}`).digest("hex");
      const tampered = createHmac("sha256", saved.secret ?? "").update(`${timestamp}.${hits[0]?.body} `).digest("hex");
      assert.equal(signature, expected);
      assert.notEqual(tampered, signature);
      await db.database
        .update(accessWebhookDeliveries)
        .set({ status: "pending", nextAttemptAt: "2099-01-01T00:00:00.000Z" })
        .where(eq(accessWebhookDeliveries.projectId, projectId));
      await data.deliverDueWebhooks(projectId);
      assert.equal(hits.length, 1);
      await db.database
        .update(accessWebhookDeliveries)
        .set({ status: "pending", nextAttemptAt: new Date().toISOString() })
        .where(eq(accessWebhookDeliveries.projectId, projectId));
      await data.deliverDueWebhooks(projectId);
      assert.equal(hits.length, 2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("an access pass fails closed when the signature, secret, or expiry is wrong", async () => {
    const issued = await post("/access", { secret, body: { customerId: "hook-user", pass: true } });
    const token = String((issued.body.pass as { token?: string } | undefined)?.token ?? "");
    const verified = verifyAccessPass(secret, token);
    const [body, signature] = token.split(".");
    const flipped = `${body?.slice(0, -1)}${body?.endsWith("A") ? "B" : "A"}.${signature}`;
    const expired = signAccessPass(secret, {
      projectId,
      customerId: "hook-user",
      organizationId: null,
      access: [],
      exp: Math.floor(Date.now() / 1000) - 5,
    });
    assert.equal(issued.status, 200);
    assert.equal(verified?.customerId, "hook-user");
    assert.equal(verified?.projectId, projectId);
    assert.equal(verifyAccessPass(otherSecret, token), null);
    assert.equal(verifyAccessPass(secret, flipped), null);
    assert.equal(verifyAccessPass(secret, expired.token), null);
    assert.equal(verifyAccessPass(secret, token.slice(0, -1)), null);
  });

  test("a stripe webhook rejects a bad signature, a stale timestamp, an old version, and a removed field", async () => {
    const current = {
      id: "evt_trust_current",
      object: "event",
      api_version: "2026-09-30.endive",
      type: "customer.created",
      data: { object: { id: "cus_trust", object: "customer" } },
    };
    const removed = {
      id: "evt_trust_removed",
      object: "event",
      api_version: "2026-09-30.endive",
      type: "customer.subscription.updated",
      data: { object: { id: "sub_trust", object: "subscription", current_period_end: 1, items: { data: [] } } },
    };
    const oldVersion = { ...current, id: "evt_trust_old_version", api_version: "2024-06-20" };
    const mismatched = await post(`/stores/stripe/webhook?key=${publicKey}`, {
      body: current,
      headers: { "stripe-signature": stripeSignature(JSON.stringify(current), undefined, "whsec_other") },
    });
    const expired = await post(`/stores/stripe/webhook?key=${publicKey}`, {
      body: current,
      headers: { "stripe-signature": stripeSignature(JSON.stringify(current), Math.floor(Date.now() / 1000) - 600) },
    });
    const version = await post(`/stores/stripe/webhook?key=${publicKey}`, {
      body: oldVersion,
      headers: { "stripe-signature": stripeSignature(JSON.stringify(oldVersion)) },
    });
    const snapshot = await post(`/stores/stripe/webhook?key=${publicKey}`, {
      body: removed,
      headers: { "stripe-signature": stripeSignature(JSON.stringify(removed)) },
    });
    const secretKey = await post(`/stores/stripe/webhook?key=${encodeURIComponent(secret)}`, {
      body: current,
      headers: { "stripe-signature": stripeSignature(JSON.stringify(current)) },
    });
    assert.equal(mismatched.status, 400);
    assert.match(String(mismatched.body.error), /signature/);
    assert.equal(expired.status, 400);
    assert.equal(version.status, 400);
    assert.match(String(version.body.error), /Endive/);
    assert.equal(snapshot.status, 400);
    assert.match(String(snapshot.body.error), /removed field current_period_end/);
    assert.equal(secretKey.status, 401);
  });

  test("a grant waits for a listener in the app process", async () => {
    const granted = await post("/grants", { secret, body: { customerId: "notice-user", entitlementId: "pro" } });
    assert.equal(granted.status, 200);
    const pending = await db.database
      .select({ id: noticeOutbox.id })
      .from(noticeOutbox)
      .where(and(eq(noticeOutbox.projectId, projectId), eq(noticeOutbox.status, "pending"), eq(noticeOutbox.kind, "access")));
    assert.ok(pending.length > 0);
    const seen: string[] = [];
    await data.deliverPendingNotices({
      access: [
        (event) => {
          seen.push(String(event.customerId));
        },
      ],
    });
    assert.ok(seen.includes("notice-user"));
    const left = await db.database
      .select({ id: noticeOutbox.id })
      .from(noticeOutbox)
      .where(and(eq(noticeOutbox.projectId, projectId), eq(noticeOutbox.kind, "access"), eq(noticeOutbox.status, "pending")));
    assert.equal(left.length, 0);
  });
});
