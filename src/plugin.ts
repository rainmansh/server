import type { SubscriptionChangeNotice } from "@rain-man/db/internal/listeners";
import { refuseStub } from "./stubs.ts";
import type { RainmanStores } from "./stores.ts";

export type AccessReading = {
  customerId: string;
  userId?: string;
  organizationId: string | null;
  role: string | null;
  seated: boolean | null;
  entitlements: string[];
  access: Array<{
    id: string;
    type?: "boolean" | "number" | "enum";
    value?: number | string | null;
    expiresAt?: string | null;
  }>;
  grants: unknown[];
};

export type RainmanContext = {
  request: Request;
  path: string;
  method: string;
  body: Record<string, unknown> | null;
  accessReading?: AccessReading;
  response?: Response;
};

export type HookResult = {
  response?: Response;
  context?: {
    accessReading?: AccessReading;
  };
};

export type RainmanHook = {
  matcher: (context: RainmanContext) => boolean;
  handler: (context: RainmanContext) => Promise<HookResult | void> | HookResult | void;
};

export type RainmanEndpoint = {
  method: "GET" | "POST";
  path: string;
  handler: (context: RainmanContext) => Promise<Response>;
};

export type AccessChangeNotice = {
  projectId: string;
  id: string;
  customerId: string;
  createdAt: string;
  previous: Array<{ id: string; type: string; value: number | string | null; expiresAt: string | null }>;
  next: Array<{ id: string; type: string; value: number | string | null; expiresAt: string | null }>;
};

export const deviceStoreIds = ["stripe", "app_store", "play"] as const;
export type DeviceStoreId = (typeof deviceStoreIds)[number];

export type AccessChanged = (event: AccessChangeNotice) => Promise<void> | void;
export type SubscriptionChanged = (event: SubscriptionChangeNotice) => Promise<void> | void;

export type RainmanPlugin = {
  id: string;
  endpoints?: Record<string, RainmanEndpoint>;
  hooks?: {
    before?: RainmanHook[];
    after?: RainmanHook[];
  };
  /** Runs when the server delivers a stored access notice. The database records the notice and does not call this. */
  accessChanged?: AccessChanged;
  /** Runs when a subscription changes, including when resolved access stays the same. */
  subscriptionChanged?: SubscriptionChanged;
  /** Credentials this plugin reads while handling a request. The handler instance exposes the merged set. */
  stores?: RainmanStores;
  /** Store whose product ids `register` returns. One plugin provides each store. */
  deviceStore?: DeviceStoreId;
};

export function createEndpoint(
  path: string,
  init: { method: "GET" | "POST" },
  handler: (context: RainmanContext) => Promise<Response>,
): RainmanEndpoint {
  return { method: init.method, path, handler };
}

export type CompiledPlugins = {
  endpoints: Map<string, RainmanEndpoint>;
  before: RainmanHook[];
  after: RainmanHook[];
  deviceStores: DeviceStoreId[];
};

const corePaths = new Set([
  "/register",
  "/access",
  "/events",
  "/purchases",
  "/grants",
  "/grants/revoke",
  "/prices/end",
  "/subscriptions",
  "/customers/identify",
  "/customers/hold",
  "/customers/release",
  "/webhooks",
  "/access/changes",
  "/manage",
]);

export function compilePlugins(plugins: readonly RainmanPlugin[]): CompiledPlugins {
  const endpoints = new Map<string, RainmanEndpoint>();
  const owners = new Map<string, string>();
  const before: RainmanHook[] = [];
  const after: RainmanHook[] = [];
  const seen = new Set<string>();
  const deviceOwners = new Map<DeviceStoreId, string>();

  for (const plugin of plugins) {
    const id = plugin.id.trim();
    if (!id) throw new Error("A plugin needs an id.");
    refuseStub(id);
    if (seen.has(id)) throw new Error(`Plugin "${id}" is registered twice.`);
    seen.add(id);
    if (plugin.deviceStore) {
      const owner = deviceOwners.get(plugin.deviceStore);
      if (owner) throw new Error(`Plugin "${owner}" and plugin "${id}" both provide ${plugin.deviceStore}.`);
      deviceOwners.set(plugin.deviceStore, id);
    }
    for (const endpoint of Object.values(plugin.endpoints ?? {})) {
      const path = endpointPath(endpoint.path);
      if (corePaths.has(path)) {
        throw new Error(`Plugin "${id}" cannot replace ${endpoint.method} ${path}.`);
      }
      const key = `${endpoint.method} ${path}`;
      const owner = owners.get(key);
      if (owner) throw new Error(`Plugin "${owner}" and plugin "${id}" both handle ${key}.`);
      owners.set(key, id);
      endpoints.set(key, endpoint);
    }
    before.push(...(plugin.hooks?.before ?? []));
    after.push(...(plugin.hooks?.after ?? []));
  }

  return { endpoints, before, after, deviceStores: [...deviceOwners.keys()] };
}

function endpointPath(path: string) {
  const normalized = path.startsWith("/") ? path.replace(/\/$/, "") : `/${path.replace(/\/$/, "")}`;
  if (normalized === "/" || normalized === "/api" || normalized.startsWith("/api/")) {
    throw new Error(`Plugin routes are relative to the mount. Received "${normalized}".`);
  }
  return normalized;
}
