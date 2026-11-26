function mountedPath(pathname: string, basePath?: string) {
  const base = basePath?.replace(/\/$/, "") ?? "";
  let path = pathname.replace(/\/$/, "") || "/";
  if (base && path !== base && !path.startsWith(`${base}/`)) return null;
  if (base) path = path.slice(base.length) || "/";
  if (!path.startsWith("/")) path = `/${path}`;
  return path;
}

export async function mountedRequest(request: Request, basePath?: string) {
  const url = new URL(request.url);
  const path = mountedPath(url.pathname, basePath);
  if (path == null) return null;
  url.pathname = path;
  const body =
    request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  return new Request(url, { method: request.method, headers: new Headers(request.headers), body });
}
