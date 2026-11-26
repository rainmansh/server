import assert from "node:assert/strict";
import test from "node:test";
import { bareSessionPath, projectIdFromPath, projectPath, sessionPath } from "./paths.ts";

const projectId = "acme";

test("sessionPath nests studio routes under the project", () => {
  assert.equal(sessionPath("/"), "/projects");
  assert.equal(sessionPath("/", projectId), `/${projectId}`);
  assert.equal(sessionPath("/paywalls", projectId), `/${projectId}/paywalls`);
  assert.equal(sessionPath("/products?product=pro", projectId), `/${projectId}/products?product=pro`);
  assert.equal(sessionPath("/customers/user_1", projectId), `/${projectId}/customers/user_1`);
  assert.equal(sessionPath("/paywalls"), "/projects");
  assert.equal(sessionPath(`/${projectId}/paywalls`), `/${projectId}/paywalls`);
  assert.equal(sessionPath("/login"), "/login");
  assert.equal(sessionPath("/account"), "/account");
  assert.equal(sessionPath("/account/security"), "/account/security");
  assert.equal(sessionPath("/projects"), "/projects");
  assert.equal(sessionPath("/api/paywalls"), "/api/paywalls");
});

test("project paths use the project id as the first segment", () => {
  assert.equal(projectPath(projectId), `/${projectId}`);
  assert.equal(projectPath(projectId, "/entitlements/tracking"), `/${projectId}/entitlements/tracking`);
  assert.equal(projectIdFromPath(`/${projectId}/products`), projectId);
  assert.equal(projectIdFromPath("/projects"), null);
  assert.equal(projectIdFromPath("/login"), null);
  assert.equal(projectIdFromPath("/paywalls"), null);
});

test("bareSessionPath strips the project id", () => {
  assert.equal(bareSessionPath(`/${projectId}/entitlements/pro`), "/entitlements/pro");
  assert.equal(bareSessionPath(`/${projectId}?notice=ok`), "/?notice=ok");
  assert.equal(bareSessionPath("/customers"), "/customers");
  assert.equal(bareSessionPath(`/${projectId}`), "/");
});
