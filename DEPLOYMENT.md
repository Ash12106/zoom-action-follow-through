# Deployment (production)

## Run

```bash
export SETTINGS_MASTER_KEY="$(node -e "import('./src/settings.js').then(m=>console.log(m.generateMasterKey()))")"
npm start            # http://localhost:8787  (app + reviewer queue)
# or: docker compose up --build
```

Node >= 22.5. Zero runtime dependencies. State: SQLite WAL at
`DATABASE_PATH` (default `./data/app.db`) + encrypted settings at
`SETTINGS_STORE_PATH`. Back up both plus `SETTINGS_MASTER_KEY` (secret
manager, never in git). Losing the master key loses saved connector secrets.

## Required production setup

1. TLS reverse proxy in front (Caddy/nginx/Cloudflare); keep
   `COOKIE_SECURE=true`. The app sets HttpOnly/SameSite=Lax session cookies,
   security headers, body limits, and per-user + auth rate limits.
2. First visit: create workspace (owner). Add users via `POST /api/users`
   (owner only). Roles: owner/admin/member/viewer, enforced server-side;
   tenant always comes from the session, never the client.
3. Company AI/connectors: `/settings` — BYOK keys encrypted AES-256-GCM,
   never returned to the browser. No keys from the plugin author, ever.
4. Monitoring: scrape `GET /metrics` (Prometheus text), probe
   `GET /healthz` and `GET /readyz`, ship structured JSON logs (secrets
   redacted). Alert on 5xx rate and readiness failures.
5. Retention: `RETENTION_DAYS` (default 90); schedule
   `POST /api/admin/purge-expired` (owner) or purge in your job runner.
6. Scale-out seam: single-node SQLite by design. For multi-instance,
   move `ProductionDb` behind Postgres and rate limiting behind Redis/proxy;
   the repository interface is the boundary.

## Optional Phantom sidecar

Speaker extraction for overlapping voices, post-meeting only:

1. Run [Tech-Side-Quest/phantom](https://github.com/Tech-Side-Quest/phantom)
   as its own service (Python/FastAPI, ~1.3 GB env, models downloaded with
   SHA-256 checks). Expose `GET /health` and `POST /extract`
   (`{recording_url|recording_path, meeting_id, language}` →
   `{tracks:[{label, confidence, segments:[{text,start_ms,end_ms,confidence}]}]}`),
   adapting Phantom's job API behind that thin contract if needed.
2. Set `PHANTOM_ENABLED=true`, `PHANTOM_BASE_URL`, `PHANTOM_API_KEY`.
3. Calls require recorded participant consent (`consent:true`, audited).
   Face tracks are not identities: unmapped/low-confidence segments enter
   the reviewer queue as needs-review and never auto-commit.
4. Camera-off participants cannot be extracted; live mode is experimental
   upstream and not used here. Benchmark against captions before relying on it.

## Honest limits

- Zoom Marketplace / Google Meet add-on listing and OAuth app review are
  external approvals, not code. This ships the server, MCP tools, and
  connectors those listings wrap.
- Jira/Zoom/company-AI calls need the company's own credentials (BYOK).
- Extraction precision on messy meetings still depends on reviewer + BYOK AI;
  the local ML + quality gate keep false tasks out of Jira.
