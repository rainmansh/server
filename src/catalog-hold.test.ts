import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { defaultTokens, definePaywall, defineProject, type Project } from "@rain-man/schema";

const testUrl = process.env.RAINMAN_TEST_DATABASE_URL ?? "postgresql://rainman:rainman@127.0.0.1:5432/rainman_test";
process.env.RAINMAN_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;

const { migrateDatabase } = await import("@rain-man/db/migrate");
const db = await import("@rain-man/db");
const data = await import("@rain-man/db/internal/data");
const { customers, assignments, customerPriceLinks, events, projects, subscriptions } = await import(
  "@rain-man/db/schema"
);

type Sql = { unsafe: (query: string) => Promise<Array<{ name?: string }>> };

function sqlOf(database: object) {
  return (database as { $client: Sql }).$client;
}

const publicKey = "rm_hold_catalog";
const otherKey = "rm_hold_other";
const raceKey = "rm_hold_race";
const spaceKey = "rm_hold_space";
const keys = [publicKey, otherKey, raceKey, spaceKey];
const priceIds = ["pro_monthly", "pro_eur", "pro_team", "pro_inherit", "retired", "missing_price"];

function catalog(name = "Hold", id = "hold_catalog"): Project {
  return defineProject({
    id,
    name,
    entitlements: [
      { id: "pro", name: "Pro" },
      { id: "team", name: "Team" },
    ],
    products: [
      {
        id: "pro",
        name: "Pro",
        entitlements: [{ entitlementId: "pro" }],
        prices: [
          {
            id: "pro_monthly",
            amount: 499,
            currency: "USD",
            type: "recurring",
            interval: "month",
            mappings: [
              { provider: "stripe", kind: "price", externalId: "price_usd", amount: 499, currency: "USD" },
              { provider: "stripe", kind: "price", externalId: "price_eur", amount: 450, currency: "EUR" },
              { provider: "stripe", kind: "price", externalId: "price_free", amount: 0, currency: "JPY" },
              { provider: "app_store", kind: "product", externalId: "pro_monthly" },
            ],
          },
          {
            id: "pro_eur",
            amount: 499,
            currency: "USD",
            type: "recurring",
            interval: "month",
            mappings: [{ provider: "stripe", kind: "price", externalId: "price_only_eur", amount: 450, currency: "EUR" }],
          },
          {
            id: "pro_team",
            amount: 2000,
            currency: "USD",
            type: "recurring",
            interval: "month",
            entitlementOverride: true,
            entitlements: [{ entitlementId: "team" }],
          },
          {
            id: "pro_inherit",
            amount: 100,
            currency: "USD",
            type: "one_time",
            entitlementOverride: false,
            entitlements: [{ entitlementId: "team" }],
          },
          {
            id: "retired",
            active: false,
            amount: 100,
            currency: "USD",
            type: "one_time",
          },
        ],
      },
    ],
  });
}

let projectId = "";
let otherProjectId = "";

async function databaseName() {
  const rows = await sqlOf(db.database).unsafe("SELECT current_database() AS name");
  return rows[0]?.name;
}

async function deleteProjects(which = keys) {
  await sqlOf(db.database).unsafe(
    `DELETE FROM projects WHERE public_key IN (${which.map((key) => `'${key}'`).join(", ")})`,
  );
}

async function meta(id = projectId) {
  const [row] = await db.database
    .select({ revision: projects.revision, catalogVersion: projects.catalogVersion, name: projects.name })
    .from(projects)
    .where(eq(projects.id, id))
    .limit(1);
  if (!row) throw new Error(`Missing project ${id}.`);
  return row;
}

async function present(userId: string, platform = "web", id = projectId) {
  return data.createAssignment({
    projectId: id,
    customerId: userId,
    placementId: "gate",
    platform,
    decision: {
      type: "present",
      campaignId: "gate",
      audienceId: "everyone",
      paywall: definePaywall({
        id: "offer",
        name: "Offer",
        status: "ready",
        platforms: ["web", "ios", "android"],
        priceIds,
        tokens: defaultTokens,
        html: "<p>offer</p>",
      }),
    },
  });
}

async function charge(input: {
  customerId: string;
  priceId: string;
  transactionId?: string;
  platform?: string;
  store?: string;
  currency?: string;
  serverProjectId?: string | null;
  publishableProjectId?: string | null;
  project?: string;
}) {
  const id = input.project ?? projectId;
  const assignment = await present(input.customerId, input.platform ?? "web", id);
  const result = await data.completePurchase({
    assignmentId: assignment.id,
    priceId: input.priceId,
    transactionId: input.transactionId,
    store: input.store,
    currency: input.currency,
    serverProjectId: input.serverProjectId !== undefined ? input.serverProjectId : id,
    publishableProjectId: input.publishableProjectId === undefined ? id : input.publishableProjectId,
  });
  return { assignment, result };
}

async function entitled(userId: string, id = projectId) {
  return (await data.getActiveEntitlements(id, userId)).map((item) => item.id).sort();
}

async function purchaseEvents(transactionId: string, id = projectId) {
  return db.database
    .select({
      amountCents: events.amountCents,
      currency: events.currency,
      customerId: events.customerId,
      priceId: events.priceId,
    })
    .from(events)
    .where(and(eq(events.projectId, id), eq(events.transactionId, transactionId), eq(events.type, "purchase_completed")));
}

describe("catalog holds under bad purchases and stale writes", { concurrency: false }, () => {
  before(async () => {
    if ((await databaseName()) !== "rainman_test") {
      throw new Error("Refusing to write a database other than rainman_test.");
    }
    await migrateDatabase();
    await deleteProjects([publicKey, otherKey]);
    const created = await data.pushProject({
      organizationId: "org_hold",
      project: catalog(),
      publicKey,
      secretKey: "rm_secret_hold_catalog",
      environment: "production",
    });
    projectId = created.id;
    const other = await data.pushProject({
      organizationId: "org_hold",
      project: catalog("Other", "hold_other"),
      publicKey: otherKey,
      secretKey: "rm_secret_hold_other",
      environment: "production",
    });
    otherProjectId = other.id;
  });

  after(async () => {
    await deleteProjects([publicKey, otherKey]);
  });

  test("a purchase records the store amount that was named and refuses one it cannot place", async () => {
    const eur = await charge({
      customerId: "eur",
      priceId: "pro_monthly",
      transactionId: "txn_eur",
      store: " stripe ",
      currency: " eur ",
    });
    assert.equal(eur.result.ok, true);
    if (!eur.result.ok) return;
    assert.equal(eur.result.duplicate, false);
    assert.deepEqual(await purchaseEvents("txn_eur"), [
      { amountCents: 450, currency: "EUR", customerId: "eur", priceId: "pro_monthly" },
    ]);
    assert.equal((await data.getCustomer(projectId, "eur"))?.priceLinks[0]?.store, "stripe");

    const listed = await charge({
      customerId: "listed",
      priceId: "pro_monthly",
      transactionId: "txn_listed",
      store: "stripe",
    });
    assert.equal(listed.result.ok, true);
    assert.deepEqual(await purchaseEvents("txn_listed"), [
      { amountCents: 499, currency: "USD", customerId: "listed", priceId: "pro_monthly" },
    ]);

    const gbp = await charge({
      customerId: "gbp",
      priceId: "pro_monthly",
      transactionId: "txn_gbp",
      store: "stripe",
      currency: "GBP",
    });
    assert.equal(gbp.result.ok, true);
    assert.deepEqual(await purchaseEvents("txn_gbp"), [
      { amountCents: 499, currency: "USD", customerId: "gbp", priceId: "pro_monthly" },
    ]);

    const free = await charge({
      customerId: "free",
      priceId: "pro_monthly",
      transactionId: "txn_free",
      store: "stripe",
      currency: "jpy",
    });
    assert.equal(free.result.ok, true);
    assert.deepEqual(await entitled("free"), ["pro"]);
    assert.deepEqual(await purchaseEvents("txn_free"), [
      { amountCents: 0, currency: "JPY", customerId: "free", priceId: "pro_monthly" },
    ]);

    const only = await charge({
      customerId: "only_eur",
      priceId: "pro_eur",
      transactionId: "txn_only_eur",
      store: "stripe",
    });
    assert.equal(only.result.ok, true);
    assert.deepEqual(await purchaseEvents("txn_only_eur"), [
      { amountCents: 450, currency: "EUR", customerId: "only_eur", priceId: "pro_eur" },
    ]);

    const apple = await charge({
      customerId: "apple",
      priceId: "pro_monthly",
      transactionId: "txn_apple",
      platform: "ios",
    });
    assert.equal(apple.result.ok, true);
    assert.equal((await data.getCustomer(projectId, "apple"))?.priceLinks[0]?.store, "app_store");
    assert.deepEqual(await purchaseEvents("txn_apple"), [
      { amountCents: 499, currency: "USD", customerId: "apple", priceId: "pro_monthly" },
    ]);

    const play = await charge({
      customerId: "play",
      priceId: "pro_monthly",
      transactionId: "txn_play",
      platform: "android",
    });
    assert.equal((await data.getCustomer(projectId, "play"))?.priceLinks[0]?.store, "play");

    const named = await charge({
      customerId: "named",
      priceId: "pro_monthly",
      transactionId: "txn_named",
      platform: "ios",
      store: "stripe",
      currency: "EUR",
    });
    assert.equal((await data.getCustomer(projectId, "named"))?.priceLinks[0]?.store, "stripe");
    assert.deepEqual(await purchaseEvents("txn_named"), [
      { amountCents: 450, currency: "EUR", customerId: "named", priceId: "pro_monthly" },
    ]);

    const shop = await charge({
      customerId: "shop",
      priceId: "pro_monthly",
      transactionId: "txn_shop",
      store: "shopify",
      serverProjectId: null,
    });
    assert.equal(shop.result.ok, true);
    if (shop.result.ok) assert.equal(shop.result.verified, false);
    assert.equal((await data.getCustomer(projectId, "shop"))?.priceLinks[0]?.store, "shopify");
    assert.equal((await data.getCustomer(projectId, "shop"))?.priceLinks[0]?.status, "unverified");
    assert.deepEqual(await entitled("shop"), []);

    const web = await charge({ customerId: "web", priceId: "pro_monthly", transactionId: "txn_web" });
    assert.equal(web.result.ok, false);
    if (!web.result.ok) assert.match(web.result.error, /Name the store/);
    assert.equal(await data.getCustomer(projectId, "web"), null);

    const unknown = await charge({
      customerId: "unknown_store",
      priceId: "pro_monthly",
      transactionId: "txn_unknown_store",
      store: "STRIPE",
    });
    assert.equal(unknown.result.ok, false);
    if (!unknown.result.ok) assert.equal(unknown.result.status, 400);
    assert.equal(await data.getCustomer(projectId, "unknown_store"), null);

    const retired = await charge({
      customerId: "retired",
      priceId: "retired",
      transactionId: "txn_retired",
      store: "stripe",
    });
    assert.equal(retired.result.ok, false);
    if (!retired.result.ok) assert.match(retired.result.error, /inactive/);

    const missing = await charge({
      customerId: "missing",
      priceId: "missing_price",
      transactionId: "txn_missing",
      store: "stripe",
    });
    assert.equal(missing.result.ok, false);
    if (!missing.result.ok) assert.match(missing.result.error, /Unknown price/);

    const assignment = await present("off_paywall");
    const off = await data.completePurchase({
      assignmentId: assignment.id,
      priceId: "nope",
      transactionId: "txn_off",
      store: "stripe",
      publishableProjectId: projectId,
    });
    assert.equal(off.ok, false);
    if (!off.ok) assert.match(off.error, /not on this paywall/);

    const holdout = await data.createAssignment({
      projectId,
      customerId: "holdout",
      placementId: "gate",
      platform: "web",
      decision: { type: "holdout", campaignId: "gate", audienceId: "everyone" },
    });
    const held = await data.completePurchase({
      assignmentId: holdout.id,
      priceId: "pro_monthly",
      transactionId: "txn_holdout",
      store: "stripe",
      publishableProjectId: projectId,
    });
    assert.equal(held.ok, false);
    if (!held.ok) assert.equal(held.status, 400);
    assert.equal((await purchaseEvents("txn_holdout")).length, 0);
  });

  test("a receipt stays with one customer and one project", async () => {
    const first = await charge({
      customerId: "owner",
      priceId: "pro_monthly",
      transactionId: "txn_owner",
      store: "stripe",
    });
    assert.equal(first.result.ok, true);
    const replay = await charge({
      customerId: "owner",
      priceId: "pro_team",
      transactionId: "txn_owner",
      store: "stripe",
    });
    assert.equal(replay.result.ok, true);
    if (replay.result.ok) assert.equal(replay.result.duplicate, true);
    assert.deepEqual(await entitled("owner"), ["pro"]);
    assert.equal((await data.getCustomer(projectId, "owner"))?.priceLinks[0]?.priceId, "pro_monthly");
    assert.equal((await purchaseEvents("txn_owner")).length, 1);

    const stolen = await charge({
      customerId: "thief",
      priceId: "pro_team",
      transactionId: "txn_owner",
      store: "stripe",
    });
    assert.equal(stolen.result.ok, false);
    if (!stolen.result.ok) assert.equal(stolen.result.status, 409);
    assert.deepEqual(await entitled("thief"), []);
    assert.equal((await data.getCustomer(projectId, "owner"))?.priceLinks.length, 1);

    const elsewhere = await charge({
      customerId: "owner",
      priceId: "pro_monthly",
      transactionId: "txn_owner",
      store: "stripe",
      project: otherProjectId,
    });
    assert.equal(elsewhere.result.ok, true);
    if (elsewhere.result.ok) assert.equal(elsewhere.result.duplicate, false);
    assert.deepEqual(await entitled("owner", otherProjectId), ["pro"]);
    assert.equal((await purchaseEvents("txn_owner")).length, 1);
    assert.equal((await purchaseEvents("txn_owner", otherProjectId)).length, 1);

    const denied = await charge({
      customerId: "cross",
      priceId: "pro_monthly",
      transactionId: "txn_cross",
      store: "stripe",
      publishableProjectId: otherProjectId,
      serverProjectId: null,
    });
    assert.equal(denied.result.ok, false);
    if (!denied.result.ok) assert.equal(denied.result.status, 401);
    assert.equal(await data.getCustomer(projectId, "cross"), null);

    const [left, right] = await Promise.all([present("race_a"), present("race_b")]);
    const [a, b] = await Promise.all([
      data.completePurchase({
        assignmentId: left.id,
        priceId: "pro_monthly",
        transactionId: "txn_race",
        store: "stripe",
        publishableProjectId: projectId,
        serverProjectId: projectId,
      }),
      data.completePurchase({
        assignmentId: right.id,
        priceId: "pro_team",
        transactionId: "txn_race",
        store: "stripe",
        publishableProjectId: projectId,
        serverProjectId: projectId,
      }),
    ]);
    const results = [a, b];
    assert.equal(results.filter((item) => item.ok && item.duplicate === false).length, 1);
    assert.equal(results.filter((item) => !item.ok && item.status === 409).length, 1);
    const winners = [await entitled("race_a"), await entitled("race_b")].filter((ids) => ids.length > 0);
    assert.equal(winners.length, 1);
    assert.equal((await purchaseEvents("txn_race")).length, 1);
    const links = await db.database
      .select({ customerId: events.customerId })
      .from(events)
      .where(and(eq(events.projectId, projectId), eq(events.transactionId, "txn_race")));
    assert.equal(links.length, 1);

    const lateAssignment = await present("late");
    await data.confirmImpression(lateAssignment.id);
    await db.database
      .update(assignments)
      .set({ presentedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() })
      .where(eq(assignments.id, lateAssignment.id));
    const late = await data.completePurchase({
      assignmentId: lateAssignment.id,
      priceId: "pro_monthly",
      transactionId: "txn_late",
      store: "stripe",
      publishableProjectId: projectId,
    });
    assert.equal(late.ok, false);
    if (!late.ok) assert.match(late.error, /7-day/);
    assert.equal((await purchaseEvents("txn_late")).length, 0);
  });

  test("a connected store stays unverified until that project confirms it", async () => {
    const opened = await present("pending");
    const pending = await data.completePurchase({
      assignmentId: opened.id,
      priceId: "pro_monthly",
      transactionId: "txn_pending",
      store: "stripe",
      publishableProjectId: projectId,
    });
    assert.equal(pending.ok, true);
    if (pending.ok) assert.equal(pending.verified, false);
    assert.deepEqual(await entitled("pending"), []);
    assert.equal((await data.getCustomer(projectId, "pending"))?.priceLinks[0]?.status, "unverified");
    assert.equal((await purchaseEvents("txn_pending")).length, 0);

    const confirmed = await data.completePurchase({
      assignmentId: opened.id,
      priceId: "pro_monthly",
      transactionId: "txn_pending",
      store: "stripe",
      publishableProjectId: projectId,
      serverProjectId: projectId,
    });
    assert.equal(confirmed.ok, true);
    if (confirmed.ok) assert.equal(confirmed.duplicate, false);
    assert.deepEqual(await entitled("pending"), ["pro"]);
    const again = await data.completePurchase({
      assignmentId: opened.id,
      priceId: "pro_team",
      transactionId: "txn_pending",
      store: "stripe",
      serverProjectId: projectId,
    });
    assert.equal(again.ok, true);
    if (again.ok) assert.equal(again.duplicate, true);
    assert.equal((await purchaseEvents("txn_pending")).length, 1);
    assert.equal((await data.getCustomer(projectId, "pending"))?.priceLinks[0]?.priceId, "pro_monthly");

    const racing = await present("confirm_race");
    const waiting = await data.completePurchase({
      assignmentId: racing.id,
      priceId: "pro_monthly",
      transactionId: "txn_confirm_race",
      store: "stripe",
      publishableProjectId: projectId,
    });
    assert.equal(waiting.ok, true);
    if (waiting.ok) assert.equal(waiting.verified, false);
    const [firstConfirm, secondConfirm] = await Promise.all([
      data.completePurchase({
        assignmentId: racing.id,
        priceId: "pro_monthly",
        transactionId: "txn_confirm_race",
        store: "stripe",
        publishableProjectId: projectId,
        serverProjectId: projectId,
      }),
      data.completePurchase({
        assignmentId: racing.id,
        priceId: "pro_team",
        transactionId: "txn_confirm_race",
        store: "stripe",
        publishableProjectId: projectId,
        serverProjectId: projectId,
      }),
    ]);
    for (const result of [firstConfirm, secondConfirm]) assert.equal(result.ok, true);
    assert.equal([firstConfirm, secondConfirm].filter((result) => result.ok && result.duplicate === false).length, 1);
    assert.equal((await purchaseEvents("txn_confirm_race")).length, 1);
    assert.deepEqual(await entitled("confirm_race"), ["pro"]);
    assert.equal((await data.getCustomer(projectId, "confirm_race"))?.priceLinks[0]?.priceId, "pro_monthly");
    assert.equal((await data.getCustomer(projectId, "confirm_race"))?.priceLinks[0]?.status, "active");
  });

  test("two purchases for one customer both stay in the access snapshot", async () => {
    await data.rememberCustomer(projectId, "both");
    const [monthly, team] = await Promise.all([present("both"), present("both")]);
    const [left, right] = await Promise.all([
      data.completePurchase({
        assignmentId: monthly.id,
        priceId: "pro_monthly",
        transactionId: "txn_both_monthly",
        store: "stripe",
        publishableProjectId: projectId,
        serverProjectId: projectId,
      }),
      data.completePurchase({
        assignmentId: team.id,
        priceId: "pro_team",
        transactionId: "txn_both_team",
        store: "stripe",
        publishableProjectId: projectId,
        serverProjectId: projectId,
      }),
    ]);
    assert.equal(left.ok, true);
    assert.equal(right.ok, true);
    assert.deepEqual(await entitled("both"), ["pro", "team"]);
    const [stored] = await db.database
      .select({ snapshot: customers.accessSnapshot })
      .from(customers)
      .where(and(eq(customers.projectId, projectId), eq(customers.id, "both")))
      .limit(1);
    const ids = (JSON.parse(stored?.snapshot ?? "[]") as { id: string }[]).map((item) => item.id).sort();
    assert.deepEqual(ids, ["pro", "team"]);
  });

  test("a live line reads the subscription and an ended line does not", async () => {
    const bought = await charge({
      customerId: "contract",
      priceId: "pro_monthly",
      transactionId: "txn_contract",
      store: "stripe",
    });
    assert.equal(bought.result.ok, true);
    const profile = await data.getCustomer(projectId, "contract");
    const link = profile?.priceLinks[0];
    if (!link?.subscriptionId) throw new Error("The purchase has no subscription.");
    await db.database.update(subscriptions).set({ status: "past_due" }).where(eq(subscriptions.id, link.subscriptionId));
    assert.equal((await data.getCustomer(projectId, "contract"))?.priceLinks[0]?.status, "past_due");
    const listed = (await data.listCustomers(projectId)).find((customer) => customer.customerId === "contract");
    assert.equal(listed?.entitlements.includes("pro"), true);

    await db.database
      .update(customerPriceLinks)
      .set({ status: "expired" })
      .where(eq(customerPriceLinks.id, link.id));
    assert.equal((await data.getCustomer(projectId, "contract"))?.priceLinks[0]?.status, "expired");
    assert.deepEqual(await entitled("contract"), []);
    const ended = (await data.listCustomers(projectId)).find((customer) => customer.customerId === "contract");
    assert.equal(ended?.entitlements.includes("pro"), false);
  });

  test("paywall edits leave the commercial version and a price edit moves it", async () => {
    await data.rememberCustomer(projectId, "snap");
    const bought = await charge({
      customerId: "snap",
      priceId: "pro_monthly",
      transactionId: "txn_snap",
      store: "stripe",
    });
    assert.equal(bought.result.ok, true);
    const before = await meta();
    const [stored] = await db.database
      .select({ version: customers.accessCatalogVersion })
      .from(customers)
      .where(and(eq(customers.projectId, projectId), eq(customers.id, "snap")))
      .limit(1);
    assert.equal(stored?.version, before.catalogVersion);

    const current = await data.getProject(projectId);
    const sold = priceIds.filter((id) => id !== "missing_price");
    await data.saveProject(projectId, {
      ...current,
      offerings: [{ id: "plans", name: "Plans", priceIds: sold }],
      paywalls: [
        definePaywall({
          id: "offer",
          name: "Offer",
          status: "ready",
          platforms: ["web"],
          offeringId: "plans",
          priceIds: sold,
          tokens: defaultTokens,
          html: "<p>edited</p>",
        }),
      ],
    });
    const edited = await meta();
    assert.equal(edited.catalogVersion, before.catalogVersion);
    assert.equal(edited.revision, before.revision + 1);
    assert.deepEqual(await entitled("snap"), ["pro"]);

    const priced = await data.getProject(projectId);
    await data.saveProject(
      projectId,
      defineProject({
        ...priced,
        entitlements: [...priced.entitlements, { id: "extra", name: "Extra" }],
      }),
    );
    const bumped = await meta();
    assert.equal(bumped.catalogVersion, before.catalogVersion + 1);
    assert.deepEqual(await entitled("snap"), ["pro"]);
    const [fresh] = await db.database
      .select({ version: customers.accessCatalogVersion })
      .from(customers)
      .where(and(eq(customers.projectId, projectId), eq(customers.id, "snap")))
      .limit(1);
    assert.equal(fresh?.version, bumped.catalogVersion);
  });

  test("sync and a blank mapping leave the list price alone", async () => {
    const before = await data.getProject(projectId);
    const monthly = before.products[0]?.prices.find((price) => price.id === "pro_monthly");
    assert.equal(monthly?.amount, 499);
    const count = await data.syncStripePrices(projectId, [
      {
        stripePriceId: "price_usd",
        active: true,
        amount: 525,
        currency: "usd",
        type: "recurring",
        interval: "month",
      },
      {
        stripePriceId: "price_eur",
        active: true,
        amount: 480,
        currency: "eur",
        type: "recurring",
        interval: "month",
      },
      {
        stripePriceId: "price_missing",
        active: true,
        amount: 1,
        currency: "usd",
        type: "one_time",
        interval: null,
      },
    ]);
    assert.equal(count, 2);
    const synced = await data.getProject(projectId);
    const price = synced.products[0]?.prices.find((item) => item.id === "pro_monthly");
    assert.equal(price?.amount, 499);
    assert.equal(price?.currency, "USD");
    assert.equal(price?.mappings.find((item) => item.externalId === "price_usd")?.amount, 525);
    assert.equal(price?.mappings.find((item) => item.externalId === "price_eur")?.currency, "EUR");

    const recorded = await charge({
      customerId: "synced",
      priceId: "pro_monthly",
      transactionId: "txn_synced",
      store: "stripe",
      currency: "USD",
    });
    assert.equal(recorded.result.ok, true);
    assert.deepEqual(await purchaseEvents("txn_synced"), [
      { amountCents: 525, currency: "USD", customerId: "synced", priceId: "pro_monthly" },
    ]);

    await data.setStoreMapping(projectId, {
      productId: "pro",
      priceId: "pro_monthly",
      provider: "stripe",
      kind: "price",
      externalId: "price_gbp",
      amount: null,
      currency: "GBP",
    });
    const blanked = await data.getProject(projectId);
    const blank = blanked.products[0]?.prices
      .find((item) => item.id === "pro_monthly")
      ?.mappings.find((item) => item.externalId === "price_gbp");
    assert.equal(blank?.amount, undefined);
    assert.equal(blank?.currency, undefined);
    assert.equal(blanked.products[0]?.prices.find((item) => item.id === "pro_monthly")?.amount, 499);

    await data.setStoreMapping(projectId, {
      productId: "pro",
      priceId: "pro_monthly",
      provider: "stripe",
      kind: "price",
      externalId: "price_usd",
      amount: 0,
      currency: "USD",
    });
    const zero = (await data.getProject(projectId)).products[0]?.prices
      .find((item) => item.id === "pro_monthly")
      ?.mappings.find((item) => item.externalId === "price_usd");
    assert.equal(zero?.amount, 0);
    assert.equal(
      (await data.getProject(projectId)).products[0]?.prices.find((item) => item.id === "pro_monthly")?.mappings.length,
      5,
    );
    await data.removeStoreMapping(projectId, {
      productId: "pro",
      priceId: "pro_monthly",
      provider: "stripe",
      kind: "price",
      externalId: "price_gbp",
    });
    const left = (await data.getProject(projectId)).products[0]?.prices.find((item) => item.id === "pro_monthly");
    assert.equal(left?.mappings.some((item) => item.externalId === "price_gbp"), false);
    assert.equal(left?.mappings.some((item) => item.externalId === "price_eur"), true);
  });

  test("a price grants its own set only when it overrides", async () => {
    const team = await charge({
      customerId: "team_buyer",
      priceId: "pro_team",
      transactionId: "txn_team",
      store: "stripe",
    });
    assert.equal(team.result.ok, true);
    assert.deepEqual(await entitled("team_buyer"), ["team"]);
    const inherited = await charge({
      customerId: "inherit_buyer",
      priceId: "pro_inherit",
      transactionId: "txn_inherit",
      store: "stripe",
    });
    assert.equal(inherited.result.ok, true);
    assert.deepEqual(await entitled("inherit_buyer"), ["pro"]);

    await data.updateProductPrice(projectId, "pro", "pro_team", {
      nickname: "Team",
      active: true,
      amountCents: 2000,
      currency: "USD",
      type: "recurring",
      interval: "month",
      lookupKey: "",
      entitlements: null,
    });
    assert.deepEqual(await entitled("team_buyer"), ["pro"]);
    const price = (await data.getProject(projectId)).products[0]?.prices.find((item) => item.id === "pro_team");
    assert.equal(price?.entitlementOverride, false);
    assert.equal(price?.amount, 2000);
  });

  test("an entitlement removed from the catalog leaves access", async () => {
    const current = await data.getProject(projectId);
    if (!current.entitlements.some((item) => item.id === "extra")) {
      await data.saveProject(
        projectId,
        defineProject({
          ...current,
          entitlements: [...current.entitlements, { id: "extra", name: "Extra" }],
        }),
      );
    }
    await data.grantEntitlement(projectId, "retired_feature", "extra");
    assert.equal((await entitled("retired_feature")).includes("extra"), true);
    const granted = await data.getProject(projectId);
    await data.saveProject(
      projectId,
      defineProject({
        ...granted,
        entitlements: granted.entitlements.filter((item) => item.id !== "extra"),
      }),
    );
    assert.equal((await entitled("retired_feature")).includes("extra"), false);
    const grants = await data.getEntitlementGrants(projectId, "retired_feature");
    assert.equal(grants.some((grant) => grant.entitlementId === "extra" && !grant.revokedAt), true);
  });
});

describe("a push cannot overwrite a revision it does not hold", { concurrency: false }, () => {
  before(async () => {
    if ((await databaseName()) !== "rainman_test") {
      throw new Error("Refusing to write a database other than rainman_test.");
    }
    await migrateDatabase();
    await deleteProjects([raceKey, spaceKey]);
  });

  after(async () => {
    await deleteProjects([raceKey, spaceKey]);
  });

  test("stale, missing, and raced revisions leave the stored catalog", async () => {
    const created = await data.pushProject({
      organizationId: "org_hold",
      project: catalog("Race", "hold_race"),
      publicKey: raceKey,
      secretKey: "rm_secret_hold_race",
      environment: "production",
      revision: 99,
    });
    assert.equal(created.revision, 1);
    assert.equal((await meta(created.id)).catalogVersion, 1);

    await assert.rejects(
      () =>
        data.pushProject({
          organizationId: "org_hold",
          project: catalog("Moved", "hold_race"),
          publicKey: raceKey,
          secretKey: "rm_secret_hold_race",
          environment: "production",
        }),
      /Pull before pushing/,
    );
    assert.equal((await meta(created.id)).name, "Race");

    await assert.rejects(
      () =>
        data.pushProject({
          organizationId: "org_hold",
          project: catalog("Moved", "hold_race"),
          publicKey: raceKey,
          secretKey: "rm_secret_hold_race",
          environment: "development",
          revision: 1,
        }),
      /production project/,
    );
    assert.equal((await meta(created.id)).revision, 1);

    const [first, second] = await Promise.allSettled([
      data.pushProject({
        organizationId: "org_hold",
        project: catalog("First", "hold_race"),
        publicKey: raceKey,
        secretKey: "rm_secret_hold_race",
        environment: "production",
        revision: 1,
      }),
      data.pushProject({
        organizationId: "org_hold",
        project: catalog("Second", "hold_race"),
        publicKey: raceKey,
        secretKey: "rm_secret_hold_race",
        environment: "production",
        revision: 1,
      }),
    ]);
    const fulfilled = [first, second].filter((item) => item.status === "fulfilled");
    const rejected = [first, second].filter((item) => item.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    if (rejected[0]?.status === "rejected") assert.match(String(rejected[0].reason), /newer catalog/);
    const stored = await meta(created.id);
    assert.equal(stored.revision, 2);
    assert.equal(stored.catalogVersion, 1);
    assert.ok(stored.name === "First" || stored.name === "Second");

    await assert.rejects(
      () =>
        data.pushProject({
          organizationId: "org_hold",
          project: catalog("Stale", "hold_race"),
          publicKey: raceKey,
          secretKey: "rm_secret_hold_race",
          environment: "production",
          revision: 1,
        }),
      /newer catalog/,
    );
    assert.equal((await meta(created.id)).name, stored.name);

    const current = await data.getProject(created.id);
    const [saved, lost] = await Promise.allSettled([
      data.saveProject(created.id, { ...current, name: "Studio one" }),
      data.saveProject(created.id, { ...current, name: "Studio two" }),
    ]);
    assert.equal([saved, lost].filter((item) => item.status === "fulfilled").length, 1);
    assert.equal([saved, lost].filter((item) => item.status === "rejected").length, 1);
    const studio = await meta(created.id);
    assert.equal(studio.revision, 3);
    assert.equal(studio.catalogVersion, 1);
    assert.ok(studio.name === "Studio one" || studio.name === "Studio two");
    assert.equal((await data.getProject(created.id)).name, studio.name);
  });

  test("a trimmed key is the same project and an empty key is refused", async () => {
    const created = await data.pushProject({
      organizationId: "org_hold",
      project: catalog("Space", "hold_space"),
      publicKey: ` ${spaceKey} `,
      secretKey: " rm_secret_hold_space ",
      environment: "production",
    });
    const updated = await data.pushProject({
      organizationId: "org_hold",
      project: catalog("Space renamed", "hold_space"),
      publicKey: spaceKey,
      secretKey: "rm_secret_hold_space",
      environment: "production",
      revision: created.revision,
    });
    assert.equal(updated.id, created.id);
    assert.equal(updated.revision, 2);
    await assert.rejects(
      () =>
        data.pushProject({
          organizationId: "org_hold",
          project: catalog("Space", "hold_space"),
          publicKey: " ",
          secretKey: "rm_secret_hold_space",
          environment: "production",
        }),
      /publishable key/,
    );
  });
});
