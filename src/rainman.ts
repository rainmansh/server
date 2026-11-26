import type { Project } from "@rain-man/schema";
import type { RainmanDatabaseConfig } from "@rain-man/db/adapter";
import { runWithAdapter, runWithCatalog } from "@rain-man/db/internal/context";
import type { AccessChangeListener, SubscriptionChangeListener } from "@rain-man/db/internal/listeners";
import { deliverPendingNotices, deliverPendingWork } from "@rain-man/db/internal/data";
import { resolveAdapter } from "@rain-man/db/internal/resolve";
import { dispatch } from "./app.ts";
import { mountedRequest } from "./mount.ts";
import {
  compilePlugins,
  type AccessChangeNotice,
  type AccessChanged,
  type RainmanPlugin,
  type SubscriptionChanged,
} from "./plugin.ts";
import { runWithStores, type RainmanStores } from "./stores.ts";

export type Rainman = {
  handler: (request: Request) => Promise<Response>;
  deliver: () => Promise<number>;
  stores: RainmanStores;
};

export function rainman(options?: {
  basePath?: string;
  database?: RainmanDatabaseConfig;
  plugins?: RainmanPlugin[];
  accessChanged?: AccessChanged;
  subscriptionChanged?: SubscriptionChanged;
  /** Catalog the process serves. The database row is the published snapshot. */
  catalog?: Project;
  publishableKey?: string;
}): Rainman {
  const basePath = options?.basePath;
  const plugins = options?.plugins ?? [];
  const stores = mergedStores(plugins);
  const compiled = compilePlugins(plugins);
  const listeners = accessListeners(plugins, options?.accessChanged);
  const subscriptionListeners = subscriptionChangeListeners(plugins, options?.subscriptionChanged);
  const adapter = options?.database ? resolveAdapter(options.database) : undefined;
  const catalog = options?.catalog;
  const publishableKey = options?.publishableKey?.trim();
  const noticeListeners = { access: listeners, subscription: subscriptionListeners };
  const deliver = () => {
    const run = () => deliverPendingWork(noticeListeners);
    return adapter ? runWithAdapter(adapter, run) : run();
  };
  return {
    stores,
    deliver,
    handler(request: Request) {
      const run = async () => {
        const mounted = await mountedRequest(request, basePath);
        const response = mounted ? await dispatch(mounted, compiled) : Response.json({ error: "Not found." }, { status: 404 });
        if (listeners.length > 0 || subscriptionListeners.length > 0) {
          try {
            await deliverPendingNotices(noticeListeners);
          } catch {
            // The notice stays pending. `rainman deliver` retries it.
          }
        }
        return response;
      };
      const withStores = () => (hasStores(stores) ? runWithStores(stores, run) : run());
      const withCatalog = () =>
        catalog && publishableKey
          ? runWithCatalog({ publicKey: publishableKey, project: catalog, projectIds: new Set() }, withStores)
          : withStores();
      return adapter ? runWithAdapter(adapter, withCatalog) : withCatalog();
    },
  };
}

function mergedStores(plugins: readonly RainmanPlugin[]): RainmanStores {
  return plugins.reduce<RainmanStores>((current, plugin) => ({ ...current, ...plugin.stores }), {});
}

function hasStores(stores: RainmanStores) {
  return Boolean(stores.stripe || stores.appStore || stores.play || stores.shopify || stores.gumroad);
}

function subscriptionChangeListeners(
  plugins: readonly RainmanPlugin[],
  extra: SubscriptionChanged | undefined,
): SubscriptionChangeListener[] {
  const listeners = plugins.flatMap((plugin) => (plugin.subscriptionChanged ? [plugin.subscriptionChanged] : []));
  return extra ? [extra, ...listeners] : listeners;
}

function accessListeners(plugins: readonly RainmanPlugin[], extra: AccessChanged | undefined): AccessChangeListener[] {
  const listeners = plugins.flatMap((plugin) => (plugin.accessChanged ? [asAccessListener(plugin.accessChanged)] : []));
  return extra ? [asAccessListener(extra), ...listeners] : listeners;
}

function asAccessListener(notify: AccessChanged): AccessChangeListener {
  return (event) =>
    notify({
      projectId: event.projectId,
      id: event.id,
      customerId: event.customerId,
      createdAt: event.createdAt,
      previous: event.previous as AccessChangeNotice["previous"],
      next: event.next as AccessChangeNotice["next"],
    });
}

export function toNextJsHandler(instance: Rainman) {
  const endpoint = (request: Request) => instance.handler(request);
  return { GET: endpoint, POST: endpoint };
}
