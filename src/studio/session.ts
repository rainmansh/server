import { listAllProjects } from "@rain-man/db/internal/all-projects";
import { studioAuth } from "./auth.ts";
import { requestHeaders } from "./context.ts";
import { projectHeader } from "./paths.ts";
import { StudioNotFound, StudioRedirect } from "./redirect.ts";
import { ensureWorkspace } from "./workspace.ts";

export function startedEnvironment() {
  const value = process.env.RAINMAN_STUDIO_ENVIRONMENT?.trim().toLowerCase() ?? "";
  return value || null;
}

export async function requireStudio(projectId?: string | null) {
  await ensureWorkspace();
  const headers = requestHeaders();
  const session = await studioAuth().api.getSession({ headers });
  if (!session) throw new StudioRedirect("/login");
  const projects = await listAllProjects();
  const selected = projectId ?? headers.get(projectHeader);
  const project = selected ? (projects.find((item) => item.id === selected) ?? null) : null;
  if (selected && !project) throw new StudioNotFound();
  return { session, projects, project };
}

export async function requireAccount() {
  await ensureWorkspace();
  const session = await studioAuth().api.getSession({ headers: requestHeaders() });
  if (!session) throw new StudioRedirect("/login");
  return session;
}
