import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { handleStudioRequest } from "./http.ts";

export function listenStudio(port: number, staticDir?: string, host?: string) {
  const server = createServer((req, res) => {
    void respond(req, res, staticDir);
  });
  return new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const bound = address && typeof address === "object" ? address.port : port;
      resolve({
        port: bound,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

async function respond(req: IncomingMessage, res: ServerResponse, staticDir?: string) {
  try {
    const response = await handleStudioRequest(webRequest(req), staticDir);
    await writeResponse(res, response);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Studio request failed.";
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: message }));
  }
}

function webRequest(req: IncomingMessage) {
  const host = req.headers.host ?? "localhost";
  const url = new URL(req.url ?? "/", `http://${host}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
  }
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers });
  return new Request(url, {
    method,
    headers,
    body: req,
    duplex: "half",
  } as unknown as RequestInit & { duplex: "half" });
}

async function writeResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const cookie of cookies) res.appendHeader("set-cookie", cookie);
  response.headers.forEach((value, key) => {
    if (key === "set-cookie") return;
    res.setHeader(key, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    res.write(chunk.value);
  }
  res.end();
}
