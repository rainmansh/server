import { verify, X509Certificate } from "node:crypto";
import { applyStoreSignal, updateSubscriptionStatus } from "@rain-man/db/internal/data";
import { acceptStoreReport, storeTime } from "./store-report.ts";

// App Store Server Notifications V2, checked the way Apple's SignedDataVerifier checks them.
// The chain is three certificates. The leaf carries 1.2.840.113635.100.6.11.1, the intermediate
// carries 1.2.840.113635.100.6.2.1, and that intermediate is signed by the Apple root held here.
// When Apple changes that verifier, this check changes with it.

const leafOid = "1.2.840.113635.100.6.11.1";
const intermediateOid = "1.2.840.113635.100.6.2.1";

// Apple Root CA - G3. App Store Server Notifications chain to this certificate.
export const appleRootCertificate = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS
QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u
IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN
MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS
b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y
aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49
AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf
TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517
IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA
MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4
at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM
6BgD56KyKA==
-----END CERTIFICATE-----`;

const mismatch = "The store signature did not match.";

export function appStoreWebhook(
  request: Request,
  options: { bundleId?: string; rootCertificate?: string },
) {
  return receiveAppStore(request, options.rootCertificate?.trim() || appleRootCertificate, options.bundleId?.trim() ?? "");
}

async function receiveAppStore(request: Request, rootCertificate: string, bundleId: string) {
  const raw = await request.text();
  let body: { signedPayload?: string };
  try {
    body = JSON.parse(raw) as { signedPayload?: string };
  } catch {
    return Response.json({ error: "Expected a store notification." }, { status: 400 });
  }
  let notification: AppStoreNotification;
  try {
    notification = verifyStoreJws(body.signedPayload ?? "", rootCertificate) as AppStoreNotification;
  } catch (error) {
    const message = error instanceof Error ? error.message : mismatch;
    return Response.json({ error: message }, { status: 400 });
  }
  const type = notification.notificationType?.trim() ?? "";
  const subtype = notification.subtype?.trim() ?? "";
  const eventId = notification.notificationUUID?.trim() ?? "";
  if ((notification.version ?? "").trim() !== "2.0") {
    return Response.json({ error: "This App Store notification must use version 2.0." }, { status: 400 });
  }
  if (!type || !eventId) return Response.json({ error: "Expected a store notification." }, { status: 400 });
  if (bundleId && notification.data?.bundleId?.trim() !== bundleId) {
    return Response.json({ error: "That notification is for a different app." }, { status: 400 });
  }
  let transaction: AppStoreTransaction = {};
  let renewal: AppStoreRenewal = {};
  try {
    if (notification.data?.signedTransactionInfo) {
      transaction = verifyStoreJws(notification.data.signedTransactionInfo, rootCertificate) as AppStoreTransaction;
    }
    if (notification.data?.signedRenewalInfo) {
      renewal = verifyStoreJws(notification.data.signedRenewalInfo, rootCertificate) as AppStoreRenewal;
    }
  } catch {
    return Response.json({ error: mismatch }, { status: 400 });
  }
  const externalId = (transaction.originalTransactionId || renewal.originalTransactionId || "").trim();
  const decision = appStoreDecision(type, subtype);
  if (!decision) return acceptStoreReport(request, "app_store", eventId, async () => false);
  if (!externalId) return Response.json({ error: "Expected a store notification." }, { status: 400 });
  const when = storeTime(notification.signedDate);
  const periodEnd = storeTime(transaction.expiresDate);
  const graceEnd = storeTime(renewal.gracePeriodExpiresDate);
  return acceptStoreReport(request, "app_store", eventId, async (projectId) => {
    if (decision.kind === "cancel") {
      await updateSubscriptionStatus(projectId, {
        store: "app_store",
        externalId,
        status: "canceled",
        cancelAtPeriodEnd: true,
        ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
        ...(when ? { storeEventAt: when } : {}),
      });
      return true;
    }
    await applyStoreSignal(projectId, {
      store: "app_store",
      externalId,
      signal: decision.signal,
      ...(decision.signal === "grace_period" && graceEnd ? { accessUntil: graceEnd } : {}),
      ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
      ...(when ? { storeEventAt: when } : {}),
    });
    return true;
  });
}

export function appStoreDecision(type: string, subtype: string) {
  if (type === "DID_FAIL_TO_RENEW" && subtype === "GRACE_PERIOD") return { kind: "signal" as const, signal: "grace_period" };
  if (type === "DID_FAIL_TO_RENEW") return { kind: "signal" as const, signal: "billing_retry" };
  if (type === "GRACE_PERIOD_EXPIRED") return { kind: "signal" as const, signal: "grace_expired" };
  if (
    type === "SUBSCRIBED" ||
    type === "OFFER_REDEEMED" ||
    type === "ONE_TIME_CHARGE" ||
    type === "DID_RENEW" ||
    type === "REFUND_REVERSED"
  ) {
    return { kind: "signal" as const, signal: "recovered" };
  }
  if (type === "EXPIRED") return { kind: "signal" as const, signal: "expired" };
  if (type === "REFUND") return { kind: "signal" as const, signal: "refunded" };
  if (type === "REVOKE") return { kind: "signal" as const, signal: "revoked" };
  if (type === "DID_CHANGE_RENEWAL_STATUS" && subtype === "AUTO_RENEW_DISABLED") return { kind: "cancel" as const };
  if (type === "DID_CHANGE_RENEWAL_STATUS" && subtype === "AUTO_RENEW_ENABLED") {
    return { kind: "signal" as const, signal: "recovered" };
  }
  return null;
}

export function verifyStoreJws(token: string, rootPem: string) {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new Error(mismatch);
  let header: { alg?: string; x5c?: unknown };
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as { alg?: string; x5c?: unknown };
  } catch {
    throw new Error(mismatch);
  }
  if (header.alg !== "ES256" || !Array.isArray(header.x5c) || header.x5c.length !== 3) throw new Error(mismatch);
  const certs = header.x5c.map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) throw new Error(mismatch);
    return new X509Certificate(derToPem(entry));
  });
  const leaf = certs[0];
  const intermediate = certs[1];
  if (!leaf || !intermediate || !certs[2] || !intermediate.ca) throw new Error(mismatch);
  const root = new X509Certificate(rootPem);
  if (leaf.issuer !== intermediate.subject || !leaf.verify(intermediate.publicKey)) throw new Error(mismatch);
  if (intermediate.issuer !== root.subject || !intermediate.verify(root.publicKey)) throw new Error(mismatch);
  if (!certificateCarries(leaf, leafOid) || !certificateCarries(intermediate, intermediateOid)) throw new Error(mismatch);
  const now = Date.now();
  for (const cert of [leaf, intermediate, root]) {
    if (Date.parse(cert.validFrom) - 60_000 > now || Date.parse(cert.validTo) + 60_000 < now) throw new Error(mismatch);
  }
  const signature = Buffer.from(parts[2], "base64url");
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  if (!verify("sha256", signed, { key: leaf.publicKey, dsaEncoding: "ieee-p1363" }, signature)) throw new Error(mismatch);
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(mismatch);
  }
}

function certificateCarries(cert: X509Certificate, oid: string) {
  return cert.raw.includes(oidBytes(oid));
}

function oidBytes(oid: string) {
  const parts = oid.split(".").map((part) => Number(part));
  const first = parts[0];
  const second = parts[1];
  if (first === undefined || second === undefined || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    throw new Error(mismatch);
  }
  const bytes = [first * 40 + second];
  for (const part of parts.slice(2)) {
    const encoded = [part & 0x7f];
    let value = part >> 7;
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80);
      value >>= 7;
    }
    bytes.push(...encoded);
  }
  return Buffer.from(bytes);
}

function derToPem(der: string) {
  const body = der.replace(/\s/g, "").match(/.{1,64}/g)?.join("\n") ?? der;
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
}

type AppStoreNotification = {
  notificationType?: string;
  subtype?: string;
  notificationUUID?: string;
  version?: string;
  signedDate?: number;
  data?: {
    bundleId?: string;
    signedTransactionInfo?: string;
    signedRenewalInfo?: string;
  };
};

type AppStoreTransaction = {
  originalTransactionId?: string;
  expiresDate?: number;
};

type AppStoreRenewal = {
  originalTransactionId?: string;
  gracePeriodExpiresDate?: number;
};
