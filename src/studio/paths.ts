export const projectHeader = "x-rainman-project";

/** First segments that are not a project id. */
export const reservedRoots = new Set(["login", "account", "api", "projects"]);

/** Routes that belong to one project. */
export const studioRoots = new Set([
  "applications",
  "stores",
  "paywalls",
  "campaigns",
  "entitlements",
  "products",
  "customers",
  "events",
  "placement",
  "placements",
]);

function pathnameOf(path: string) {
  return path.split(/[?#]/)[0] ?? "";
}

function segments(path: string) {
  return pathnameOf(path).split("/").filter(Boolean);
}

/** The project id in `/acme/products`. The first segment is that id. */
export function projectIdFromPath(path: string): string | null {
  const projectId = segments(path)[0];
  if (!projectId || reservedRoots.has(projectId) || studioRoots.has(projectId)) return null;
  return projectId;
}

function withTail(base: string, path: string) {
  const hashAt = path.indexOf("#");
  const hash = hashAt >= 0 ? path.slice(hashAt) : "";
  const withoutHash = hashAt >= 0 ? path.slice(0, hashAt) : path;
  const queryAt = withoutHash.indexOf("?");
  const pathname = queryAt >= 0 ? withoutHash.slice(0, queryAt) : withoutHash;
  const query = queryAt >= 0 ? withoutHash.slice(queryAt) : "";
  const tail = pathname === "" || pathname === "/" ? "" : pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${base}${tail}${query}${hash}`;
}

/** `/products` inside a project becomes `/acme/products`. */
export function projectPath(projectId: string, path = "/") {
  return withTail(`/${projectId}`, path);
}

/**
 * Prefix a studio path with the open project.
 * `/paywalls` becomes `/acme/paywalls`. `/` with no project is the project list.
 */
export function sessionPath(path: string, projectId?: string | null) {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) return path;
  if (projectIdFromPath(path)) return path;
  const root = path === "/" || path.startsWith("/?") ? "" : (path.slice(1).split(/[/?#]/)[0] ?? "");
  const inStudio = root === "" || studioRoots.has(root);
  if (!inStudio) return path;
  if (!projectId) return "/projects";
  const tail = path === "/" ? "/" : path;
  return projectPath(projectId, tail);
}

/** Drop the project id when the path is inside a project. */
export function bareSessionPath(path: string) {
  const projectId = projectIdFromPath(path);
  if (!projectId) return path;
  const prefix = `/${projectId}`;
  if (!path.startsWith(prefix)) return path;
  const rest = path.slice(prefix.length);
  if (rest === "" || rest.startsWith("?") || rest.startsWith("#")) return `/${rest}`;
  return rest;
}
