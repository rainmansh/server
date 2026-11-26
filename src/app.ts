import { type CompiledPlugins, type RainmanContext } from "./plugin.ts";
import {
  accessChanges,
  endPrice,
  grant,
  hold,
  identify,
  purchase,
  readAccess,
  register,
  release,
  revoke,
  saveWebhook,
  track,
  updateSubscription,
} from "./routes.ts";
import { manage } from "./manage.ts";
import { readJson } from "./request.ts";

export async function dispatch(request: Request, compiled: CompiledPlugins): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";
  const method = request.method;
  const bytes = method === "GET" || method === "HEAD" ? null : await request.arrayBuffer();
  const replay = () =>
    new Request(request.url, {
      method,
      headers: new Headers(request.headers),
      body: bytes && bytes.byteLength > 0 ? bytes : undefined,
    });
  const body = method === "POST" ? await readJson(replay()) : null;
  const context: RainmanContext = { request: replay(), path, method, body };

  let response: Response | undefined;
  for (const hook of compiled.before) {
    if (!hook.matcher(context)) continue;
    const result = await hook.handler({ ...context, request: replay() });
    if (result?.context?.accessReading) context.accessReading = result.context.accessReading;
    if (result?.response) {
      response = result.response;
      break;
    }
  }

  if (!response) {
    const endpoint = compiled.endpoints.get(`${method} ${path}`);
    if (method === "POST" && path === "/register") {
      response = await register(
        replay(),
        compiled.deviceStores.length > 0 ? compiled.deviceStores : undefined,
        context.accessReading,
      );
    }
    else if (method === "POST" && path === "/access") {
      response = await readAccess(replay(), context.accessReading);
    } else if (method === "POST" && path === "/events") response = await track(replay());
    else if (method === "POST" && path === "/purchases") response = await purchase(replay());
    else if (method === "POST" && path === "/grants") response = await grant(replay());
    else if (method === "POST" && path === "/grants/revoke") response = await revoke(replay());
    else if (method === "POST" && path === "/prices/end") response = await endPrice(replay());
    else if (method === "POST" && path === "/subscriptions") response = await updateSubscription(replay());
    else if (method === "POST" && path === "/customers/hold") response = await hold(replay());
    else if (method === "POST" && path === "/customers/release") response = await release(replay());
    else if (method === "POST" && path === "/webhooks") response = await saveWebhook(replay());
    else if (method === "POST" && path === "/access/changes") response = await accessChanges(replay());
    else if (method === "POST" && path === "/customers/identify") response = await identify(replay());
    else if (method === "POST" && path === "/manage") response = await manage(replay());
    else if (endpoint) response = await endpoint.handler({ ...context, request: replay() });
    else response = Response.json({ error: "Not found." }, { status: 404 });
  }

  context.response = response;
  for (const hook of compiled.after) {
    if (!hook.matcher(context)) continue;
    const result = await hook.handler({ ...context, request: replay(), response });
    if (result?.response) {
      response = result.response;
      context.response = response;
    }
  }
  return response;
}
