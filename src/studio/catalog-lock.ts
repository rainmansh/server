export const catalogEditMessage =
  "The catalog lives in rainman/catalog.ts. Edit that file and run rainman push. The studio changes customers, grants, subscriptions, and events.";

export function refuseCatalogEdit(): never {
  throw new Error(catalogEditMessage);
}
