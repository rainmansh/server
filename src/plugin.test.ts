import assert from "node:assert/strict";
import { test } from "node:test";
import { compilePlugins, createEndpoint, type RainmanPlugin } from "./plugin.ts";
import { rainman } from "./rainman.ts";
import { appStore, play, shopify, stripe } from "./plugins/stores.ts";
import { StubError, stubs } from "./stubs.ts";

test("a device store plugin lists that store, and its credentials stay on the handler", () => {
  const compiled = compilePlugins([
    stripe({ secretKey: "sk_test" }),
    appStore({}),
    play({}),
    shopify({ shop: "example.myshopify.com", accessToken: "token" }),
  ]);
  assert.deepEqual(compiled.deviceStores, ["stripe", "app_store", "play"]);
  assert.equal(compiled.endpoints.has("POST /stores/shopify/webhook"), false);
  const billing = rainman({ plugins: [stripe({ secretKey: "sk_test" })] });
  assert.equal(billing.stores.stripe?.secretKey, "sk_test");
});

test("a plugin cannot replace a core route", () => {
  const plugin: RainmanPlugin = {
    id: "extra",
    endpoints: {
      access: createEndpoint("/access", { method: "POST" }, async () => new Response(null)),
    },
  };
  assert.throws(() => compilePlugins([plugin]), /cannot replace POST \/access/);
});

test("a Play webhook names the Pub/Sub audience and service account", () => {
  const serviceAccount = JSON.stringify({
    client_email: "play@example.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nYQ==\n-----END PRIVATE KEY-----",
  });
  assert.throws(
    () => play({ packageName: "com.example.app", serviceAccount }),
    /Pub\/Sub audience/,
  );
  const compiled = compilePlugins([
    play({
      packageName: "com.example.app",
      serviceAccount,
      pushAudience: "https://example.com/stores/play/webhook",
      pushServiceAccount: "pubsub@example.iam.gserviceaccount.com",
    }),
  ]);
  assert.equal(compiled.endpoints.has("POST /stores/play/webhook"), true);
});

test("a stub id is refused", () => {
  for (const stub of Object.values(stubs)) {
    assert.equal(stub.status, "stub");
    assert.throws(
      () => compilePlugins([{ id: stub.id }]),
      (error: unknown) => {
        assert.ok(error instanceof StubError);
        assert.equal(error.stub, stub.id);
        assert.match(error.message, /is a stub/);
        return true;
      },
    );
  }
});

test("two plugins cannot provide the same device store", () => {
  const extra: RainmanPlugin = { id: "other_stripe", deviceStore: "stripe" };
  assert.throws(() => compilePlugins([stripe({ secretKey: "sk_test" }), extra]), /both provide stripe/);
});
