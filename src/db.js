import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword, newToken, hashToken, AuthError, ROLES } from "./auth.js";

// Production store: SQLite (node:sqlite, Node >= 22) in WAL mode.
// Single-node by design; the repository interface is the seam for Postgres
// when a deployment outgrows one instance. All queries are tenant-scoped.
let DatabaseSync;
try { ({ DatabaseSync } = await import("node:sqlite")); }
catch { throw new Error("node:sqlite unavailable: use Node >= 22.5 (see package.json engines)"); }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL,
  created_at TEXT NOT NULL, UNIQUE(tenant_id, email));
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT, status TEXT NOT NULL,
  consent INTEGER NOT NULL DEFAULT 0, participants TEXT NOT NULL DEFAULT '[]',
  transcript TEXT NOT NULL DEFAULT '[]', analysis TEXT, created_by TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS review_items (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, meeting_id TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  payload TEXT NOT NULL, decided_by TEXT, decided_at TEXT, note TEXT,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, actor_id TEXT,
  action TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_meetings_tenant ON meetings(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_review_tenant ON review_items(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log(tenant_id, at);
`;

const nowIso = () => new Date().toISOString();
const parse = (v, fallback) => { try { return JSON.parse(v); } catch { return fallback; } };

export class ProductionDb {
  constructor(path = process.env.DATABASE_PATH || "./data/app.db") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    this.db.exec(SCHEMA);
  }
  close() { this.db.close(); }
  audit(tenantId, actorId, action, detail = null) {
    this.db.prepare("INSERT INTO audit_log (tenant_id, actor_id, action, detail, at) VALUES (?,?,?,?,?)")
      .run(tenantId, actorId, action, detail ? JSON.stringify(detail).slice(0, 2000) : null, nowIso());
  }
  // --- tenants & users ---
  createTenant({ name, ownerEmail, ownerPassword }) {
    if (!name?.trim()) throw new AuthError("Workspace name is required", 400);
    const email = String(ownerEmail || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AuthError("Valid owner email is required", 400);
    const tenantId = `ws-${randomUUID().slice(0, 8)}`;
    const userId = randomUUID();
    const at = nowIso();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT INTO tenants VALUES (?,?,?)").run(tenantId, name.trim(), at);
      this.db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?)").run(userId, tenantId, email, hashPassword(ownerPassword), "owner", at);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.audit(tenantId, userId, "tenant.create");
    return { tenantId, user: { id: userId, tenantId, email, role: "owner" } };
  }
  addUser(actor, { email, password, role = "member" }) {
    if (!ROLES.includes(role)) throw new AuthError("Invalid role", 400);
    const clean = String(email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw new AuthError("Valid email is required", 400);
    const id = randomUUID();
    try {
      this.db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?)").run(id, actor.tenantId, clean, hashPassword(password), role, nowIso());
    } catch { throw new AuthError("User already exists in this workspace", 409); }
    this.audit(actor.tenantId, actor.id, "user.add", { email: clean, role });
    return { id, tenantId: actor.tenantId, email: clean, role };
  }
  listUsers(tenantId) {
    return this.db.prepare("SELECT id, tenant_id AS tenantId, email, role, created_at AS createdAt FROM users WHERE tenant_id=? ORDER BY created_at").all(tenantId);
  }
  login(tenantId, email, password) {
    const user = this.db.prepare("SELECT * FROM users WHERE tenant_id=? AND email=?")
      .get(tenantId, String(email || "").trim().toLowerCase());
    if (!user || !verifyPassword(password, user.password_hash)) throw new AuthError("Invalid email or password", 401);
    const token = newToken();
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    this.db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run(hashToken(token), user.id, expiresAt, nowIso());
    this.audit(tenantId, user.id, "auth.login");
    return { token, expiresAt, user: { id: user.id, tenantId, email: user.email, role: user.role } };
  }
  actorForToken(token) {
    if (!token) return null;
    const row = this.db.prepare(`SELECT u.id, u.tenant_id AS tenantId, u.email, u.role, s.expires_at
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(hashToken(token));
    if (!row || row.expires_at < nowIso()) return null;
    return { id: row.id, tenantId: row.tenantId, email: row.email, role: row.role };
  }
  logout(token) { if (token) this.db.prepare("DELETE FROM sessions WHERE token_hash=?").run(hashToken(token)); }
  // --- meetings & review queue ---
  saveMeeting(actor, { id, title, consent, participants = [], transcript = [], analysis = null, status = "analyzed" }) {
    const meetingId = id || randomUUID();
    const at = nowIso();
    this.db.prepare(`INSERT INTO meetings (id,tenant_id,title,status,consent,participants,transcript,analysis,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,status=excluded.status,
      consent=excluded.consent,participants=excluded.participants,transcript=excluded.transcript,
      analysis=excluded.analysis,updated_at=excluded.updated_at WHERE meetings.tenant_id=excluded.tenant_id`)
      .run(meetingId, actor.tenantId, title || null, status, consent ? 1 : 0,
        JSON.stringify(participants), JSON.stringify(transcript), analysis ? JSON.stringify(analysis) : null, actor.id, at, at);
    this.audit(actor.tenantId, actor.id, "meeting.save", { meetingId, status });
    return this.getMeeting(actor.tenantId, meetingId);
  }
  getMeeting(tenantId, id) {
    const row = this.db.prepare("SELECT * FROM meetings WHERE tenant_id=? AND id=?").get(tenantId, id);
    if (!row) return null;
    return { id: row.id, tenantId, title: row.title, status: row.status, consent: Boolean(row.consent),
      participants: parse(row.participants, []), transcript: parse(row.transcript, []),
      analysis: parse(row.analysis, null), createdAt: row.created_at, updatedAt: row.updated_at };
  }
  listMeetings(tenantId, limit = 50) {
    return this.db.prepare("SELECT id,title,status,consent,created_at AS createdAt,updated_at AS updatedAt FROM meetings WHERE tenant_id=? ORDER BY created_at DESC LIMIT ?")
      .all(tenantId, Math.min(limit, 200)).map((r) => ({ ...r, consent: Boolean(r.consent) }));
  }
  enqueueReview(actor, meetingId, items) {
    const at = nowIso(); const ids = [];
    const stmt = this.db.prepare("INSERT INTO review_items (id,tenant_id,meeting_id,kind,status,payload,created_at) VALUES (?,?,?,?, 'pending', ?, ?)");
    for (const item of items) {
      const id = randomUUID(); ids.push(id);
      stmt.run(id, actor.tenantId, meetingId, item.kind || "task", JSON.stringify(item), at);
    }
    return ids;
  }
  listReview(tenantId, status = "pending", limit = 100) {
    return this.db.prepare("SELECT * FROM review_items WHERE tenant_id=? AND status=? ORDER BY created_at LIMIT ?")
      .all(tenantId, status, Math.min(limit, 500))
      .map((r) => ({ id: r.id, meetingId: r.meeting_id, kind: r.kind, status: r.status, item: parse(r.payload, {}), createdAt: r.created_at }));
  }
  decideReview(actor, id, decision, { note = null, editedItem = null } = {}) {
    if (!["approved", "rejected", "changes_requested"].includes(decision)) throw new AuthError("Invalid decision", 400);
    const row = this.db.prepare("SELECT * FROM review_items WHERE tenant_id=? AND id=?").get(actor.tenantId, id);
    if (!row) throw new AuthError("Review item not found", 404);
    if (row.status !== "pending") throw new AuthError(`Review item already ${row.status}`, 409);
    const payload = editedItem ? JSON.stringify(editedItem) : row.payload;
    this.db.prepare("UPDATE review_items SET status=?, payload=?, decided_by=?, decided_at=?, note=? WHERE id=?")
      .run(decision, payload, actor.id, nowIso(), note, id);
    this.audit(actor.tenantId, actor.id, `review.${decision}`, { reviewId: id, meetingId: row.meeting_id });
    return { id, status: decision, item: parse(payload, {}) };
  }
  // --- privacy: export, delete, retention ---
  exportTenant(tenantId) {
    return {
      tenant: this.db.prepare("SELECT * FROM tenants WHERE id=?").get(tenantId) || null,
      users: this.listUsers(tenantId),
      meetings: this.db.prepare("SELECT id FROM meetings WHERE tenant_id=?").all(tenantId).map((r) => this.getMeeting(tenantId, r.id)),
      reviewItems: this.db.prepare("SELECT * FROM review_items WHERE tenant_id=?").all(tenantId)
        .map((r) => ({ ...r, payload: parse(r.payload, {}) })),
      audit: this.db.prepare("SELECT action, actor_id, at FROM audit_log WHERE tenant_id=? ORDER BY at").all(tenantId),
    };
  }
  deleteTenant(actor) {
    const t = actor.tenantId;
    this.db.exec("BEGIN");
    try {
      for (const table of ["review_items", "meetings", "audit_log"]) this.db.prepare(`DELETE FROM ${table} WHERE tenant_id=?`).run(t);
      this.db.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id=?)").run(t);
      this.db.prepare("DELETE FROM users WHERE tenant_id=?").run(t);
      this.db.prepare("DELETE FROM tenants WHERE id=?").run(t);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    return { deleted: true, tenantId: t };
  }
  purgeExpired({ retentionDays = 90 } = {}) {
    const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
    const meetings = this.db.prepare("DELETE FROM meetings WHERE created_at < ?").run(cutoff).changes;
    const sessions = this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowIso()).changes;
    return { meetingsPurged: Number(meetings), sessionsPurged: Number(sessions), cutoff };
  }
  health() {
    this.db.prepare("SELECT 1").get();
    return { ok: true, engine: "sqlite-wal" };
  }
}
