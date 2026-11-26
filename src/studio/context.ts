import { AsyncLocalStorage } from "node:async_hooks";

const studioContext = new AsyncLocalStorage<{ headers: Headers }>();

export function requestHeaders() {
  const store = studioContext.getStore();
  if (!store) throw new Error("Studio request is missing.");
  return store.headers;
}

export function runStudio<T>(headers: Headers, fn: () => Promise<T>) {
  return studioContext.run({ headers }, fn);
}
