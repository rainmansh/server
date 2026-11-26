import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { playVoidedListType, playWebhook } from "./play-webhook.ts";

const audience = "https://example.com/stores/play/webhook";
const email = "pubsub@example.iam.gserviceaccount.com";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const certificate = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

test("a voided Play subscription uses the documented list type", () => {
  assert.equal(playVoidedListType(1), 1);
  assert.equal(playVoidedListType(2), 0);
  assert.equal(playVoidedListType(0), undefined);
});

test("a Play notification requires Google's push token", async () => {
  const missing = await playWebhook(notification("{}"), playOptions());
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as { error: string }).error, "The store signature did not match.");

  const wrongAccount = await playWebhook(
    notification("{}", playToken({ email: "other@example.iam.gserviceaccount.com" })),
    playOptions(),
  );
  assert.equal(wrongAccount.status, 400);

  const accepted = await playWebhook(notification("not-json", playToken()), playOptions());
  assert.equal(accepted.status, 400);
  assert.equal(((await accepted.json()) as { error: string }).error, "Expected a store notification.");
});

test("a Play push uses the certificate Google publishes for that key id", async () => {
  const jwk = keys.publicKey.export({ format: "jwk" }) as { kty: string; n: string; e: string };
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://www.googleapis.com/oauth2/v3/certs") {
      return Response.json({ keys: [{ ...jwk, kid: "google-key", alg: "RS256" }] });
    }
    throw new Error(url);
  };
  try {
    const response = await playWebhook(
      notification("not-json", playToken({ kid: "google-key" })),
      playOptions(false),
    );
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: string }).error, "Expected a store notification.");
    const unknown = await playWebhook(
      notification("{}", playToken({ kid: "missing-key" })),
      playOptions(false),
    );
    assert.equal(unknown.status, 400);
    assert.equal(((await unknown.json()) as { error: string }).error, "The store signature did not match.");
  } finally {
    globalThis.fetch = original;
  }
});

function playOptions(certificateKey = true) {
  return {
    packageName: "com.example.app",
    clientEmail: "play@example.iam.gserviceaccount.com",
    privateKey: "unused",
    pushAudience: audience,
    pushServiceAccount: email,
    ...(certificateKey ? { pushCertificate: certificate } : {}),
  };
}

function notification(body: string, authorization?: string) {
  return new Request("http://localhost/stores/play/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization ? { authorization } : {}),
    },
    body,
  });
}

function playToken(input: { email?: string; kid?: string; privateKey?: KeyObject } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: input.kid ?? "test" })).toString("base64url");
  const claim = Buffer.from(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud: audience,
      email: input.email ?? email,
      email_verified: true,
      iat: now,
      exp: now + 3600,
    }),
  ).toString("base64url");
  const unsigned = `${header}.${claim}`;
  const signature = sign("RSA-SHA256", Buffer.from(unsigned), input.privateKey ?? keys.privateKey).toString("base64url");
  return `Bearer ${unsigned}.${signature}`;
}
