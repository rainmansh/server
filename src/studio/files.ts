import { statSync } from "node:fs";
import { extname, relative, resolve, sep } from "node:path";

const types: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

/** A file inside the built studio, or the index document for a client route. */
export function studioAsset(root: string, pathname: string): { file: string; type: string } | null {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const rootPath = resolve(root);
  const target = inside(rootPath, decoded);
  if (!target) return null;
  const file = readableFile(target);
  if (file) return { file, type: contentType(file) };
  const name = decoded.split("/").at(-1) ?? "";
  if (name.includes(".")) return null;
  const index = inside(rootPath, "/index.html");
  if (!index || !readableFile(index)) return null;
  return { file: index, type: types[".html"] ?? "text/html; charset=utf-8" };
}

function inside(root: string, pathname: string) {
  const target = resolve(root, `.${pathname.startsWith("/") ? pathname : `/${pathname}`}`);
  const rel = relative(root, target);
  if (rel.startsWith("..") || rel.split(sep).includes("..")) return null;
  return target;
}

function readableFile(file: string) {
  try {
    return statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function contentType(file: string) {
  return types[extname(file)] ?? "application/octet-stream";
}
