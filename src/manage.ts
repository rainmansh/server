import {
  addProductPrice,
  addProjectEntitlement,
  addProjectProduct,
  applyStripeImport,
  attributionStats,
  campaignStats,
  addCustomerMember,
  createApplication,
  createCustomerOrganization,
  createPaywall,
  deleteStoreConnection,
  endCustomerPrice,
  getApplication,
  getCustomer,
  getEntitlementGrants,
  getLatestPaywallVersion,
  getProject,
  getStoreConnection,
  grantManualEntitlement,
  listApplications,
  listCustomerEvents,
  listCustomerMembers,
  listCustomerOrganizations,
  listCustomers,
  listEntitlementHolders,
  listEvents,
  listStoreConnections,
  removeApplication,
  removeCustomerMember,
  removePlacement,
  removeStoreMapping,
  resetCustomer,
  revokeEntitlement,
  saveCampaign,
  savePlacement,
  saveStoreConnection,
  setStoreMapping,
  storeSecret,
  syncStripePrices,
  updateApplication,
  updatePaywallHtml,
  updateProductPrice,
  updateProjectEntitlement,
  updateProjectProduct,
} from "@rain-man/db/internal/data";
import { catalogEditMessage } from "./studio/catalog-lock.ts";
import { serverProject } from "./request.ts";

type Runner = (projectId: string, args: unknown[]) => Promise<unknown>;

function forward(fn: (projectId: string, ...args: never[]) => Promise<unknown>): Runner {
  return (projectId, args) => fn(projectId, ...(args as never[]));
}

function application<T extends { projectId: string }>(fn: (input: T) => Promise<unknown>): Runner {
  return (projectId, args) => {
    const input = args[0];
    if (!input || typeof input !== "object") throw new Error("Expected an application.");
    return fn({ ...(input as T), projectId });
  };
}

const operations: Record<string, Runner> = {
  addCustomerMember: forward(addCustomerMember),
  addProductPrice: forward(addProductPrice),
  addProjectEntitlement: forward(addProjectEntitlement),
  addProjectProduct: forward(addProjectProduct),
  applyStripeImport: forward(applyStripeImport),
  attributionStats: forward(attributionStats),
  campaignStats: forward(campaignStats),
  createApplication: application(createApplication),
  createCustomerOrganization: forward(createCustomerOrganization),
  createPaywall: forward(createPaywall),
  deleteStoreConnection: forward(deleteStoreConnection),
  endCustomerPrice: forward(endCustomerPrice),
  getApplication: forward(getApplication),
  getCustomer: forward(getCustomer),
  getEntitlementGrants: forward(getEntitlementGrants),
  getLatestPaywallVersion: forward(getLatestPaywallVersion),
  getProject: forward(getProject),
  getStoreConnection: forward(getStoreConnection),
  grantManualEntitlement: forward(grantManualEntitlement),
  listApplications: forward(listApplications),
  listCustomerEvents: forward(listCustomerEvents),
  listCustomerMembers: forward(listCustomerMembers),
  listCustomerOrganizations: forward(listCustomerOrganizations),
  listCustomers: forward(listCustomers),
  listEntitlementHolders: forward(listEntitlementHolders),
  listEvents: forward(listEvents),
  listStoreConnections: forward(listStoreConnections),
  removeApplication: forward(removeApplication),
  removeCustomerMember: forward(removeCustomerMember),
  removePlacement: forward(removePlacement),
  removeStoreMapping: forward(removeStoreMapping),
  resetCustomer: forward(resetCustomer),
  revokeEntitlement: forward(revokeEntitlement),
  saveCampaign: forward(saveCampaign),
  savePlacement: forward(savePlacement),
  saveStoreConnection: forward(saveStoreConnection),
  setStoreMapping: forward(setStoreMapping),
  storeSecret: forward(storeSecret),
  syncStripePrices: forward(syncStripePrices),
  updateApplication: application(updateApplication),
  updatePaywallHtml: forward(updatePaywallHtml),
  updateProductPrice: forward(updateProductPrice),
  updateProjectEntitlement: forward(updateProjectEntitlement),
  updateProjectProduct: forward(updateProjectProduct),
};

const catalogOperations = new Set([
  "addProductPrice",
  "addProjectEntitlement",
  "addProjectProduct",
  "applyStripeImport",
  "createPaywall",
  "removePlacement",
  "removeStoreMapping",
  "saveCampaign",
  "savePlacement",
  "setStoreMapping",
  "syncStripePrices",
  "updatePaywallHtml",
  "updateProductPrice",
  "updateProjectEntitlement",
  "updateProjectProduct",
]);

export async function manage(request: Request) {
  const project = await serverProject(request);
  if (!project) return Response.json({ error: "Unknown secret key." }, { status: 401 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Expected a JSON body." }, { status: 400 });
  }
  const op = body && typeof body === "object" && "op" in body ? String(body.op) : "";
  if (catalogOperations.has(op)) return Response.json({ error: catalogEditMessage }, { status: 409 });
  const run = operations[op];
  if (!run) return Response.json({ error: "Unknown studio operation." }, { status: 404 });
  const args = body && typeof body === "object" && "args" in body && Array.isArray(body.args) ? body.args : [];
  try {
    const result = await run(project.id, args);
    return Response.json({ result: result ?? null });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Studio request failed.";
    return Response.json({ error: message }, { status: 400 });
  }
}
