# Privacy

- Data processed: transcripts/captions, extracted tasks/decisions, reviewer
  decisions, workspace users, encrypted connector settings, audit log.
- Consent: record participant consent before transcript processing; speaker
  extraction (Phantom) refuses to run without it. Face/voice processing stays
  inside your Phantom sidecar; this plugin stores no biometric templates.
- BYOK: company AI/connectors are called with the company's own keys from
  your deployment. No data goes to the plugin author.
- Retention: meetings purged after RETENTION_DAYS (default 90) via the purge
  endpoint; sessions expire in 7 days.
- Rights endpoints: GET /api/privacy/export (owner/admin) exports the whole
  workspace; DELETE /api/privacy/workspace (owner, confirm=workspace id)
  erases it. Deleting also requires removing backups per your policy.
- Deployers are the data controller; complete your own DPA/consent notices
  for Zoom/Meet recording in your jurisdiction.
