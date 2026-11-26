import {
  oneTimeBillingMessage,
  resolveSdkProject,
  rememberStoreEvent,
  storeCustomerTakenMessage,
  storeEventSeen,
  storeEventStaleMessage,
} from "@rain-man/db/internal/data";

const quietMessages = new Set([
  "A customer is required.",
  oneTimeBillingMessage,
  storeCustomerTakenMessage,
  storeEventStaleMessage,
]);

export async function acceptStoreReport(
  request: Request,
  store: string,
  eventId: string,
  apply: (projectId: string) => Promise<boolean>,
) {
  const key = new URL(request.url).searchParams.get("key")?.trim() || request.headers.get("x-rainman-key")?.trim() || "";
  const resolved = key ? await resolveSdkProject(key) : null;
  if (!resolved) return Response.json({ error: "Unknown project key." }, { status: 401 });
  const id = eventId.trim();
  if (id && (await storeEventSeen(resolved.project.id, store, id))) {
    return Response.json({ received: true, applied: false });
  }
  try {
    const applied = await apply(resolved.project.id);
    if (applied && id) await rememberStoreEvent(resolved.project.id, store, id);
    return Response.json({ received: true, applied });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not apply that subscription.";
    if (message === storeEventStaleMessage && id) await rememberStoreEvent(resolved.project.id, store, id);
    if (quietMessages.has(message)) return Response.json({ received: true, applied: false });
    return Response.json({ error: message }, { status: 500 });
  }
}

export function storeTime(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  const millis = Number(value);
  if (Number.isFinite(millis)) return new Date(millis).toISOString();
  return undefined;
}
