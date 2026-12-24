import test from "node:test";
import assert from "node:assert/strict";
import { CompanySettingsService, MemorySettingsStorage, createSettingsApi, generateMasterKey } from "../src/settings.js";

const owner = { id: "owner-1", role: "owner" };
const admin = { id: "admin-1", role: "admin" };
const member = { id: "member-1", role: "member" };
const viewer = { id: "viewer-1", role: "viewer" };
function service(fetchImpl) {
  return new CompanySettingsService({ storage: new MemorySettingsStorage(), masterKey: generateMasterKey(), fetchImpl });
}

test("company AI key is encrypted at rest and never returned", async () => {
  const storage = new MemorySettingsStorage();
  const svc = new CompanySettingsService({ storage, masterKey: generateMasterKey() });
  const saved = await svc.save(owner, "acme", "ai", {
    provider: "openai-compatible", baseUrl: "https://ai.acme.example/v1", model: "acme-model", apiKey: "super-secret-key",
  });
  assert.equal(saved.secrets.apiKey.configured, true);
  assert.equal(JSON.stringify(saved).includes("super-secret-key"), false);
  assert.equal(JSON.stringify(await storage.read()).includes("super-secret-key"), false);
  assert.equal((await svc.resolvedConfig("acme", "ai")).apiKey, "super-secret-key");
  const listed = await svc.list(viewer, "acme");
  assert.equal(JSON.stringify(listed).includes("super-secret-key"), false);
});

test("blank secret keeps existing and null removes optional secret", async () => {
  const svc = service();
  await svc.save(admin, "acme", "ai", { baseUrl: "https://ai.example/v1", model: "m1", apiKey: "keep-me" });
  await svc.save(admin, "acme", "ai", { baseUrl: "https://ai.example/v1", model: "m2", apiKey: "" });
  assert.equal((await svc.resolvedConfig("acme", "ai")).apiKey, "keep-me");
  await svc.save(admin, "acme", "ai", { apiKey: null });
  assert.equal((await svc.resolvedConfig("acme", "ai")).apiKey, undefined);
});

test("roles: viewer read-only, member can test, admin can write/delete", async () => {
  let calls = 0;
  const svc = service(async () => { calls++; return { ok: true, status: 200 }; });
  await assert.rejects(() => svc.save(viewer, "acme", "jira", {}), /cannot settings:write/);
  await assert.rejects(() => svc.save(member, "acme", "jira", {}), /cannot settings:write/);
  await svc.save(admin, "acme", "jira", {
    baseUrl: "https://acme.atlassian.net", email: "ops@acme.example", projectKey: "OPS", apiToken: "jira-secret",
  });
  const result = await svc.testConnection(member, "acme", "jira");
  assert.equal(result.ok, true); assert.equal(calls, 1);
  await assert.rejects(() => svc.testConnection(viewer, "acme", "jira"), /cannot settings:test/);
  await assert.rejects(() => svc.remove(member, "acme", "jira"), /cannot settings:delete/);
  assert.equal((await svc.remove(admin, "acme", "jira")).deleted, true);
});

test("test connection sends secret only to provider and returns no secret", async () => {
  let seen;
  const svc = service(async (url, options) => { seen = { url, options }; return { ok: true, status: 200 }; });
  await svc.save(owner, "acme", "ai", { baseUrl: "http://localhost:11434/v1", model: "llama", apiKey: "local-key" });
  const result = await svc.testConnection(owner, "acme", "ai");
  assert.equal(seen.url, "http://localhost:11434/v1/models");
  assert.equal(seen.options.headers.authorization, "Bearer local-key");
  assert.equal(JSON.stringify(result).includes("local-key"), false);
});

test("validation rejects insecure URL, embedded credentials, unknown fields", async () => {
  const svc = service();
  await assert.rejects(() => svc.save(owner, "acme", "ai", { baseUrl: "http://ai.example/v1", model: "m" }), /HTTPS/);
  await assert.rejects(() => svc.save(owner, "acme", "ai", { baseUrl: "https://user:pass@ai.example/v1", model: "m" }), /credentials/);
  await assert.rejects(() => svc.save(owner, "acme", "ai", { baseUrl: "https://ai.example/v1", model: "m", surprise: "x" }), /Unknown field/);
});

test("settings API redacts secrets and enforces actor role", async () => {
  const svc = service(async () => ({ ok: true, status: 200 }));
  const api = createSettingsApi(svc);
  const put = await api({ method: "PUT", path: "/api/tenants/acme/settings/workflow", actor: owner,
    body: { values: { url: "https://acme.example/hook", authorization: "Bearer hidden" } } });
  assert.equal(put.status, 200);
  assert.equal(JSON.stringify(put.body).includes("hidden"), false);
  const forbidden = await api({ method: "PUT", path: "/api/tenants/acme/settings/workflow", actor: viewer, body: { values: {} } });
  assert.equal(forbidden.status, 403);
  const tested = await api({ method: "POST", path: "/api/tenants/acme/settings/workflow/test", actor: member });
  assert.equal(tested.body.ok, true);
  const audit = await api({ method: "GET", path: "/api/tenants/acme/settings/audit", actor: viewer });
  assert.equal(JSON.stringify(audit.body).includes("hidden"), false);
});
