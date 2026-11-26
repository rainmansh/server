export class StudioRedirect extends Error {
  readonly location: string;

  constructor(location: string) {
    super(location);
    this.location = location;
  }
}

export class StudioNotFound extends Error {
  constructor() {
    super("Not found.");
  }
}

export function studioFailure(error: unknown, method: string) {
  if (error instanceof StudioNotFound) return Response.json({ error: "Not found." }, { status: 404 });
  if (error instanceof StudioRedirect) {
    if (method === "GET" || method === "HEAD") return Response.json({ error: "Sign in." }, { status: 401 });
    return Response.json({ redirect: error.location });
  }
  const message = error instanceof Error ? error.message : "Studio request failed.";
  return Response.json({ error: message }, { status: 400 });
}
