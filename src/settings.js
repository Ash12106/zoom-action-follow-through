import { createCipheriv, createDecipheriv, randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createServer } from "node:http";

export const SETTINGS_ROLES = ["owner", "admin", "member", "viewer"];
export const ROLE_PERMISSIONS = Object.freeze({
  owner: ["settings:read", "settings:write", "settings:test", "settings:delete", "roles:manage"],
  admin: ["settings:read", "settings:write", "settings:test", "settings:delete"],
  member: ["settings:read", "settings:test"],
  viewer: ["settings:read"],
});

export const CONNECTOR_DEFINITIONS = Object.freeze({
  ai: { name: "Company AI", fields: {
    provider: { type: "text", required: true, default: "openai-compatible" },
    baseUrl: { type: "url", required: true }, model: { type: "text", required: true },
    apiKey: { type: "secret", required: false } } },
  jira: { name: "Jira", fields: {
    baseUrl: { type: "url", required: true }, email: { type: "email", required: true },
    projectKey: { type: "text", required: true }, apiToken: { type: "secret", required: true } } },
  zoom: { name: "Zoom", fields: {
    baseUrl: { type: "url", required: false, default: "https://api.zoom.us/v2" },
    accessToken: { type: "secret", required: true } } },
  workflow: { name: "Company workflow webhook", fields: {
    url: { type: "url", required: true }, authorization: { type: "secret", required: false } } },
  calendar: { name: "Calendar webhook", fields: {
    webhookUrl: { type: "url", required: true }, authorization: { type: "secret", required: false } } },
  slack: { name: "Slack", fields: {
    channel: { type: "text", required: true }, botToken: { type: "secret", required: true } } },
  asana: { name: "Asana", fields: {
    workspaceGid: { type: "text", required: true }, projectGid: { type: "text", required: false },
    accessToken: { type: "secret", required: true } } },
  trello: { name: "Trello", fields: {
    listId: { type: "text", required: true }, apiKey: { type: "secret", required: true },
    token: { type: "secret", required: true } } },
  phantom: { name: "Phantom speaker extraction (optional sidecar)", fields: {
    baseUrl: { type: "url", required: true, default: "http://127.0.0.1:8790" },
    apiKey: { type: "secret", required: false } } },
  mcp: { name: "Custom MCP server", fields: {
    url: { type: "url", required: true }, authorization: { type: "secret", required: false } } },
});

export class SettingsError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function parseMasterKey(value) {
  if (Buffer.isBuffer(value) && value.length === 32) return value;
  if (typeof value !== "string" || !value.trim()) throw new SettingsError("SETTINGS_MASTER_KEY is required (32-byte base64 or hex)", 500);
  const text = value.trim();
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (key.length !== 32) throw new SettingsError("SETTINGS_MASTER_KEY must decode to exactly 32 bytes", 500);
  return key;
}
export function generateMasterKey() { return randomBytes(32).toString("base64"); }

export class SecretBox {
  constructor(masterKey) { this.key = parseMasterKey(masterKey); }
  encrypt(plaintext, aad) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(aad));
    const ciphertext = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
    return { v: 1, alg: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
  }
  decrypt(record, aad) {
    if (!record || record.alg !== "aes-256-gcm") throw new SettingsError("Unsupported encrypted secret format", 500);
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(record.iv, "base64"));
    decipher.setAAD(Buffer.from(aad)); decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(record.ciphertext, "base64")), decipher.final()]).toString("utf8");
  }
}

function cleanId(value, label) {
  const id = String(value || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new SettingsError(`${label} is invalid`);
  return id;
}
function validateUrl(value, field) {
  let url; try { url = new URL(value); } catch { throw new SettingsError(`${field} must be a valid URL`); }
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new SettingsError(`${field} must use HTTPS (HTTP allowed only for localhost)`);
  if (url.username || url.password) throw new SettingsError(`${field} must not contain credentials`);
  return url.toString().replace(/\/$/, "");
}
function definition(id) {
  const def = CONNECTOR_DEFINITIONS[id];
  if (!def) throw new SettingsError(`Unknown connector: ${id}`, 404);
  return def;
}
export function assertPermission(actor, permission) {
  if (!actor?.id || !SETTINGS_ROLES.includes(actor.role)) throw new SettingsError("Authenticated actor with a valid role is required", 401);
  if (!ROLE_PERMISSIONS[actor.role].includes(permission)) throw new SettingsError(`Role ${actor.role} cannot ${permission}`, 403);
}

export class MemorySettingsStorage {
  constructor(initial = {}) { this.data = structuredClone(initial); }
  async read() { return structuredClone(this.data); }
  async write(data) { this.data = structuredClone(data); }
}
export class FileSettingsStorage {
  constructor(path) { this.path = path; }
  async read() {
    try { return JSON.parse(await readFile(this.path, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  }
  async write(data) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

export class CompanySettingsService {
  constructor({ storage = new MemorySettingsStorage(), masterKey = process.env.SETTINGS_MASTER_KEY, fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
    this.storage = storage; this.box = new SecretBox(masterKey); this.fetchImpl = fetchImpl; this.now = now;
  }
  async #load() { const data = await this.storage.read(); data.tenants ||= {}; return data; }
  #tenant(data, tenantId) { return data.tenants[tenantId] ||= { connectors: {}, audit: [] }; }
  #audit(tenant, actor, action, connectorId, result = "ok") {
    tenant.audit.push({ at: this.now().toISOString(), actorId: actor.id, role: actor.role, action, connectorId, result });
    tenant.audit = tenant.audit.slice(-500);
  }
  #public(tenantId, connectorId, record) {
    const def = definition(connectorId); const values = {}; const secrets = {};
    for (const [field, spec] of Object.entries(def.fields)) {
      if (spec.type === "secret") secrets[field] = { configured: Boolean(record?.secrets?.[field]), updatedAt: record?.secretUpdatedAt?.[field] || null };
      else values[field] = record?.values?.[field] ?? spec.default ?? "";
    }
    return { tenantId, connectorId, name: def.name, configured: Boolean(record), values, secrets,
      fields: Object.entries(def.fields).map(([id, spec]) => ({ id, ...spec })),
      updatedAt: record?.updatedAt || null, updatedBy: record?.updatedBy || null };
  }
  async list(actor, tenantId) {
    assertPermission(actor, "settings:read"); tenantId = cleanId(tenantId, "tenantId");
    const data = await this.#load(); const tenant = this.#tenant(data, tenantId);
    return Object.keys(CONNECTOR_DEFINITIONS).map((id) => this.#public(tenantId, id, tenant.connectors[id]));
  }
  async get(actor, tenantId, connectorId) {
    assertPermission(actor, "settings:read"); tenantId = cleanId(tenantId, "tenantId"); definition(connectorId);
    const data = await this.#load(); return this.#public(tenantId, connectorId, this.#tenant(data, tenantId).connectors[connectorId]);
  }
  async save(actor, tenantId, connectorId, input = {}) {
    assertPermission(actor, "settings:write"); tenantId = cleanId(tenantId, "tenantId");
    const def = definition(connectorId); const data = await this.#load(); const tenant = this.#tenant(data, tenantId);
    const existing = tenant.connectors[connectorId] || { values: {}, secrets: {}, secretUpdatedAt: {} };
    const values = { ...existing.values }; const secrets = { ...existing.secrets }; const secretUpdatedAt = { ...existing.secretUpdatedAt };
    for (const key of Object.keys(input)) if (!def.fields[key]) throw new SettingsError(`Unknown field for ${connectorId}: ${key}`);
    for (const [field, spec] of Object.entries(def.fields)) {
      if (!(field in input)) continue;
      const raw = input[field];
      if (spec.type === "secret") {
        if (raw === null) { delete secrets[field]; delete secretUpdatedAt[field]; continue; }
        if (raw === "") continue; // blank means keep existing; never echo it back
        if (typeof raw !== "string" || raw.length > 8192) throw new SettingsError(`${field} is invalid`);
        secrets[field] = this.box.encrypt(raw, `${tenantId}:${connectorId}:${field}`);
        secretUpdatedAt[field] = this.now().toISOString();
      } else {
        const value = String(raw ?? "").trim();
        if (!value && spec.required) throw new SettingsError(`${field} is required`);
        values[field] = spec.type === "url" && value ? validateUrl(value, field) : value;
        if (spec.type === "email" && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new SettingsError(`${field} must be an email address`);
      }
    }
    for (const [field, spec] of Object.entries(def.fields)) {
      if (!spec.required) continue;
      if (spec.type === "secret" ? !secrets[field] : !(values[field] || spec.default)) throw new SettingsError(`${field} is required`);
      if (spec.type !== "secret" && !values[field] && spec.default) values[field] = spec.default;
    }
    const record = { values, secrets, secretUpdatedAt, updatedAt: this.now().toISOString(), updatedBy: actor.id };
    tenant.connectors[connectorId] = record; this.#audit(tenant, actor, "settings.save", connectorId);
    await this.storage.write(data); return this.#public(tenantId, connectorId, record);
  }
  async remove(actor, tenantId, connectorId) {
    assertPermission(actor, "settings:delete"); tenantId = cleanId(tenantId, "tenantId"); definition(connectorId);
    const data = await this.#load(); const tenant = this.#tenant(data, tenantId);
    delete tenant.connectors[connectorId]; this.#audit(tenant, actor, "settings.delete", connectorId);
    await this.storage.write(data); return { deleted: true, tenantId, connectorId };
  }
  async audit(actor, tenantId) {
    assertPermission(actor, "settings:read"); tenantId = cleanId(tenantId, "tenantId");
    const data = await this.#load(); return [...this.#tenant(data, tenantId).audit].reverse();
  }
  async resolvedConfig(tenantId, connectorId) {
    tenantId = cleanId(tenantId, "tenantId"); definition(connectorId);
    const data = await this.#load(); const record = this.#tenant(data, tenantId).connectors[connectorId];
    if (!record) throw new SettingsError(`${connectorId} is not configured`, 404);
    const config = { ...record.values };
    for (const [field, encrypted] of Object.entries(record.secrets || {})) config[field] = this.box.decrypt(encrypted, `${tenantId}:${connectorId}:${field}`);
    return config;
  }
  async testConnection(actor, tenantId, connectorId, { timeoutMs = 8000 } = {}) {
    assertPermission(actor, "settings:test");
    const config = await this.resolvedConfig(tenantId, connectorId);
    const started = Date.now(); const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const request = testRequest(connectorId, config);
      const response = await this.fetchImpl(request.url, { ...request.options, signal: controller.signal, redirect: "error" });
      const ok = response.ok || (connectorId === "mcp" && [400, 405, 406].includes(response.status));
      const result = { ok, connectorId, status: response.status, latencyMs: Date.now() - started,
        message: ok ? "Connection reachable and credentials accepted" : `Provider returned HTTP ${response.status}` };
      const data = await this.#load(); const tenant = this.#tenant(data, cleanId(tenantId, "tenantId"));
      this.#audit(tenant, actor, "settings.test", connectorId, ok ? "ok" : `http_${response.status}`); await this.storage.write(data);
      return result;
    } catch (error) {
      return { ok: false, connectorId, status: null, latencyMs: Date.now() - started,
        message: error.name === "AbortError" ? "Connection timed out" : "Connection failed; check URL, network, and credentials" };
    } finally { clearTimeout(timer); }
  }
}

function bearer(value) { return value ? { authorization: value.startsWith("Bearer ") || value.startsWith("Basic ") ? value : `Bearer ${value}` } : {}; }
export function testRequest(connectorId, c) {
  const get = (url, headers = {}) => ({ url, options: { method: "GET", headers } });
  switch (connectorId) {
    case "ai": return get(`${c.baseUrl}/models`, bearer(c.apiKey));
    case "jira": return get(`${c.baseUrl}/rest/api/3/myself`, { authorization: `Basic ${Buffer.from(`${c.email}:${c.apiToken}`).toString("base64")}`, accept: "application/json" });
    case "zoom": return get(`${c.baseUrl || "https://api.zoom.us/v2"}/users/me`, bearer(c.accessToken));
    case "slack": return get("https://slack.com/api/auth.test", bearer(c.botToken));
    case "asana": return get("https://app.asana.com/api/1.0/users/me", bearer(c.accessToken));
    case "trello": return get(`https://api.trello.com/1/members/me?key=${encodeURIComponent(c.apiKey)}&token=${encodeURIComponent(c.token)}`);
    case "workflow": return { url: c.url, options: { method: "POST", headers: { "content-type": "application/json", ...bearer(c.authorization) }, body: JSON.stringify({ event: "connection.test", source: "zoom-action-follow-through" }) } };
    case "calendar": return { url: c.webhookUrl, options: { method: "POST", headers: { "content-type": "application/json", ...bearer(c.authorization) }, body: JSON.stringify({ event: "connection.test", source: "zoom-action-follow-through" }) } };
    case "phantom": return get(`${c.baseUrl}/health`, bearer(c.apiKey));
    case "mcp": return get(c.url, { accept: "application/json, text/event-stream", ...bearer(c.authorization) });
    default: throw new SettingsError(`Unknown connector: ${connectorId}`, 404);
  }
}

export function settingsFingerprint(value) { return createHash("sha256").update(String(value)).digest("hex").slice(0, 12); }
export function safeEqual(a, b) { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); }

export function createSettingsApi(service) {
  return async ({ method = "GET", path = "/", actor, body = {} } = {}) => {
    try {
      const parts = path.split("?")[0].split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== "api" || parts[1] !== "tenants" || parts[3] !== "settings") throw new SettingsError("Not found", 404);
      const tenantId = parts[2]; const connectorId = parts[4];
      if (method === "GET" && !connectorId) return { status: 200, body: { connectors: await service.list(actor, tenantId), role: actor.role, permissions: ROLE_PERMISSIONS[actor.role] } };
      if (method === "GET" && connectorId === "audit") return { status: 200, body: { audit: await service.audit(actor, tenantId) } };
      if (method === "GET") return { status: 200, body: await service.get(actor, tenantId, connectorId) };
      if (method === "PUT") return { status: 200, body: await service.save(actor, tenantId, connectorId, body.values || body) };
      if (method === "DELETE") return { status: 200, body: await service.remove(actor, tenantId, connectorId) };
      if (method === "POST" && parts[5] === "test") return { status: 200, body: await service.testConnection(actor, tenantId, connectorId) };
      throw new SettingsError("Method not allowed", 405);
    } catch (error) {
      return { status: error.status || 500, body: { error: error.status ? error.message : "Internal settings error" } };
    }
  };
}

export function createSettingsServer({ service, resolveActor, settingsHtml = "" } = {}) {
  const api = createSettingsApi(service);
  return createServer(async (req, res) => {
    const send = (status, body, type = "application/json") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    try {
      const url = new URL(req.url, "http://localhost");
      if (req.method === "GET" && (url.pathname === "/settings" || url.pathname === "/")) return send(200, settingsHtml, "text/html; charset=utf-8");
      let raw = ""; for await (const chunk of req) { raw += chunk; if (raw.length > 65536) throw new SettingsError("Request too large", 413); }
      const actor = await resolveActor(req); // host session/JWT -> {id, role}; never trust role from request body
      const result = await api({ method: req.method, path: url.pathname, actor, body: raw ? JSON.parse(raw) : {} });
      send(result.status, result.body);
    } catch (error) { send(error.status || 500, { error: error.status ? error.message : "Internal settings error" }); }
  });
}
