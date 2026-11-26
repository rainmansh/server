import assert from "node:assert/strict";
import test from "node:test";
import { organization } from "./plugins/organization.ts";
import { rainman } from "./rainman.ts";

test("routes sit under the mount", async () => {
  const billing = rainman();
  assert.equal(await post(billing.handler, "http://localhost/grants"), 401);
  assert.equal(await post(billing.handler, "http://localhost/register"), 401);
  assert.equal(await post(billing.handler, "http://localhost/api/grants"), 404);
  assert.equal(await post(billing.handler, "http://localhost/missing"), 404);

  const mounted = rainman({ basePath: "/api/rainman", plugins: [organization()] });
  assert.equal(await post(mounted.handler, "http://localhost/api/rainman/grants"), 401);
  assert.equal(await post(mounted.handler, "http://localhost/api/rainman/organizations/members"), 401);
  assert.equal(await post(mounted.handler, "http://localhost/api/rainman/api/grants"), 404);
  assert.equal(await post(mounted.handler, "http://localhost/api/rainman/api/organizations/members"), 404);
  assert.equal(await post(mounted.handler, "http://localhost/register"), 404);
  assert.equal(await post(mounted.handler, "http://localhost/api/rainman/missing"), 404);
});

function post(handler: (request: Request) => Promise<Response>, url: string) {
  return handler(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  ).then((response) => response.status);
}
