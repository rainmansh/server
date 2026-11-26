import { quoteStubSummary } from "@rain-man/schema";

/**
 * Stubs are named gaps in this release.
 *
 * Each record is the public contract: what this release does, and what it does not do.
 * A stub is not a plugin, a route, or a handler. `compilePlugins` refuses the id.
 * Add a row when the docs name work this release does not do. Remove the row when that work ships.
 */
export type Stub = {
  readonly id: string;
  readonly status: "stub";
  readonly name: string;
  readonly summary: string;
};

export const stubs = {
  directory: {
    id: "directory",
    status: "stub",
    name: "Directory",
    summary:
      "This release writes an organization member list with reconcileMembers. It does not receive an identity-provider webhook.",
  },
  unify: {
    id: "unify",
    status: "stub",
    name: "Unify",
    summary: "This release moves one customer id onto another with identify. It does not merge two paid plans.",
  },
  catalogAudit: {
    id: "catalog-audit",
    status: "stub",
    name: "Catalog audit",
    summary:
      "This release stores access changes. It does not record who changed a price, an entitlement, or the billing grace period.",
  },
  fanout: {
    id: "fanout",
    status: "stub",
    name: "Fan-out",
    summary:
      "This release stores one access webhook URL and runs accessChanged and subscriptionChanged in this process. It does not deliver one change to many consumers.",
  },
  quote: {
    id: "quote",
    status: "stub",
    name: "Quote",
    summary: quoteStubSummary,
  },
} as const satisfies Record<string, Stub>;

export type StubId = (typeof stubs)[keyof typeof stubs]["id"];

const byId = new Map<string, Stub>(Object.values(stubs).map((stub) => [stub.id, stub]));

export class StubError extends Error {
  readonly stub: StubId;

  constructor(stub: Stub) {
    super(`${stub.name} is a stub. ${stub.summary}`);
    this.name = "StubError";
    this.stub = stub.id as StubId;
  }
}

/** Refuse a plugin id that names a stub. The stub is not a plugin. */
export function refuseStub(id: string): void {
  const stub = byId.get(id);
  if (stub) throw new StubError(stub);
}
