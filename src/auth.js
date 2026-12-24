import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";

export const ROLES = ["owner", "admin", "member", "viewer"];
export const PERMISSIONS = Object.freeze({
  owner: ["settings:read", "settings:write", "settings:test", "settings:delete", "roles:manage", "meetings:write", "meetings:read", "review:write", "commit:write", "privacy:export", "privacy:delete", "phantom:run"],
  admin: ["settings:read", "settings:write", "settings:test", "settings:delete", "meetings:write", "meetings:read", "review:write", "commit:write", "privacy:export", "phantom:run"],
  member: ["settings:read", "settings:test", "meetings:write", "meetings:read", "review:write"],
  viewer: ["settings:read", "meetings:read"],
});

export class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

export function hashPassword(password) {
  if (typeof password !== "string" || password.length < 10) throw new AuthError("Password must be at least 10 characters", 400);
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, n, r, p, salt, hash] = String(stored).split("$");
    if (scheme !== "scrypt") return false;
    const expected = Buffer.from(hash, "base64");
    const actual = scryptSync(String(password), Buffer.from(salt, "base64"), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}

export const newToken = () => randomBytes(32).toString("base64url");
export const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex");

export function assertPermission(actor, permission) {
  if (!actor?.id || !ROLES.includes(actor.role)) throw new AuthError("Sign-in required", 401);
  if (!PERMISSIONS[actor.role].includes(permission)) throw new AuthError(`Role ${actor.role} cannot ${permission}`, 403);
  return actor;
}

// Fixed-window limiter; key by ip+route or user id. In-memory per instance:
// put a shared limiter (Redis/proxy) in front for multi-instance deployments.
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60000 } = {}) { this.limit = limit; this.windowMs = windowMs; this.hits = new Map(); }
  check(key, now = Date.now()) {
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const id = `${key}:${windowStart}`;
    const count = (this.hits.get(id) || 0) + 1;
    this.hits.set(id, count);
    if (this.hits.size > 10000) for (const k of this.hits.keys()) if (!k.endsWith(`:${windowStart}`)) this.hits.delete(k);
    return { allowed: count <= this.limit, remaining: Math.max(0, this.limit - count), retryAfterMs: windowStart + this.windowMs - now };
  }
}

export function sessionCookie(token, { secure = true, maxAgeSeconds = 7 * 24 * 3600 } = {}) {
  return `session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}
export const clearSessionCookie = ({ secure = true } = {}) =>
  `session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}
