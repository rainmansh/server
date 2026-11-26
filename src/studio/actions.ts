import { projectEnvironment } from "@rain-man/db/internal/environment";
import type { Audience, BillingInterval, Campaign, Filter, Project } from "@rain-man/schema";
import {
  addCustomerMember,
  addProductPrice,
  addProjectEntitlement,
  addProjectProduct,
  createCustomerOrganization,
  removeStoreMapping,
  setStoreMapping,
  updateProductPrice,
  updateProjectEntitlement,
  updateProjectProduct,
  createApplication,
  createProjectRecord,
  getApplication,
  getProject,
  grantAttachments,
  endCustomerPrice,
  grantManualEntitlement,
  holdCustomer,
  removeApplication,
  removeCustomerMember,
  removePlacement,
  releaseCustomer,
  revokeEntitlement,
  revokeGrant,
  saveCampaign,
  setAccessWebhook,
  setBillingGrace,
  savePlacement,
  updateApplication,
  applyStripeImport,
  deleteStoreConnection,
  saveStoreConnection,
  storeSecret,
  syncStripePrices,
  type AppConfigInput,
  type ApplicationRecord,
} from "@rain-man/db/internal/data";
import { refuseCatalogEdit } from "./catalog-lock.ts";
import { sessionPath, bareSessionPath, projectPath } from "./paths.ts";
import { StudioRedirect } from "./redirect.ts";
import { requireStudio } from "./session.ts";
import { createStripePrice, createStripeProduct, stripeAccount, stripeCatalog } from "./stripe.ts";

function redirect(scope: { project: { id: string } | null }, path: string, projectId?: string | null): never {
  throw new StudioRedirect(sessionPath(path, projectId ?? scope.project?.id));
}

export async function createProject(formData: FormData) {
  await requireStudio();
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return;
  let environment = "";
  try {
    environment = projectEnvironment(String(formData.get("environment") ?? ""));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Set an environment name.";
    throw new StudioRedirect(`/projects?notice=${encodeURIComponent(message)}`);
  }
  const project = await createProjectRecord("self", name, environment);
  throw new StudioRedirect(projectPath(project.id));
}

export async function addEntitlement(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/entitlements?notice=Open a project first.");
  let id = "";
  try {
    id = await addProjectEntitlement(scope.project.id, {
      id: String(formData.get("id") ?? ""),
      name: String(formData.get("name") ?? ""),
      description: String(formData.get("description") ?? ""),
      type: entitlementType(formData.get("type")),
      unit: String(formData.get("unit") ?? ""),
      options: String(formData.get("options") ?? ""),
      aggregation: formData.get("aggregation") === "sum" ? "sum" : "max",
      includes: includedIds(formData.get("includes")),
      scales: entitlementType(formData.get("type")) === "number" && formData.get("scales") === "on",
      seatAllowance: formData.get("seatAllowance") === "on",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not add that entitlement.";
    redirect(scope, `/entitlements?notice=${encodeURIComponent(message)}`, scope.project.id);
  }
  redirect(scope, `/entitlements/${id}?notice=Entitlement added.`, scope.project.id);
}

export async function saveEntitlement(formData: FormData) {
  const scope = await requireStudio();
  const entitlementId = String(formData.get("entitlementId") ?? "").trim();
  const back = `/entitlements/${encodeURIComponent(entitlementId)}`;
  if (!scope.project || !entitlementId) redirect(scope, "/entitlements");
  try {
    await updateProjectEntitlement(scope.project.id, entitlementId, {
      name: String(formData.get("name") ?? ""),
      description: String(formData.get("description") ?? ""),
      type: entitlementType(formData.get("type")),
      unit: String(formData.get("unit") ?? ""),
      options: String(formData.get("options") ?? ""),
      aggregation: formData.get("aggregation") === "sum" ? "sum" : "max",
      includes: includedIds(formData.get("includes")),
      scales: entitlementType(formData.get("type")) === "number" && formData.get("scales") === "on",
      seatAllowance: formData.get("seatAllowance") === "on",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that entitlement.";
    redirect(scope, `${back}?notice=${encodeURIComponent(message)}`, scope.project.id);
  }
  redirect(scope, `${back}?notice=Entitlement saved.`, scope.project.id);
}

export async function addProduct(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/products?notice=Open a project first.");
  const name = String(formData.get("name") ?? "").trim();
  if (!name) redirect(scope, "/products?notice=Name and entitlement are required.");
  let id = "";
  try {
    const project = await getProject(scope.project.id);
    id = await addProjectProduct(scope.project.id, {
      name,
      description: String(formData.get("description") ?? ""),
      entitlements: grantAttachments(
        project,
        formData.getAll("grantEntitlementId").map(String),
        formData.getAll("grantValue").map(String),
      ),
      plan: formData.get("plan") === "on",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not add that product.";
    redirect(scope, `/products?notice=${encodeURIComponent(message)}`, scope.project.id);
  }
  redirect(scope, productPath(id, "Product added."), scope.project.id);
}

function productPath(productId: string, notice?: string) {
  const query = new URLSearchParams({ product: productId });
  if (notice) query.set("notice", notice);
  return `/products?${query}`;
}

export async function saveProduct(formData: FormData) {
  const scope = await requireStudio();
  const productId = String(formData.get("productId") ?? "").trim();
  if (!scope.project || !productId) redirect(scope, "/products");
  const name = String(formData.get("name") ?? "").trim();
  if (!name) redirect(scope, productPath(productId, "Name and entitlement are required."));
  try {
    const project = await getProject(scope.project.id);
    await updateProjectProduct(scope.project.id, productId, {
      name,
      description: String(formData.get("description") ?? ""),
      entitlements: grantAttachments(
        project,
        formData.getAll("grantEntitlementId").map(String),
        formData.getAll("grantValue").map(String),
      ),
      active: formData.get("active") !== "false",
      plan: formData.get("plan") === "on",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that product.";
    redirect(scope, productPath(productId, message), scope.project.id);
  }
  redirect(scope, productPath(productId, "Product saved."), scope.project.id);
}

export async function addPrice(formData: FormData) {
  const scope = await requireStudio();
  const productId = String(formData.get("productId") ?? "").trim();
  if (!scope.project || !productId) redirect(scope, "/products");
  let draft: ReturnType<typeof priceDraft> = null;
  let failure = "";
  try {
    draft = priceDraft(await getProject(scope.project.id), formData);
  } catch (error) {
    failure = error instanceof Error ? error.message : "Could not read those entitlements.";
  }
  if (failure) redirect(scope, productPath(productId, failure));
  if (!draft) redirect(scope, productPath(productId, "Price, currency, and interval are required."));
  try {
    await addProductPrice(scope.project.id, productId, draft);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not add that price.";
    redirect(scope, productPath(productId, message), scope.project.id);
  }
  redirect(scope, productPath(productId, "Price added."), scope.project.id);
}

export async function savePrice(formData: FormData) {
  const scope = await requireStudio();
  const productId = String(formData.get("productId") ?? "").trim();
  const priceId = String(formData.get("priceId") ?? "").trim();
  if (!scope.project || !productId || !priceId) redirect(scope, "/products");
  let draft: ReturnType<typeof priceDraft> = null;
  let failure = "";
  try {
    draft = priceDraft(await getProject(scope.project.id), formData);
  } catch (error) {
    failure = error instanceof Error ? error.message : "Could not read those entitlements.";
  }
  if (failure) redirect(scope, productPath(productId, failure));
  if (!draft) redirect(scope, productPath(productId, "Price, currency, and interval are required."));
  try {
    await updateProductPrice(scope.project.id, productId, priceId, draft);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that price.";
    redirect(scope, productPath(productId, message), scope.project.id);
  }
  redirect(scope, productPath(productId, "Price saved."), scope.project.id);
}

function priceDraft(project: Project, formData: FormData): {
  nickname: string;
  active: boolean;
  amountCents: number;
  currency: string;
  type: "one_time" | "recurring";
  interval?: BillingInterval;
  trialDays?: number;
  quantity?: number;
  lookupKey: string;
  entitlements: ReturnType<typeof grantAttachments> | null;
} | null {
  const dollars = Number(formData.get("price") ?? "");
  const currency = String(formData.get("currency") ?? "USD").trim().toUpperCase();
  const billing = String(formData.get("billing") ?? "");
  const trialDays = Number(formData.get("trialDays") ?? "");
  if (!Number.isFinite(dollars) || dollars < 0) return null;
  if (currency.length !== 3) return null;
  if (billing !== "one_time" && billing !== "month" && billing !== "quarter" && billing !== "year") return null;
  return {
    nickname: String(formData.get("nickname") ?? ""),
    active: formData.get("active") !== "false",
    amountCents: Math.round(dollars * 100),
    currency,
    type: billing === "one_time" ? "one_time" : "recurring",
    ...(billing === "month" || billing === "quarter" || billing === "year" ? { interval: billing } : {}),
    trialDays: Number.isInteger(trialDays) && trialDays > 0 ? trialDays : undefined,
    quantity: entitlementQuantity(formData.get("quantity")),
    lookupKey: String(formData.get("lookupKey") ?? ""),
    entitlements:
      formData.get("grantMode") === "custom"
        ? grantAttachments(
            project,
            formData.getAll("grantEntitlementId").map(String),
            formData.getAll("grantValue").map(String),
          )
        : null,
  };
}

export async function addStoreMapping(formData: FormData) {
  const scope = await requireStudio();
  const productId = String(formData.get("productId") ?? "").trim();
  const priceId = String(formData.get("priceId") ?? "").trim();
  if (!scope.project || !productId) redirect(scope, "/products");
  const [provider, kind] = String(formData.get("mapping") ?? "").split(":");
  if (!provider || !kind) redirect(scope, productPath(productId, "Choose a store."));
  try {
    const rawAmount = String(formData.get("amount") ?? "").trim();
    const dollars = Number(rawAmount);
    const currency = String(formData.get("currency") ?? "").trim();
    await setStoreMapping(scope.project.id, {
      productId,
      priceId,
      provider,
      kind,
      externalId: String(formData.get("externalId") ?? ""),
      ...(rawAmount !== "" && Number.isFinite(dollars) && dollars >= 0 && currency.length === 3
        ? { amount: Math.round(dollars * 100), currency }
        : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that mapping.";
    redirect(scope, productPath(productId, message), scope.project.id);
  }
  redirect(scope, productPath(productId, "Mapping saved."), scope.project.id);
}

export async function deleteStoreMapping(formData: FormData) {
  const scope = await requireStudio();
  const productId = String(formData.get("productId") ?? "").trim();
  if (!scope.project || !productId) redirect(scope, "/products");
  await removeStoreMapping(scope.project.id, {
    productId,
    priceId: String(formData.get("priceId") ?? "").trim(),
    provider: String(formData.get("provider") ?? "").trim(),
    kind: String(formData.get("kind") ?? "").trim(),
    externalId: String(formData.get("externalId") ?? "").trim(),
  });
  redirect(scope, productPath(productId, "Mapping removed."), scope.project.id);
}

export async function saveBillingGrace(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/entitlements");
  const raw = String(formData.get("billingGraceDays") ?? "").trim();
  try {
    if (!raw) await setBillingGrace(scope.project.id, null);
    else {
      const days = Number(raw);
      if (!Number.isInteger(days) || days < 0) throw new Error("Grace is a number of days.");
      await setBillingGrace(scope.project.id, days);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save the grace period.";
    redirect(scope, `/entitlements?notice=${encodeURIComponent(message)}`, scope.project.id);
  }
  redirect(scope, "/entitlements?notice=Grace period saved.", scope.project.id);
}

export async function saveAccessWebhook(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/entitlements");
  const url = String(formData.get("url") ?? "").trim();
  let notice = "Webhook removed.";
  try {
    const saved = await setAccessWebhook(scope.project.id, url || null);
    notice = saved.secret
      ? `Webhook saved. Signing secret ${saved.secret}. Store it now; it is not shown again.`
      : "Webhook removed.";
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that webhook.";
    redirect(scope, `/entitlements?notice=${encodeURIComponent(message)}`, scope.project.id);
  }
  redirect(scope, `/entitlements?notice=${encodeURIComponent(notice)}`, scope.project.id);
}

export async function holdCustomerAccess(formData: FormData) {
  const scope = await requireStudio();
  const customerId = String(formData.get("customerId") ?? "").trim();
  const back = customerId ? `/customers/${encodeURIComponent(customerId)}` : "/customers";
  if (!scope.project || !customerId) redirect(scope, "/customers");
  try {
    await holdCustomer(scope.project.id, customerId, String(formData.get("reason") ?? ""));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not hold that customer.";
    redirect(scope, `${back}?notice=${encodeURIComponent(message)}`, scope.project.id);
  }
  redirect(scope, `${back}?notice=${encodeURIComponent("Customer held.")}`, scope.project.id);
}

export async function releaseCustomerAccess(formData: FormData) {
  const scope = await requireStudio();
  const customerId = String(formData.get("customerId") ?? "").trim();
  const back = customerId ? `/customers/${encodeURIComponent(customerId)}` : "/customers";
  if (!scope.project || !customerId) redirect(scope, "/customers");
  try {
    await releaseCustomer(scope.project.id, customerId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not release that customer.";
    redirect(scope, `${back}?notice=${encodeURIComponent(message)}`, scope.project.id);
  }
  redirect(scope, `${back}?notice=${encodeURIComponent("Customer released.")}`, scope.project.id);
}

export async function grantCustomerEntitlement(formData: FormData) {
  const scope = await requireStudio();
  const customerId = String(formData.get("customerId") ?? "").trim();
  const entitlementId = String(formData.get("entitlementId") ?? "").trim();
  const back = studioReturn(
    formData.get("returnTo"),
    customerId ? `/customers/${encodeURIComponent(customerId)}` : "/customers",
  );
  if (!scope.project || !customerId) redirect(scope, `${back}?notice=Choose a customer.`);
  const amount = entitlementQuantity(formData.get("value"));
  const choice = String(formData.get("choice") ?? "").trim();
  const expiresAt = expiry(formData.get("expiresAt"));
  const startsAt = expiry(formData.get("startsAt"));
  if (expiresAt === "invalid" || startsAt === "invalid") redirect(scope, `${back}?notice=Use a real date.`);
  let failure = "";
  try {
    await grantManualEntitlement(scope.project.id, customerId, {
      entitlementId,
      value: amount ?? (choice || null),
      startsAt,
      expiresAt,
      reason: String(formData.get("reason") ?? "").trim() || null,
      actor: "studio",
    });
  } catch (error) {
    failure = error instanceof Error ? error.message : "Could not grant that entitlement.";
  }
  if (failure) redirect(scope, `${back}?notice=${encodeURIComponent(failure)}`);
  redirect(scope, back, scope.project.id);
}

function includedIds(value: FormDataEntryValue | null) {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function entitlementType(value: FormDataEntryValue | null): "boolean" | "number" | "enum" {
  if (value === "number") return "number";
  if (value === "enum") return "enum";
  return "boolean";
}

function entitlementQuantity(value: FormDataEntryValue | null) {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  const amount = Number(raw);
  if (!Number.isInteger(amount) || amount <= 0) return undefined;
  return amount;
}

function expiry(value: FormDataEntryValue | null) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const time = Date.parse(raw);
  if (!Number.isFinite(time)) return "invalid" as const;
  return new Date(time).toISOString();
}

export async function revokeCustomerEntitlement(formData: FormData) {
  const scope = await requireStudio();
  const customerId = String(formData.get("customerId") ?? "").trim();
  const entitlementId = String(formData.get("entitlementId") ?? "").trim();
  const back = studioReturn(
    formData.get("returnTo"),
    customerId ? `/customers/${encodeURIComponent(customerId)}` : "/customers",
  );
  if (!scope.project || !customerId || !entitlementId) redirect(scope, "/customers");
  const priceId = String(formData.get("priceId") ?? "").trim();
  const grantId = String(formData.get("grantId") ?? "").trim();
  if (priceId) await endCustomerPrice(scope.project.id, customerId, priceId);
  else if (grantId) await revokeGrant(scope.project.id, customerId, grantId, "studio");
  else await revokeEntitlement(scope.project.id, customerId, entitlementId, "studio");
  redirect(scope, back, scope.project.id);
}

export async function endCustomerPriceAccess(formData: FormData) {
  const scope = await requireStudio();
  const customerId = String(formData.get("customerId") ?? "").trim();
  const priceId = String(formData.get("priceId") ?? "").trim();
  const back = studioReturn(formData.get("returnTo"), customerId ? `/customers/${encodeURIComponent(customerId)}` : "/customers");
  if (!scope.project || !customerId || !priceId) redirect(scope, back);
  await endCustomerPrice(scope.project.id, customerId, priceId);
  redirect(scope, back, scope.project.id);
}

function studioReturn(value: FormDataEntryValue | null, fallback: string) {
  const path = bareSessionPath(String(value ?? ""));
  if (!path.startsWith("/customers") && !path.startsWith("/entitlements")) return fallback;
  if (path.startsWith("//") || path.includes("://")) return fallback;
  return path;
}

export async function saveApplication(formData: FormData) {
  const scope = await requireStudio();
  const platform = String(formData.get("platform") ?? "");
  const applicationId = String(formData.get("applicationId") ?? "");
  const fallback = applicationReturn(formData, platform, applicationId);
  if (!scope.project) redirect(scope, "/applications?notice=Open a project first.");
  if (platform !== "web" && platform !== "ios" && platform !== "android") {
    redirect(scope, "/applications/new?notice=Choose a store.", scope.project.id);
  }
  let next = "";
  try {
    const existing = applicationId ? await getApplication(scope.project.id, applicationId) : null;
    if (applicationId && (!existing || existing.platform !== platform)) {
      throw new Error("Unknown application.");
    }
    const config = await applicationConfig(formData, platform, existing);
    if (applicationId && existing) {
      await updateApplication({
        projectId: scope.project.id,
        applicationId,
        name: String(formData.get("name") ?? ""),
        identifier: String(formData.get("identifier") ?? ""),
        config,
      });
      next = `/applications/${applicationId}?notice=Saved.`;
    } else {
      const id = await createApplication({
        projectId: scope.project.id,
        name: String(formData.get("name") ?? ""),
        platform,
        identifier: String(formData.get("identifier") ?? ""),
        config,
      });
      next = `/applications/${id}?notice=App added.`;
    }
  } catch (error) {
    redirect(scope, `${fallback}?notice=${encodeURIComponent(applicationError(error))}`, scope.project.id);
  }
  redirect(scope, next, scope.project.id);
}

async function applicationConfig(
  formData: FormData,
  platform: ApplicationRecord["platform"],
  existing: { iapKeyName: string | null; ascKeyName: string | null } | null,
): Promise<AppConfigInput> {
  if (platform === "ios") {
    assertBundleId(String(formData.get("identifier") ?? ""));
    const urlScheme = assertUrlScheme(String(formData.get("urlScheme") ?? ""));
    const iapKey = await readKeyFile(formData, "iapKey", "Upload the in-app purchase .p8 file from App Store Connect.");
    const ascKey = await readKeyFile(formData, "ascKey", "Upload the App Store Connect API .p8 file.");
    const iap = assertAppleCredential({
      label: "The in-app purchase key",
      file: iapKey,
      hadFile: Boolean(existing?.iapKeyName),
      keyId: String(formData.get("iapKeyId") ?? ""),
      issuerId: String(formData.get("iapIssuerId") ?? ""),
    });
    const asc = assertAppleCredential({
      label: "The App Store Connect API key",
      file: ascKey,
      hadFile: Boolean(existing?.ascKeyName),
      keyId: String(formData.get("ascKeyId") ?? ""),
      issuerId: String(formData.get("ascIssuerId") ?? ""),
    });
    return {
      urlScheme,
      iapKeyId: iap.keyId,
      iapIssuerId: iap.issuerId,
      iapKey: iapKey?.text,
      iapKeyName: iapKey?.name,
      ascKeyId: asc.keyId,
      ascIssuerId: asc.issuerId,
      ascVendorNumber: assertVendorNumber(String(formData.get("ascVendorNumber") ?? "")),
      ascKey: ascKey?.text,
      ascKeyName: ascKey?.name,
    };
  }
  if (platform === "android") {
    const serviceAccount = await readKeyFile(
      formData,
      "serviceAccount",
      "Upload the Google Play service account JSON.",
      "json",
    );
    return {
      serviceAccount: serviceAccount?.text,
      serviceAccountName: serviceAccount?.name,
    };
  }
  return {};
}

async function readKeyFile(formData: FormData, field: string, invalidMessage: string, kind: "p8" | "json" = "p8") {
  const file = formData.get(field);
  if (!(file instanceof File) || file.size === 0) return null;
  if (file.size > 64_000) throw new Error("That file is too large.");
  const text = await file.text();
  if (kind === "p8" && !isPkcs8PrivateKey(text)) throw new Error(invalidMessage);
  if (kind === "json") {
    try {
      JSON.parse(text);
    } catch {
      throw new Error(invalidMessage);
    }
  }
  return { name: file.name, text };
}

const issuerIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertBundleId(value: string) {
  const id = value.trim();
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(
      id,
    )
  ) {
    throw new Error("Bundle ID must match the identifier in Xcode, including capitalization.");
  }
}

function assertUrlScheme(value: string) {
  const scheme = value.trim();
  if (!scheme) return "";
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
    throw new Error("URL scheme is the scheme name only, such as temper, without ://.");
  }
  return scheme;
}

function assertVendorNumber(value: string) {
  const vendor = value.trim();
  if (!vendor) return "";
  if (!/^\d{8}$/.test(vendor)) {
    throw new Error("Vendor number is the 8-digit number in Payments and Financial Reports.");
  }
  return vendor;
}

function assertAppleCredential(input: {
  label: string;
  file: { text: string; name: string } | null;
  hadFile: boolean;
  keyId: string;
  issuerId: string;
}) {
  const keyId = input.keyId.trim();
  const issuerId = input.issuerId.trim();
  if (keyId && !/^[A-Za-z0-9]{10}$/.test(keyId)) {
    throw new Error(`${input.label} Key ID is the 10-character id shown beside the key in App Store Connect.`);
  }
  if (issuerId && !issuerIdPattern.test(issuerId)) {
    throw new Error(`${input.label} Issuer ID is the UUID at the top of the Integrations page in App Store Connect.`);
  }
  const started = Boolean(input.file || keyId || issuerId);
  const complete = Boolean((input.file || input.hadFile) && keyId && issuerId);
  if (started && !complete) {
    throw new Error(`${input.label} needs the .p8 file, Key ID, and Issuer ID together.`);
  }
  return { keyId, issuerId };
}

function isPkcs8PrivateKey(value: string) {
  const text = value.trim();
  return text.startsWith("-----BEGIN PRIVATE KEY-----") && text.endsWith("-----END PRIVATE KEY-----");
}

function applicationReturn(formData: FormData, platform: string, applicationId: string) {
  if (applicationId) return `/applications/${applicationId}`;
  if (platform === "ios") return "/applications/new/app-store";
  if (platform === "android") return "/applications/new/play";
  if (platform === "web") return "/applications/new/web";
  const requested = bareSessionPath(String(formData.get("returnTo") ?? ""));
  return requested.startsWith("/applications") ? requested : "/applications";
}

export async function deleteApplication(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/applications");
  await removeApplication(scope.project.id, String(formData.get("applicationId") ?? ""));
  redirect(scope, "/applications?notice=Application removed.", scope.project.id);
}

function applicationError(error: unknown) {
  if (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    ((error as { errcode: number }).errcode === 19 || (error as { errcode: number }).errcode === 2067)
  ) {
    return "That platform already has an application with this identifier.";
  }
  return error instanceof Error ? error.message : "Could not save that application.";
}

export async function connectStripe(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/stores?notice=Open a project first.");
  const secret = String(formData.get("secret") ?? "").trim();
  let failure = "";
  if (!/^(?:rk|sk)_(?:test|live)_[A-Za-z0-9]+$/.test(secret)) {
    failure = "Paste a restricted key from the Stripe sandbox. It starts with rk_test_.";
  } else {
    try {
      const account = await stripeAccount(secret);
      await saveStoreConnection(scope.project.id, {
        provider: "stripe",
        accountId: account.id,
        accountName: account.name,
        livemode: account.livemode,
        secret,
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : "Could not connect Stripe.";
    }
  }
  if (failure) redirect(scope, `/stores/stripe?notice=${encodeURIComponent(failure)}`);
  redirect(scope, "/stores/stripe?notice=Stripe connected.", scope.project.id);
}

export async function disconnectStripe() {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/stores?notice=Open a project first.");
  await deleteStoreConnection(scope.project.id, "stripe");
  redirect(scope, "/stores/stripe?notice=Stripe disconnected. Mappings stay on the catalog.", scope.project.id);
}

export async function syncStripe() {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/stores?notice=Open a project first.");
  const secret = await storeSecret(scope.project.id, "stripe");
  if (!secret) redirect(scope, "/stores/stripe?notice=Connect Stripe first.");
  let created = 0;
  let updated = 0;
  let failure = "";
  try {
    created = await pushMissingToStripe(scope.project.id, secret);
    const catalog = await stripeCatalog(secret);
    updated = await syncStripePrices(
      scope.project.id,
      catalog.flatMap((product) =>
        product.prices.flatMap((price) =>
          price.importable && price.amount != null && price.type
            ? [
                {
                  stripePriceId: price.id,
                  active: price.active,
                  amount: price.amount,
                  currency: price.currency,
                  type: price.type,
                  interval: price.interval,
                },
              ]
            : [],
        ),
      ),
    );
  } catch (error) {
    failure = error instanceof Error ? error.message : "Could not sync Stripe.";
  }
  if (failure) redirect(scope, `/stores/stripe?notice=${encodeURIComponent(failure)}`);
  const parts = [
    created > 0 ? `Created ${created} in Stripe.` : "",
    updated > 0 ? `Updated ${updated} from Stripe.` : "",
  ].filter(Boolean);
  redirect(scope, `/stores/stripe?notice=${encodeURIComponent(parts.join(" ") || "Catalog already matches Stripe.")}`, scope.project.id);
}

export async function pushStripeProduct(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/stores?notice=Open a project first.");
  const secret = await storeSecret(scope.project.id, "stripe");
  if (!secret) redirect(scope, "/stores/stripe?notice=Connect Stripe first.");
  const productId = String(formData.get("productId") ?? "");
  let failure = "";
  try {
    const created = await pushMissingToStripe(scope.project.id, secret, productId);
    if (created === 0) failure = "That product is already in Stripe.";
  } catch (error) {
    failure = error instanceof Error ? error.message : "Could not create that product in Stripe.";
  }
  if (failure) redirect(scope, `/stores/stripe?notice=${encodeURIComponent(failure)}`);
  redirect(scope, "/stores/stripe?notice=Created in Stripe.", scope.project.id);
}

async function pushMissingToStripe(projectId: string, secret: string, onlyProductId = "") {
  const project = await getProject(projectId);
  let created = 0;
  for (const product of project.products) {
    if (onlyProductId && product.id !== onlyProductId) continue;
    const mappedProductId = product.mappings.find((mapping) => mapping.provider === "stripe" && mapping.kind === "product")?.externalId;
    const missing = product.prices.filter(
      (price) => !price.mappings.some((mapping) => mapping.provider === "stripe" && mapping.kind === "price"),
    );
    if (mappedProductId && missing.length === 0) continue;
    const stripeProductId =
      mappedProductId ??
      (await createStripeProduct(secret, {
        name: product.name,
        description: product.description ?? "",
        active: product.active,
      }));
    if (!mappedProductId) created += 1;
    const prices = [];
    for (const price of missing) {
      const stripePriceId = await createStripePrice(secret, {
        productId: stripeProductId,
        nickname: price.nickname ?? price.id,
        amount: price.amount,
        currency: price.currency,
        type: price.type,
        interval: price.type === "recurring" ? price.interval : null,
        trialDays: price.trial?.days ?? null,
        lookupKey: price.lookupKey ?? price.id,
        active: price.active,
      });
      created += 1;
      prices.push({
        stripePriceId,
        nickname: price.nickname ?? "",
        active: price.active,
        amount: price.amount,
        currency: price.currency.toLowerCase(),
        type: price.type,
        interval: price.type === "recurring" ? price.interval : null,
        lookupKey: price.lookupKey ?? price.id,
        trialDays: price.trial?.days ?? null,
        rainmanPriceId: price.id,
      });
    }
    await applyStripeImport(projectId, {
      stripeProductId,
      name: product.name,
      description: product.description ?? "",
      active: product.active,
      targetProductId: product.id,
      entitlementId: product.entitlements[0]?.entitlementId ?? "",
      prices,
    });
  }
  return created;
}

export async function importStripeProduct(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/stores?notice=Open a project first.");
  const secret = await storeSecret(scope.project.id, "stripe");
  if (!secret) redirect(scope, "/stores/stripe?notice=Connect Stripe first.");
  const stripeProductId = String(formData.get("stripeProductId") ?? "");
  const target = String(formData.get("target") ?? "new");
  let failure = "";
  let notice = "";
  try {
    const catalog = await stripeCatalog(secret);
    const product = catalog.find((item) => item.id === stripeProductId);
    if (!product) throw new Error("That product is not in this Stripe account.");
    const skipped = product.prices.filter((price) => !price.importable).length;
    const productId = await applyStripeImport(scope.project.id, {
      stripeProductId: product.id,
      name: product.name,
      description: product.description,
      active: product.active,
      targetProductId: target === "new" ? "" : target,
      entitlementId: String(formData.get("entitlementId") ?? ""),
      prices: product.prices.flatMap((price) => {
        if (!price.importable || price.amount == null || !price.type) return [];
        const chosen = String(formData.get(`mapping_${price.id}`) ?? "new");
        return [
          {
            stripePriceId: price.id,
            nickname: price.nickname,
            active: price.active,
            amount: price.amount,
            currency: price.currency,
            type: price.type,
            interval: price.interval,
            lookupKey: price.lookupKey,
            trialDays: price.trialDays,
            rainmanPriceId: target === "new" || chosen === "new" ? "" : chosen,
          },
        ];
      }),
    });
    notice = skipped > 0 ? `Imported into ${productId}. ${skipped} Stripe prices are not monthly, quarterly, yearly, or one-time.` : `Imported into ${productId}.`;
  } catch (error) {
    failure = error instanceof Error ? error.message : "Could not import that product.";
  }
  if (failure) redirect(scope, `/stores/stripe?notice=${encodeURIComponent(failure)}`);
  redirect(scope, `/stores/stripe?notice=${encodeURIComponent(notice)}`, scope.project.id);
}

export async function createPlacement(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/placements?notice=Open a project first.");
  const id = String(formData.get("id") ?? "").trim();
  try {
    await savePlacement(scope.project.id, {
      id,
      description: String(formData.get("description") ?? ""),
    });
  } catch (error) {
    redirect(scope, `/placements?notice=${encodeURIComponent(failureMessage(error))}`, scope.project.id);
  }
  redirect(scope, "/placements?notice=Placement saved.", scope.project.id);
}

export async function deletePlacement(formData: FormData) {
  const scope = await requireStudio();
  const id = String(formData.get("id") ?? "").trim();
  if (!scope.project) redirect(scope, "/placements");
  try {
    await removePlacement(scope.project.id, id);
  } catch (error) {
    redirect(scope, `/placements?notice=${encodeURIComponent(failureMessage(error))}`, scope.project.id);
  }
  redirect(scope, "/placements?notice=Placement removed.", scope.project.id);
}

export async function createCampaign(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/campaigns?notice=Open a project first.");
  const id = String(formData.get("id") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();
  try {
    const project = await getProject(scope.project.id);
    if (project.campaigns.some((item) => item.id === id)) throw new Error(`"${id}" already exists.`);
    await saveCampaign(scope.project.id, {
      id,
      name,
      status: "draft",
      priority: 0,
      placementIds: [],
      audiences: [{ id: "everyone", name: "Everyone", filter: { type: "always" }, paywallIds: [] }],
    });
  } catch (error) {
    redirect(scope, `/campaigns?notice=${encodeURIComponent(failureMessage(error))}`, scope.project.id);
  }
  redirect(scope, `/campaigns/${id}?notice=Campaign created. It stays draft until you set it live.`, scope.project.id);
}

export async function saveCampaignForm(formData: FormData) {
  const scope = await requireStudio();
  const id = String(formData.get("campaignId") ?? "").trim();
  const back = `/campaigns/${encodeURIComponent(id)}`;
  if (!scope.project || !id) redirect(scope, "/campaigns");
  try {
    const project = await getProject(scope.project.id);
    const current = project.campaigns.find((item) => item.id === id);
    if (!current) throw new Error(`Unknown campaign "${id}".`);
    const removeId = String(formData.get("removeAudienceId") ?? "").trim();
    let audiences = readAudiences(formData, current);
    if (removeId) audiences = audiences.filter((audience) => audience.id !== removeId);
    if (formData.get("addAudience") === "1") {
      audiences = [
        ...audiences,
        { id: nextAudienceId(audiences), name: "Everyone", filter: { type: "always" }, paywallIds: [] },
      ];
    }
    if (audiences.length === 0) throw new Error("A campaign needs an audience. Leave its paywalls empty for a holdout.");
    await saveCampaign(scope.project.id, {
      id,
      name: String(formData.get("name") ?? "").trim(),
      status: campaignStatus(formData.get("status")),
      priority: current.priority,
      placementIds: formData.getAll("placementId").map((value) => String(value)),
      audiences,
    });
  } catch (error) {
    redirect(scope, `${back}?notice=${encodeURIComponent(failureMessage(error))}`, scope.project.id);
  }
  const added = formData.get("addAudience") === "1";
  const removed = Boolean(String(formData.get("removeAudienceId") ?? "").trim());
  const notice = added ? "Audience added." : removed ? "Audience removed." : "Campaign saved.";
  redirect(scope, `${back}?notice=${encodeURIComponent(notice)}`, scope.project.id);
}

export async function createOrganizationCustomer(formData: FormData) {
  const scope = await requireStudio();
  if (!scope.project) redirect(scope, "/customers?notice=Open a project first.");
  const id = String(formData.get("id") ?? "").trim();
  try {
    await createCustomerOrganization(scope.project.id, {
      id,
      name: String(formData.get("name") ?? ""),
      ownerId: String(formData.get("ownerId") ?? ""),
    });
  } catch (error) {
    redirect(scope, `/customers?notice=${encodeURIComponent(failureMessage(error))}`, scope.project.id);
  }
  redirect(scope, `/customers/${encodeURIComponent(id)}?notice=Organization created.`, scope.project.id);
}

export async function addOrganizationMember(formData: FormData) {
  const scope = await requireStudio();
  const organizationId = String(formData.get("organizationId") ?? "").trim();
  const back = `/customers/${encodeURIComponent(organizationId)}`;
  if (!scope.project || !organizationId) redirect(scope, "/customers");
  try {
    await addCustomerMember(
      scope.project.id,
      organizationId,
      String(formData.get("userId") ?? ""),
      String(formData.get("role") ?? ""),
    );
  } catch (error) {
    redirect(scope, `${back}?notice=${encodeURIComponent(failureMessage(error))}`, scope.project.id);
  }
  redirect(scope, `${back}?notice=Member saved.`, scope.project.id);
}

export async function removeOrganizationMember(formData: FormData) {
  const scope = await requireStudio();
  const organizationId = String(formData.get("organizationId") ?? "").trim();
  const back = `/customers/${encodeURIComponent(organizationId)}`;
  if (!scope.project || !organizationId) redirect(scope, "/customers");
  try {
    await removeCustomerMember(scope.project.id, organizationId, String(formData.get("userId") ?? ""));
  } catch (error) {
    redirect(scope, `${back}?notice=${encodeURIComponent(failureMessage(error))}`, scope.project.id);
  }
  redirect(scope, `${back}?notice=Member removed.`, scope.project.id);
}

function readAudiences(formData: FormData, current: Campaign): Audience[] {
  return formData.getAll("audienceId").map((value) => {
    const id = String(value);
    const existing = current.audiences.find((audience) => audience.id === id);
    const kind = String(formData.get(`${id}:filter`) ?? "always");
    const filter: Filter =
      kind === "custom" && existing
        ? existing.filter
        : readFilter(formData, id);
    return {
      id,
      name: String(formData.get(`${id}:name`) ?? "").trim(),
      filter,
      paywallIds: formData.getAll(`${id}:paywall`).map((paywallId) => String(paywallId)),
    };
  });
}

function readFilter(formData: FormData, id: string): Filter {
  const kind = String(formData.get(`${id}:filter`) ?? "always");
  if (kind === "platform") {
    const platform = String(formData.get(`${id}:platform`) ?? "web");
    if (platform !== "web" && platform !== "ios" && platform !== "android") {
      throw new Error("Choose web, iOS, or Android.");
    }
    return { type: "platform", platform };
  }
  if (kind === "entitlement") {
    const entitlementId = String(formData.get(`${id}:entitlement`) ?? "").trim();
    if (!entitlementId) throw new Error("Choose an entitlement.");
    return {
      type: "entitlement",
      entitlementId,
      state: formData.get(`${id}:state`) === "active" ? "active" : "missing",
    };
  }
  return { type: "always" };
}

function nextAudienceId(audiences: Audience[]) {
  let count = audiences.length + 1;
  let id = `audience_${count}`;
  while (audiences.some((audience) => audience.id === id)) {
    count += 1;
    id = `audience_${count}`;
  }
  return id;
}

function campaignStatus(value: FormDataEntryValue | null): Campaign["status"] {
  if (value === "live" || value === "paused" || value === "draft") return value;
  return "draft";
}

function failureMessage(error: unknown) {
  return error instanceof Error ? error.message : "Could not save that.";
}

function lockCatalog<T extends (formData: FormData) => Promise<void>>(action: T): T {
  return ((formData: FormData) => {
    refuseCatalogEdit();
    return action(formData);
  }) as T;
}

export const studioActions = {
  createProject,
  addEntitlement: lockCatalog(addEntitlement),
  saveEntitlement: lockCatalog(saveEntitlement),
  addProduct: lockCatalog(addProduct),
  saveProduct: lockCatalog(saveProduct),
  addPrice: lockCatalog(addPrice),
  savePrice: lockCatalog(savePrice),
  addStoreMapping: lockCatalog(addStoreMapping),
  deleteStoreMapping: lockCatalog(deleteStoreMapping),
  saveBillingGrace: lockCatalog(saveBillingGrace),
  saveAccessWebhook,
  holdCustomerAccess,
  releaseCustomerAccess,
  grantCustomerEntitlement,
  revokeCustomerEntitlement,
  endCustomerPriceAccess,
  saveApplication,
  deleteApplication,
  connectStripe,
  disconnectStripe,
  syncStripe: lockCatalog(syncStripe),
  pushStripeProduct: lockCatalog(pushStripeProduct),
  importStripeProduct: lockCatalog(importStripeProduct),
  createPlacement: lockCatalog(createPlacement),
  deletePlacement: lockCatalog(deletePlacement),
  createCampaign: lockCatalog(createCampaign),
  saveCampaignForm: lockCatalog(saveCampaignForm),
  createOrganizationCustomer,
  addOrganizationMember,
  removeOrganizationMember,
};
