import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { applyStoreSignal } from "@rain-man/db/internal/data";
import { acceptStoreReport, storeTime } from "./store-report.ts";

// Real-time developer notifications. The push is a Google-signed Pub/Sub token.
// Subscription state comes from purchases.subscriptionsv2. A voided subscription is
// confirmed with purchases.voidedpurchases type 1, and a voided one-time product with type 0.
// When Google changes those contracts, this route changes with them.

const mismatch = "The store signature did not match.";
const googleCertsUrl = "https://www.googleapis.com/oauth2/v3/certs";

const playSignals: Record<string, string> = {
  SUBSCRIPTION_STATE_ACTIVE: "recovered",
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: "in_grace_period",
  SUBSCRIPTION_STATE_ON_HOLD: "on_hold",
  SUBSCRIPTION_STATE_PAUSED: "paused",
  SUBSCRIPTION_STATE_PENDING: "pending",
  SUBSCRIPTION_STATE_CANCELED: "canceled",
  SUBSCRIPTION_STATE_EXPIRED: "expired",
  SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: "expired",
};

export function playVoidedListType(productType: number) {
  if (productType === 1) return 1;
  if (productType === 2) return 0;
  return undefined;
}

export function playWebhook(
  request: Request,
  options: {
    packageName: string;
    clientEmail: string;
    privateKey: string;
    pushAudience: string;
    pushServiceAccount: string;
    pushCertificate?: string;
  },
) {
  return receivePlay(request, options);
}

async function receivePlay(
  request: Request,
  options: {
    packageName: string;
    clientEmail: string;
    privateKey: string;
    pushAudience: string;
    pushServiceAccount: string;
    pushCertificate?: string;
  },
) {
  try {
    await verifyPlayPush(request, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : mismatch;
    return Response.json({ error: message }, { status: 400 });
  }
  const raw = await request.text();
  let body: PlayPush;
  try {
    body = JSON.parse(raw) as PlayPush;
  } catch {
    return Response.json({ error: "Expected a store notification." }, { status: 400 });
  }
  const encoded = body.message?.data?.trim() ?? "";
  const eventId = body.message?.messageId?.trim() ?? "";
  if (!encoded || !eventId) return Response.json({ error: "Expected a store notification." }, { status: 400 });
  let notice: PlayNotice;
  try {
    notice = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as PlayNotice;
  } catch {
    return Response.json({ error: "Expected a store notification." }, { status: 400 });
  }
  if (notice.packageName?.trim() !== options.packageName) {
    return Response.json({ error: "That notification is for a different app." }, { status: 400 });
  }
  if (notice.testNotification) return acceptStoreReport(request, "play", eventId, async () => false);
  const when = storeTime(notice.eventTimeMillis);
  const voidedNotice = notice.voidedPurchaseNotification;
  const voided = voidedNotice?.purchaseToken?.trim() ?? "";
  if (voided) {
    if (voidedNotice?.refundType === 2) return acceptStoreReport(request, "play", eventId, async () => false);
    const listType = playVoidedListType(voidedNotice?.productType ?? Number.NaN);
    if (listType === undefined) return Response.json({ error: "Expected a store notification." }, { status: 400 });
    return acceptStoreReport(request, "play", eventId, async (projectId) => {
      if (!(await playPurchaseVoided(options, voided, listType, when))) {
        throw new Error(playPurchaseMessage);
      }
      await applyStoreSignal(projectId, {
        store: "play",
        externalId: voided,
        signal: "revoked",
        ...(when ? { storeEventAt: when } : {}),
      });
      return true;
    });
  }
  const oneTime = notice.oneTimeProductNotification;
  if (oneTime) {
    const token = oneTime.purchaseToken?.trim() ?? "";
    const sku = oneTime.sku?.trim() ?? "";
    if (!token || (oneTime.notificationType === 2 && !sku)) {
      return Response.json({ error: "Expected a store notification." }, { status: 400 });
    }
    if (oneTime.notificationType !== 2) return acceptStoreReport(request, "play", eventId, async () => false);
    return acceptStoreReport(request, "play", eventId, async (projectId) => {
      const purchase = await readPlayProduct(options, sku, token);
      if (purchase.purchaseState !== 1) throw new Error(playPurchaseMessage);
      await applyStoreSignal(projectId, {
        store: "play",
        externalId: token,
        signal: "revoked",
        ...(when ? { storeEventAt: when } : {}),
      });
      return true;
    });
  }
  const subscription = notice.subscriptionNotification;
  const token = subscription?.purchaseToken?.trim() ?? "";
  if (!token) return Response.json({ error: "Expected a store notification." }, { status: 400 });
  return acceptStoreReport(request, "play", eventId, async (projectId) => {
    const purchase = await readPlaySubscription(options, token);
    const signal = playSignals[purchase.subscriptionState?.trim() ?? ""];
    if (!signal) throw new Error("That billing signal is not one Rainman reconciles.");
    const expiry = storeTime(purchase.lineItems?.find((item) => item.expiryTime)?.expiryTime);
    await applyStoreSignal(projectId, {
      store: "play",
      externalId: token,
      signal,
      ...(signal === "in_grace_period" && expiry ? { accessUntil: expiry } : {}),
      ...(expiry ? { currentPeriodEnd: expiry } : {}),
      ...(signal === "canceled" ? { cancelAtPeriodEnd: true } : {}),
      ...(when ? { storeEventAt: when } : {}),
    });
    return true;
  });
}

const playPurchaseMessage = "Play did not return that purchase.";

async function verifyPlayPush(
  request: Request,
  options: { pushAudience: string; pushServiceAccount: string; pushCertificate?: string },
) {
  const header = request.headers.get("authorization")?.trim() ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!token || /\s/.test(token)) throw new Error(mismatch);
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Error(mismatch);
  const [encodedHeader, encodedClaims, encodedSignature] = parts;
  if (!encodedHeader || !encodedClaims || !encodedSignature) throw new Error(mismatch);
  let jose: { alg?: string; kid?: unknown };
  let claims: PlayPushClaims;
  try {
    jose = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as { alg?: string; kid?: unknown };
    claims = JSON.parse(Buffer.from(encodedClaims, "base64url").toString("utf8")) as PlayPushClaims;
  } catch {
    throw new Error(mismatch);
  }
  if (jose.alg !== "RS256") throw new Error(mismatch);
  const key = options.pushCertificate?.trim()
    ? publicKeyFromCertificate(options.pushCertificate)
    : await googlePushKey(typeof jose.kid === "string" ? jose.kid : "");
  const signature = Buffer.from(encodedSignature, "base64url");
  if (!verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedClaims}`), key, signature)) throw new Error(mismatch);
  const now = Math.floor(Date.now() / 1000);
  const issuer = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  if (!issuer || claims.aud !== options.pushAudience || claims.email !== options.pushServiceAccount) throw new Error(mismatch);
  if (claims.email_verified !== true) throw new Error(mismatch);
  if (typeof claims.exp !== "number" || typeof claims.iat !== "number") throw new Error(mismatch);
  if (claims.exp <= now - 60 || claims.iat > now + 60) throw new Error(mismatch);
}

function publicKeyFromCertificate(certificate: string) {
  try {
    return createPublicKey(certificate);
  } catch {
    throw new Error(mismatch);
  }
}

let googleCerts: { expires: number; keys: Map<string, KeyObject> } | null = null;

async function googlePushKey(kid: string) {
  if (!kid) throw new Error(mismatch);
  const now = Date.now();
  if (!googleCerts || googleCerts.expires <= now || !googleCerts.keys.has(kid)) {
    googleCerts = { expires: now + 60 * 60 * 1000, keys: await fetchGoogleCerts() };
  }
  const key = googleCerts.keys.get(kid);
  if (!key) throw new Error(mismatch);
  return key;
}

async function fetchGoogleCerts() {
  const response = await fetch(googleCertsUrl);
  if (!response.ok) throw new Error(mismatch);
  const body = (await response.json()) as {
    keys?: Array<{ kid?: string; kty?: string; n?: string; e?: string; alg?: string }>;
  };
  const keys = new Map<string, KeyObject>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA" || (jwk.alg && jwk.alg !== "RS256") || !jwk.kid || !jwk.n || !jwk.e) continue;
    try {
      keys.set(jwk.kid, createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" }));
    } catch {
      throw new Error(mismatch);
    }
  }
  if (keys.size === 0) throw new Error(mismatch);
  return keys;
}

async function readPlaySubscription(
  options: { packageName: string; clientEmail: string; privateKey: string },
  purchaseToken: string,
) {
  const response = await playGet(options, `/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`);
  if (!response.ok) throw new Error("Play did not return that subscription.");
  return (await response.json()) as { subscriptionState?: string; lineItems?: Array<{ expiryTime?: string }> };
}

async function readPlayProduct(
  options: { packageName: string; clientEmail: string; privateKey: string },
  productId: string,
  purchaseToken: string,
) {
  const response = await playGet(
    options,
    `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`,
  );
  if (!response.ok) throw new Error(playPurchaseMessage);
  return (await response.json()) as { purchaseState?: number };
}

async function playPurchaseVoided(
  options: { packageName: string; clientEmail: string; privateKey: string },
  purchaseToken: string,
  listType: number,
  eventTime: string | undefined,
) {
  const now = Date.now();
  const earliest = now - 29 * 24 * 60 * 60 * 1000;
  const event = eventTime ? Date.parse(eventTime) : now;
  const start = Math.min(now, Math.max(earliest, (Number.isFinite(event) ? event : now) - 60 * 60 * 1000));
  let page = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const params = new URLSearchParams({
      startTime: String(start),
      endTime: String(now),
      type: String(listType),
      maxResults: "1000",
    });
    if (page) params.set("token", page);
    const response = await playGet(options, `/purchases/voidedpurchases?${params}`);
    if (!response.ok) throw new Error(playPurchaseMessage);
    const body = (await response.json()) as {
      voidedPurchases?: Array<{ purchaseToken?: string }>;
      tokenPagination?: { nextPageToken?: string };
    };
    if (body.voidedPurchases?.some((item) => item.purchaseToken?.trim() === purchaseToken)) return true;
    const next = body.tokenPagination?.nextPageToken?.trim() ?? "";
    if (!next || next === page) return false;
    page = next;
  }
  return false;
}

async function playGet(
  options: { packageName: string; clientEmail: string; privateKey: string },
  path: string,
) {
  const accessToken = await playAccessToken(options);
  return fetch(
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(options.packageName)}${path}`,
    { headers: { authorization: `Bearer ${accessToken}` } },
  );
}

async function playAccessToken(options: { clientEmail: string; privateKey: string }) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claim = Buffer.from(
    JSON.stringify({
      iss: options.clientEmail,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  ).toString("base64url");
  const unsigned = `${header}.${claim}`;
  const signature = sign("RSA-SHA256", Buffer.from(unsigned), options.privateKey).toString("base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });
  if (!response.ok) throw new Error("Play did not return that subscription.");
  const token = (await response.json()) as { access_token?: string };
  if (!token.access_token?.trim()) throw new Error("Play did not return that subscription.");
  return token.access_token;
}

type PlayPush = { message?: { data?: string; messageId?: string } };

type PlayPushClaims = {
  iss?: string;
  aud?: unknown;
  email?: string;
  email_verified?: unknown;
  exp?: unknown;
  iat?: unknown;
};

type PlayNotice = {
  packageName?: string;
  eventTimeMillis?: string;
  testNotification?: unknown;
  subscriptionNotification?: { notificationType?: number; purchaseToken?: string };
  oneTimeProductNotification?: { notificationType?: number; purchaseToken?: string; sku?: string };
  voidedPurchaseNotification?: { purchaseToken?: string; productType?: number; refundType?: number };
};
