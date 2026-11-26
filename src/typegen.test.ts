import assert from "node:assert/strict";
import test from "node:test";
import { defineProject, defaultTokens } from "@rain-man/schema";
import { emitSwiftCatalog } from "./typegen.ts";

test("typegen writes one Swift enum per id list", () => {
  const swift = emitSwiftCatalog(
    defineProject({
      id: "app",
      name: "App",
      entitlements: [{ id: "pro", name: "Pro" }],
      products: [
        {
          id: "pro",
          name: "Pro",
          entitlements: [{ entitlementId: "pro" }],
          prices: [{ id: "pro_monthly", amount: 500, currency: "USD", type: "recurring", interval: "month" }],
        },
      ],
      placements: [{ id: "bandwidth_limit", description: "Limit" }],
      offerings: [{ id: "monthly", name: "Monthly", priceIds: ["pro_monthly"] }],
      paywalls: [
        {
          id: "offer",
          name: "Offer",
          status: "ready",
          platforms: ["web"],
          offeringId: "monthly",
          tokens: defaultTokens,
          html: "<p>Hi</p>",
        },
      ],
    }),
  );
  assert.match(swift, /case bandwidthLimit = "bandwidth_limit"/);
  assert.match(swift, /case monthly = "monthly"/);
  assert.match(swift, /enum RainmanOffering/);
  assert.match(swift, /case pro = "pro"/);
  assert.match(swift, /case proMonthly = "pro_monthly"/);
  assert.match(swift, /enum RainmanPlacement/);
  assert.match(swift, /enum RainmanPrice/);
});
