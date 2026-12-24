import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { ProductionDb } from "./db.js";
import { assertPermission, parseCookies, sessionCookie, clearSessionCookie, RateLimiter, AuthError } from "./auth.js";
import { CompanySettingsService, FileSettingsStorage, createSettingsApi } from "./settings.js";
import { LiveMeetingAnalyzer } from "./live.js";
import { proposeFollowUpFromLive } from "./followup.js";
import { connectorsFromEnv } from "./connectors.js";
import { PhantomConnector, phantomConfigFromEnv } from "./phantom.js";
import { Metrics, createLogger } from "./monitoring.js";

// Production HTTP app: auth + tenant DB + reviewer queue + settings + Phantom.
// TLS terminates at the deployer's proxy; cookies are Secure by default
// (set COOKIE_SECURE=false only for local http development).
export function createProductionApp({
  db = new ProductionDb(),
  settings = null,
  connectors = connectorsFromEnv(),
  phantom = new PhantomConnector(phantomConfigFromEnv()),
  appHtml = "", settingsHtml = "",
  cookieSecure = process.env.COOKIE_SECURE !== "false",
  retentionDays = Number(process.env.RETENTION_DAYS || 90),
  logger = createLogger(),
  metrics = new Metrics(),
} = {}) {
  const settingsService = settings || new CompanySettingsService({
    storage: new FileSettingsStorage(process.env.SETTINGS_STORE_PATH || "./data/company-settings.json"),
    masterKey: process.env.SETTINGS_MASTER_KEY,
  });
  const settingsApi = createSettingsApi(settingsService);
  const authLimiter = new RateLimiter({ limit: 20, windowMs: 60000 });
  const apiLimiter = new RateLimiter({ limit: 300, windowMs: 60000 });

  async function handler(req, res) {
    const requestId = req.headers["x-request-id"] || randomUUID();
    const started = Date.now();
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const send = (status, body, type = "application/json", extra = {}) => {
      res.writeHead(status, {
        "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer", "x-frame-options": "DENY",
        "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
        "x-request-id": requestId, ...extra,
      });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
      metrics.inc("http_requests_total", { method: req.method, status: String(status) });
      metrics.observe("http_request_duration", Date.now() - started);
    };
    try {
      if (req.method === "GET" && (path === "/" || path === "/app")) return send(200, appHtml, "text/html; charset=utf-8");
      if (req.method === "GET" && path === "/settings") return send(200, settingsHtml, "text/html; charset=utf-8");
      if (req.method === "GET" && path === "/healthz") return send(200, { ok: true, db: db.health(), phantom: phantom.describe().configured });
      if (req.method === "GET" && path === "/readyz") {
        const phantomHealth = phantom.config.enabled ? await phantom.health().catch(() => ({ ok: false })) : { ok: true, enabled: false };
        return send(phantomHealth.ok ? 200 : 503, { ok: phantomHealth.ok, db: db.health(), phantom: phantomHealth });
      }
      if (req.method === "GET" && path === "/metrics") return send(200, metrics.prometheus(), "text/plain; version=0.0.4");

      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 2_000_000) throw new AuthError("Request too large", 413); }
      const body = raw ? JSON.parse(raw) : {};
      const ip = req.socket.remoteAddress || "unknown";

      if (path.startsWith("/api/auth/")) {
        if (!authLimiter.check(`${ip}:${path}`).allowed) throw new AuthError("Too many attempts; retry shortly", 429);
        if (req.method === "POST" && path === "/api/auth/register") {
          const { tenantId, user } = db.createTenant(body);
          const session = db.login(tenantId, body.ownerEmail, body.ownerPassword);
          return send(201, { tenantId, user }, "application/json", { "set-cookie": sessionCookie(session.token, { secure: cookieSecure }) });
        }
        if (req.method === "POST" && path === "/api/auth/login") {
          const session = db.login(body.tenantId, body.email, body.password);
          return send(200, { tenantId: body.tenantId, user: session.user }, "application/json", { "set-cookie": sessionCookie(session.token, { secure: cookieSecure }) });
        }
        if (req.method === "POST" && path === "/api/auth/logout") {
          db.logout(parseCookies(req.headers.cookie).session);
          return send(200, { ok: true }, "application/json", { "set-cookie": clearSessionCookie({ secure: cookieSecure }) });
        }
        throw new AuthError("Not found", 404);
      }

      const actor = db.actorForToken(parseCookies(req.headers.cookie).session);
      if (!actor) throw new AuthError("Sign-in required", 401);
      if (!apiLimiter.check(actor.id).allowed) throw new AuthError("Rate limit exceeded", 429);
      const tenantId = actor.tenantId; // tenant always from session, never from client

      if (req.method === "GET" && path === "/api/me") return send(200, { user: actor, tenantId });
      if (req.method === "GET" && path === "/api/users") { assertPermission(actor, "settings:read"); return send(200, { users: db.listUsers(tenantId) }); }
      if (req.method === "POST" && path === "/api/users") { assertPermission(actor, "roles:manage"); return send(201, { user: db.addUser(actor, body) }); }

      if (path.startsWith("/api/tenants/")) {
        const requested = decodeURIComponent(path.split("/")[3] || "");
        if (requested !== tenantId) throw new AuthError("Workspace mismatch", 403);
        const result = await settingsApi({ method: req.method, path, actor, body });
        return send(result.status, result.body);
      }

      if (req.method === "POST" && path === "/api/meetings/analyze") {
        assertPermission(actor, "meetings:write");
        if (!Array.isArray(body.segments) || !body.segments.length) throw new AuthError("segments are required", 400);
        const live = new LiveMeetingAnalyzer({ meetingId: body.meetingId || randomUUID(), participants: body.participants || [], corrections: body.corrections || {} });
        live.ingestMany(body.segments);
        const analysis = { summary: live.summary(), readyTasks: live.readyTasks(), needsReview: live.needsReview(),
          followUpProposal: proposeFollowUpFromLive(live, { title: body.title, participants: body.participants, timezone: body.timezone }) };
        const meeting = db.saveMeeting(actor, { id: body.meetingId, title: body.title, consent: body.consent === true,
          participants: body.participants || [], transcript: live.transcript, analysis });
        const reviewIds = db.enqueueReview(actor, meeting.id, [
          ...analysis.needsReview.map((item) => ({ kind: "task", ...item })),
          ...(analysis.followUpProposal ? [{ kind: "follow_up", proposal: analysis.followUpProposal }] : []),
        ]);
        metrics.inc("meetings_analyzed_total");
        return send(201, { meeting: { id: meeting.id, title: meeting.title, status: meeting.status }, analysis, reviewIds });
      }
      if (req.method === "GET" && path === "/api/meetings") { assertPermission(actor, "meetings:read"); return send(200, { meetings: db.listMeetings(tenantId) }); }
      const meetingMatch = path.match(/^\/api\/meetings\/([^/]+)$/);
      if (req.method === "GET" && meetingMatch) {
        assertPermission(actor, "meetings:read");
        const meeting = db.getMeeting(tenantId, decodeURIComponent(meetingMatch[1]));
        if (!meeting) throw new AuthError("Meeting not found", 404);
        return send(200, { meeting });
      }

      if (req.method === "GET" && path === "/api/review") {
        assertPermission(actor, "meetings:read");
        return send(200, { items: db.listReview(tenantId, url.searchParams.get("status") || "pending") });
      }
      const reviewMatch = path.match(/^\/api\/review\/([^/]+)\/decide$/);
      if (req.method === "POST" && reviewMatch) {
        assertPermission(actor, "review:write");
        return send(200, db.decideReview(actor, decodeURIComponent(reviewMatch[1]), body.decision, { note: body.note, editedItem: body.editedItem }));
      }
      if (req.method === "POST" && path === "/api/review/commit-approved") {
        assertPermission(actor, "commit:write");
        const approved = db.listReview(tenantId, "approved").filter((r) => r.kind === "task");
        if (!approved.length) return send(200, { committed: 0, reason: "no approved tasks" });
        const target = body.target === "workflow" ? "workflow" : "jira";
        const result = await connectors.get(target).createTasks(approved.map((r) => r.item));
        db.audit(tenantId, actor.id, "review.commit", { target, count: approved.length });
        metrics.inc("tasks_committed_total", { target }, approved.length);
        return send(200, { committed: approved.length, target, result });
      }

      if (req.method === "POST" && path === "/api/phantom/extract") {
        assertPermission(actor, "phantom:run");
        const result = await phantom.extractSpeakers(body);
        db.audit(tenantId, actor.id, "phantom.extract", { meetingId: body.meetingId || null, tracks: result.tracks.length });
        metrics.inc("phantom_extractions_total");
        return send(200, result);
      }
      if (req.method === "GET" && path === "/api/connectors") {
        assertPermission(actor, "settings:read");
        return send(200, { connectors: [...connectors.list(), phantom.describe()] });
      }
      if (req.method === "GET" && path === "/api/privacy/export") {
        assertPermission(actor, "privacy:export");
        db.audit(tenantId, actor.id, "privacy.export");
        return send(200, db.exportTenant(tenantId));
      }
      if (req.method === "DELETE" && path === "/api/privacy/workspace") {
        assertPermission(actor, "privacy:delete");
        if (body.confirm !== tenantId) throw new AuthError("confirm must equal your workspace id", 400);
        return send(200, db.deleteTenant(actor), "application/json", { "set-cookie": clearSessionCookie({ secure: cookieSecure }) });
      }
      if (req.method === "POST" && path === "/api/admin/purge-expired") {
        assertPermission(actor, "privacy:delete");
        return send(200, db.purgeExpired({ retentionDays }));
      }
      throw new AuthError("Not found", 404);
    } catch (error) {
      const status = error.status || (error instanceof SyntaxError ? 400 : 500);
      if (status >= 500) logger.error("request failed", { requestId, path, error: error.message });
      return send(status, { error: status < 500 ? error.message : "Internal error", requestId });
    }
  }

  const server = createServer(handler);
  server.metrics = metrics;
  server.db = db;
  return server;
}
