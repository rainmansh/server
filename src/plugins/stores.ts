import type { RainmanPlugin } from "../plugin.ts";
import type { RainmanStores } from "../stores.ts";
import { appStoreWebhook } from "./app-store-webhook.ts";
import { gumroadWebhook } from "./gumroad-webhook.ts";
import { playWebhook } from "./play-webhook.ts";
import { shopifyWebhook } from "./shopify-webhook.ts";
import { stripeWebhook } from "./stripe-webhook.ts";
import { createEndpoint } from "../plugin.ts";

export function stripe(options: { secretKey: string; webhookSecret?: string }): RainmanPlugin {
  const secretKey = options.secretKey.trim();
  const webhookSecret = options.webhookSecret?.trim() ?? "";
  if (!secretKey) throw new Error("Stripe needs a secret key.");
  return {
    id: "stripe",
    deviceStore: "stripe",
    stores: { stripe: { secretKey } },
    ...(webhookSecret
      ? {
          endpoints: {
            webhook: createEndpoint("/stores/stripe/webhook", { method: "POST" }, (context) =>
              stripeWebhook(context.request, webhookSecret),
            ),
          },
        }
      : {}),
  };
}

export function appStore(
  options: NonNullable<RainmanStores["appStore"]> & { rootCertificate?: string },
): RainmanPlugin {
  const bundleId = options.bundleId?.trim() ?? "";
  const rootCertificate = options.rootCertificate?.trim() ?? "";
  return {
    id: "app_store",
    deviceStore: "app_store",
    stores: {
      appStore: {
        ...(options.issuerId ? { issuerId: options.issuerId } : {}),
        ...(options.keyId ? { keyId: options.keyId } : {}),
        ...(options.privateKey ? { privateKey: options.privateKey } : {}),
        ...(bundleId ? { bundleId } : {}),
      },
    },
    endpoints: {
      webhook: createEndpoint("/stores/app-store/webhook", { method: "POST" }, (context) =>
        appStoreWebhook(context.request, {
          ...(bundleId ? { bundleId } : {}),
          ...(rootCertificate ? { rootCertificate } : {}),
        }),
      ),
    },
  };
}

export function play(
  options: NonNullable<RainmanStores["play"]> & { pushCertificate?: string },
): RainmanPlugin {
  const packageName = options.packageName?.trim() ?? "";
  const serviceAccount = options.serviceAccount?.trim() ?? "";
  const pushAudience = options.pushAudience?.trim() ?? "";
  const pushServiceAccount = options.pushServiceAccount?.trim() ?? "";
  const pushCertificate = options.pushCertificate?.trim() ?? "";
  const account = serviceAccount ? readPlayAccount(serviceAccount) : null;
  const notifying = Boolean(packageName && account);
  const identified = Boolean(pushAudience && pushServiceAccount);
  if ((notifying || pushAudience || pushServiceAccount || pushCertificate) && !(notifying && identified)) {
    throw new Error("Play notifications need a package name, a Play service account, a Pub/Sub audience, and the push service account.");
  }
  return {
    id: "play",
    deviceStore: "play",
    stores: {
      play: {
        ...(packageName ? { packageName } : {}),
        ...(serviceAccount ? { serviceAccount } : {}),
        ...(pushAudience ? { pushAudience } : {}),
        ...(pushServiceAccount ? { pushServiceAccount } : {}),
      },
    },
    ...(account && notifying && identified
      ? {
          endpoints: {
            webhook: createEndpoint("/stores/play/webhook", { method: "POST" }, (context) =>
              playWebhook(context.request, {
                packageName,
                clientEmail: account.clientEmail,
                privateKey: account.privateKey,
                pushAudience,
                pushServiceAccount,
                ...(pushCertificate ? { pushCertificate } : {}),
              }),
            ),
          },
        }
      : {}),
  };
}

export function shopify(options: NonNullable<RainmanStores["shopify"]>): RainmanPlugin {
  const shop = options.shop.trim();
  const accessToken = options.accessToken.trim();
  const webhookSecret = options.webhookSecret?.trim() ?? "";
  if (!shop || !accessToken) throw new Error("Shopify needs a shop and an access token.");
  return {
    id: "shopify",
    stores: { shopify: { shop, accessToken } },
    ...(webhookSecret
      ? {
          endpoints: {
            webhook: createEndpoint("/stores/shopify/webhook", { method: "POST" }, (context) =>
              shopifyWebhook(context.request, webhookSecret),
            ),
          },
        }
      : {}),
  };
}

export function gumroad(options: NonNullable<RainmanStores["gumroad"]>): RainmanPlugin {
  const accessToken = options.accessToken.trim();
  const sellerId = options.sellerId?.trim() ?? "";
  if (!accessToken) throw new Error("Gumroad needs an access token.");
  return {
    id: "gumroad",
    stores: { gumroad: { accessToken, ...(sellerId ? { sellerId } : {}) } },
    endpoints: {
      webhook: createEndpoint("/stores/gumroad/webhook", { method: "POST" }, (context) =>
        gumroadWebhook(context.request, { accessToken, ...(sellerId ? { sellerId } : {}) }),
      ),
    },
  };
}

function readPlayAccount(serviceAccount: string) {
  let parsed: { client_email?: string; private_key?: string };
  try {
    parsed = JSON.parse(serviceAccount) as { client_email?: string; private_key?: string };
  } catch {
    throw new Error("Play needs a service account.");
  }
  const clientEmail = parsed.client_email?.trim() ?? "";
  const privateKey = parsed.private_key?.trim() ?? "";
  if (!clientEmail || !privateKey) throw new Error("Play needs a service account.");
  return { clientEmail, privateKey };
}
