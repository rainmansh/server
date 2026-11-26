import { AsyncLocalStorage } from "node:async_hooks";

export type RainmanStores = {
  stripe?: { secretKey: string };
  appStore?: { issuerId?: string; keyId?: string; privateKey?: string; bundleId?: string };
  play?: { packageName?: string; serviceAccount?: string; pushAudience?: string; pushServiceAccount?: string };
  shopify?: { shop: string; accessToken: string; webhookSecret?: string };
  gumroad?: { accessToken: string; sellerId?: string };
};

const storage = new AsyncLocalStorage<RainmanStores>();

export function runWithStores<T>(stores: RainmanStores, run: () => T): T {
  return storage.run(stores, run);
}

export function currentStores() {
  return storage.getStore();
}
