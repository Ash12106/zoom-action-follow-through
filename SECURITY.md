# Security

- Auth: scrypt password hashing, random 256-bit session tokens stored hashed,
  HttpOnly SameSite=Lax Secure cookies, 7-day expiry, logout revocation.
- RBAC owner/admin/member/viewer enforced server-side on every route;
  tenant isolation: tenant id always derived from the session.
- Connector/AI secrets: AES-256-GCM at rest (per-secret IV, tenant+connector+
  field as AAD), never returned by any API, blank-keeps-existing, audit-logged.
  MCP tool arguments containing secrets are rejected.
- Rate limits on auth (20/min/IP-route) and API (300/min/user), 2 MB body cap,
  security headers + CSP, structured logs with secret redaction.
- Phantom sidecar: disabled by default, consent required and audited,
  HTTPS except localhost, no biometric templates stored by this plugin.
- Report vulnerabilities privately to the repository owner; do not open a
  public issue with exploit details.
