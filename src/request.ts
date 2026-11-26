import { resolveServerProject } from "@rain-man/db/internal/data";

export async function readJson(request: Request) {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function bearer(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() ?? "";
}

export async function serverProject(request: Request) {
  const project = await resolveServerProject(bearer(request));
  if (!project) return null;
  return project;
}

export function optionalId(value: unknown) {
  if (value == null) return null;
  if (typeof value !== "string") return "invalid" as const;
  const id = value.trim();
  if (!id) return "invalid" as const;
  return id;
}
