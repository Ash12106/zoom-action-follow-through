# Zoom Action-Item Follow-Through

**Meeting summaries don't finish tasks. Owners and due dates do.**

![License: MIT](https://img.shields.io/badge/license-MIT-green)
![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)
![Dependencies](https://img.shields.io/badge/dependencies-0-blue)

Every team has lived this: a Zoom call ends with clear decisions, a summary lands in a doc nobody reopens, and two weeks later the same items are discussed again because nobody owned them. AI notetakers are good at writing down what was said. They are not trackers.

This is the follow-through core that sits after the summary. It captures each decision with a named owner and a due date, carries unfinished items into the next recurring meeting so they cannot quietly die, works out which reminders are due, and builds ready-to-send payloads for Jira, Asana, Trello, and Slack.

v1.0 is a production server plus library/MCP core: auth, tenant database, reviewer queue UI, encrypted BYOK settings, monitoring, privacy endpoints, and an optional Phantom speaker-extraction sidecar. See DEPLOYMENT.md. Live captions/transcript segments stream into the analyzer during the meeting. Optional external AI and workflow import use company-supplied credentials only (BYOK). No Ash/developer API keys are bundled, required, or stored.

## Production server (v1.0)

```bash
export SETTINGS_MASTER_KEY="$(node -e "import('./src/settings.js').then(m=>console.log(m.generateMasterKey()))")"
npm start   # app + reviewer queue at http://localhost:8787, settings at /settings
# or: docker compose up --build
```

Auth (scrypt + hashed sessions), owner/admin/member/viewer RBAC, tenant-scoped
SQLite (WAL), reviewer approve/reject/edit queue, commit-approved to
Jira/workflow, `/healthz` `/readyz` `/metrics`, privacy export/delete,
retention purge. Optional Phantom sidecar (`PHANTOM_ENABLED=true`) separates
overlapping speakers from consented recordings post-meeting; unconfirmed
identities stay in review. Full guide: [DEPLOYMENT.md](DEPLOYMENT.md) ·
[SECURITY.md](SECURITY.md) · [PRIVACY.md](PRIVACY.md)

## Install

```bash
git clone https://github.com/Ash12106/zoom-action-follow-through.git
cd zoom-action-follow-through
```

## Live meeting analysis

Feed Zoom live captions, chat, or transcript segments as they arrive:

```js
import { LiveMeetingAnalyzer } from "./src/index.js";
const live = new LiveMeetingAnalyzer({ meetingId: "zoom_123", onCandidate: showInPanel });
live.ingest({ speaker: "Ash", text: "Priya will ship pricing by tomorrow" });
// ready task: Priya + due date; missing owner/due goes to needsReview(), never guessed
console.log(live.readyTasks(), live.needsReview(), live.summary());
```

Duplicate caption segments are ignored. Decisions and explicit commitments become candidates in real time for host-panel confirmation.

## ML action-vs-narration classifier (local, no API key)

A small TF-IDF + logistic-regression model (`src/ml.js`, weights in `src/ml-model.json`, ~80 KB, zero dependencies) scores every action candidate: real future commitment vs meeting narration/procedure ("I will present the slides", "let me show the agenda", scoring, greetings). It was trained on public QMSum meeting transcripts with weak-supervision labels (QMSum has no action-item ground truth, so held-out metrics measure agreement with those labels on unseen meetings, not human-judged precision: F1 0.90, AUC 0.994 on held-out meetings). On the same 50-transcript QMSum set used for regression testing, the reviewer queue dropped from 227 to 97 candidates with 0 false ready tasks and all 5 manually checked ground-truth assignments retained.

Behaviour: probability < 0.30 with no due date is dropped as narration; below the model threshold (0.60) a candidate is forced into `needsReview()`; `readyTasks()` requires ML probability at/above threshold or BYOK company-AI verification, on top of owner + explicit due. The uncertain band (0.35-0.65) can be sent to the company's own AI via `classifyWithByokFallback(candidates, aiConnector)`; without BYOK it simply stays in the reviewer queue. No developer key is used at any point.

```js
import { classifyActionVsNarration } from "./src/index.js";
classifyActionVsNarration("Priya will ship pricing by tomorrow");
// { label: "action", actionProbability: 0.99, topFeatures: [...] }
classifyActionVsNarration("I will present the slides now");
// { label: "narration", actionProbability: 0.02, ... }
```

MCP exposes this as `classify_action_narration`.

## Caption and transcript quality

Live captions are often wrong: names get misheard, dates blur, speakers get mixed up. This core never silently trusts a bad caption.

Every segment is scored before extraction:

- **Confidence.** Caption/ASR confidence (0-1 or 0-100), per-word confidence, interim vs final captions, `[inaudible]`/`[unclear]` markers, filler, and repeated-word ASR errors all lower the score.
- **Corrections dictionary.** Known mishearings are fixed (`jeera` -> `Jira`, `tomorow` -> `tomorrow`) and companies add their own terms, product names, and people. Every applied correction is recorded and flagged for reviewer confirmation.
- **Fuzzy names.** A heard owner like `Preeya` matches participant `Priya`; a name that could match two participants is left unassigned instead of guessed.
- **Fuzzy dates.** `frieday` is interpreted as Friday and `in too days` as 2 days, both held for review. Vague dates like `next week` are always needs-review.
- **Speaker diarization uncertainty.** Unknown labels (`Speaker 2`), close speaker alternatives, and overlapping speech lower speaker confidence. A self-commitment ("I will...") from an unknown speaker cannot become a ready task because the owner is unknowable.
- **Needs-review gate.** Low overall confidence, uncertain speaker/name/date, or any dictionary correction sends the candidate to `needsReview()` with plain-language `reviewReasons`. Only clean owner + explicit due phrase in the same sentence + sentence-scoped quality items appear in `readyTasks()` and flow into Jira/workflow commit. Due dates and quality from other sentences in a long turn never make a task ready; narration/procedural commitments (presenting, showing slides, giving the floor, taking notes, scoring, greetings) are rejected, and hypothetical/question commitments stay in review.

```js
const live = new LiveMeetingAnalyzer({
  meetingId: "zoom_123",
  participants: ["Priya", "Ash"],
  corrections: { Ahoyaa: "Ahoya", "co pilot": "Copilot" },
});
live.ingest({
  speaker: "Speaker 1", speakerConfidence: 0.5, confidence: 0.55,
  text: "Preeya will ship the jeera board by frieday",
});
// owner fuzzy-matched to Priya, due interpreted as Friday,
// but held in live.needsReview() with reasons, not readyTasks()
```

Batch cleanup without AI: `cleanTranscriptSegments(segments, { participants, corrections })`. With company AI (BYOK, same env config as extraction): `ai.cleanupTranscript(segments, { participants, corrections })` asks the company model to fix likely ASR errors only, keep `[inaudible]`, never invent owners/dates/commitments, and flag uncertain names, dates, numbers, and speakers. MCP exposes both as `clean_transcript` (local) and `cleanup_transcript_ai` (company env credentials only).

## Follow-up meeting proposal and reviewer approval

Yes: the live meeting can propose its own follow-up, but nothing is booked or imported until a reviewer approves it.

1. **Propose.** `proposeFollowUpFromLive` listens for phrases such as "schedule a follow-up next week at 3pm for 45 minutes", "meet again on Friday", or "reconvene in 7 days". It builds title, start/end, duration, timezone, attendees, agenda from open tasks, and the task list. If no date is stated, it proposes one day after the latest task due date, or 7 days later when there is no due date. The proposal explains which rule it used.
2. **Review/edit.** A reviewer can change date, duration, title, attendees, agenda, and tasks with `editFollowUpProposal`, then approve, reject, or request changes with `reviewFollowUpProposal`. Approval is blocked when the meeting is in the past, has no attendees, or any task lacks an owner or due date. Every proposal, edit, decision, and commit is kept in an audit trail.
3. **Commit.** Only an approved proposal can be committed. `commitApprovedFollowUp` can optionally create the Zoom meeting with the company's Zoom access token or a host callback, then commits the meeting date and every task to Jira, or sends one approved meeting + tasks payload to a company workflow webhook. Asana, Trello, and Slack targets receive the meeting as a dated item plus the tasks.

```js
import {
  proposeFollowUpFromLive,
  editFollowUpProposal,
  reviewFollowUpProposal,
  commitApprovedFollowUp,
} from "./src/index.js";

let proposal = proposeFollowUpFromLive(live, { title: "Launch sync", timezone: "Asia/Kolkata" });
proposal = editFollowUpProposal(proposal, { startsAt: "2027-01-05T15:00:00+05:30" }, { reviewer: "Ash" });
proposal = reviewFollowUpProposal(proposal, { decision: "approve", reviewer: "Ash" });

const committed = await commitApprovedFollowUp(proposal, {
  target: "jira", // or "webhook" | "asana" | "trello" | "slack"
  config: {
    baseUrl: process.env.JIRA_BASE_URL,
    email: process.env.JIRA_EMAIL,
    apiToken: process.env.JIRA_API_TOKEN,
    projectKey: process.env.JIRA_PROJECT_KEY,
    createZoomMeeting: true,
    zoomAccessToken: process.env.ZOOM_ACCESS_TOKEN, // company token, BYOK
  },
});
```

`toZoomMeetingPayload` and `toICS` are also exported for hosts that create the Zoom meeting or calendar invite themselves. Company credentials stay in the company environment and are never included in Jira, webhook, calendar, or audit payloads.

## Connectors and MCP server

The same core is exposed through connectors and a dependency-free MCP server over stdio JSON-RPC.

Connectors:

- **Jira**: create tasks, create the approved follow-up meeting issue, commit meeting + tasks.
- **Calendar**: create ICS, Google Calendar and Outlook links, or send the event to a company calendar webhook.
- **Workflow**: send events and approved meeting + tasks to a company webhook.
- **Zoom**: create the approved follow-up meeting with the company's Zoom access token.

Credentials are read only from the MCP server environment. Tool arguments containing API keys, tokens, secrets, passwords, or authorization fields are rejected. `list_connectors` reports configuration status without returning credential values.

Run the MCP server:

```bash
cp .env.example .env
# fill company Jira/calendar/workflow/Zoom values in the server environment
npm run mcp
```

Example MCP client configuration:

```json
{
  "mcpServers": {
    "zoom-action-follow-through": {
      "command": "node",
      "args": ["/absolute/path/to/zoom-action-follow-through/bin/mcp-server.js"],
      "env": {
        "JIRA_BASE_URL": "https://your-company.atlassian.net",
        "JIRA_EMAIL": "you@company.example",
        "JIRA_API_TOKEN": "<redacted>",
        "JIRA_PROJECT_KEY": "OPS",
        "WORKFLOW_WEBHOOK_URL": "https://company.example/workflow",
        "CALENDAR_WEBHOOK_URL": "https://company.example/calendar",
        "ZOOM_ACCESS_TOKEN": "<redacted>"
      }
    }
  }
}
```

MCP tools: `list_connectors`, `analyze_live_meeting`, `clean_transcript`, `cleanup_transcript_ai`, `classify_action_narration`, `propose_follow_up`, `edit_follow_up`, `review_follow_up`, `commit_follow_up`, `jira_create_tasks`, `calendar_create_event`, and `workflow_send_event`.

Typical flow: `analyze_live_meeting` -> reviewer uses `edit_follow_up` if needed -> `review_follow_up` with `approve` -> `commit_follow_up` with `target: "jira"` or `"workflow"`, optionally `createZoomMeeting: true` and `createCalendarEvent: true`. Unapproved proposals cannot be committed.

Programmatic connector use:

```js
import { connectorsFromEnv } from "./src/index.js";
const connectors = connectorsFromEnv(process.env);
console.log(connectors.list());
const calendar = connectors.get("calendar").createEvent(approvedProposal);
```


## Company settings UI/API (encrypted BYOK + connectors)

Companies get a settings page where an owner/admin adds the AI and connectors they already use: company AI, Jira, Zoom, workflow webhook, calendar webhook, Slack, Asana, Trello, and a custom MCP server.

```bash
# Generate a 32-byte master key and put it only in your deployment secret manager.
node -e "import('./src/settings.js').then(m=>console.log(m.generateMasterKey()))"
SETTINGS_MASTER_KEY=<base64-32-byte-key> SETTINGS_ACTOR_ID=<operator-id> SETTINGS_ACTOR_ROLE=owner npm run settings
# open http://localhost:8787/settings
```

Security model:

- Secrets are encrypted at rest with AES-256-GCM, a random IV per secret, and tenant + connector + field as authenticated data.
- The API never returns a saved secret. The UI shows only `Configured`; leaving a secret blank keeps it, and only an explicit delete/null removes it.
- URLs must use HTTPS, except localhost for self-hosted Ollama/LM Studio. URLs containing embedded credentials are rejected.
- Roles: `owner`/`admin` can add, replace, test, and delete; `member` can view redacted settings and test; `viewer` can view redacted settings only.
- Production must resolve `{ id, role }` from the signed-in session/JWT in `resolveActor`. Never trust a role sent by the browser. The bundled server is single-tenant and fail-closed: it refuses to start without `SETTINGS_ACTOR_ID` and `SETTINGS_ACTOR_ROLE` set by the deployer.
- Test Connection runs server-side with the decrypted secret, a timeout, and no redirect following. It returns only ok/status/latency/message.
- Audit entries record actor, role, action, connector, time, and result, never secret values.
- `FileSettingsStorage` writes atomically with owner-only permissions for a single-node deployment. For multi-instance production, implement the same storage interface over your database/KMS; keep `SETTINGS_MASTER_KEY` in a secret manager/KMS, not in the database or repo.

API:

```text
GET    /api/tenants/:tenantId/settings
GET    /api/tenants/:tenantId/settings/:connectorId
PUT    /api/tenants/:tenantId/settings/:connectorId     { "values": { ... } }
POST   /api/tenants/:tenantId/settings/:connectorId/test
DELETE /api/tenants/:tenantId/settings/:connectorId
GET    /api/tenants/:tenantId/settings/audit
```

Programmatic use: `CompanySettingsService`, `createSettingsApi`, and `createSettingsServer` are exported from the package root and `./settings`. `resolvedConfig(tenantId, connectorId)` is server-only; never send its result to a browser or MCP tool caller.

## External AI API (BYOK, company AI)

Connect OpenAI, Azure/OpenAI-compatible gateways, Ollama/LM Studio, or any company endpoint exposing `/chat/completions`. The company supplies its own base URL, model, and key through its environment. No developer key is used.

```bash
cp .env.example .env
# AI_BASE_URL=https://company-ai.example/v1
# AI_MODEL=company-model
# AI_API_KEY=company-key-only
```

```js
import { ExternalAiConnector, aiConfigFromEnv } from "./src/index.js";
const ai = new ExternalAiConnector(aiConfigFromEnv());
const tasks = await ai.extractTasks(transcript, { meetingDate: "2026-12-24", participants: ["Ash", "Priya"] });
```

The key is sent only as an Authorization header to the configured company endpoint, never in prompts, payloads, logs, or storage. Local models can omit the key.

## Import into Jira / company workflow

```js
import { importTasks } from "./src/index.js";
await importTasks(live.readyTasks(), {
  target: "jira",
  config: { baseUrl: process.env.JIRA_BASE_URL, email: process.env.JIRA_EMAIL,
    apiToken: process.env.JIRA_API_TOKEN, projectKey: process.env.JIRA_PROJECT_KEY }
});
// or target: "asana" | "trello" | "slack" | "webhook" for custom company workflows
```

Bulk import returns per-task success/failure so one bad item does not lose the meeting.

## Who it is for

- Teams whose recurring meetings keep re-deciding the same things.
- Anyone building a Zoom app, meeting bot, or internal tool who needs the tracking logic without building it from scratch.
- Ops and project leads who want action items in the tracker the team already uses, not in another summary doc.

## What it does

1. **Capture.** `captureActionItem` requires a decision, an owner, and a valid due date. An item missing any of the 3 is rejected instead of being stored half-formed. Priority, tags, and a description are optional. The title defaults to the decision text.
2. **Parse.** `parseTranscript` pulls `ACTION:` lines out of transcript or chat text, in either format:
   - `ACTION: Ship the pricing page | owner: Ash | due: 2026-12-30 | decision: Launch v1 pricing`
   - `ACTION: Book the venue @Priya due:2027-01-15`
3. **Carry over.** `carryUnfinishedToNextMeeting` moves every open item from one meeting to the next. The original is marked `carried`, so nothing counts twice. The new item links back with `carriedFromId` and an incremented `carryCount`, so "carried 3x" is visible instead of embarrassing to discover later. Done and cancelled items stay behind. Due dates are preserved, so a late item stays visibly overdue. Calling it twice carries nothing the second time.
4. **Reminders.** `dueReminders` lists open items that are overdue or due within a window (24 hours by default). `planReminders` schedules future sends at offsets before the due date (48, 24, and 2 hours by default) and drops sends already in the past. Planning only: the host owns scheduling and sending.
5. **Export.** Payload builders return the exact JSON body each service expects:
   - `toJiraPayload(item, { projectKey })` for `POST /rest/api/3/issue`, with an ADF description. The assignee is set only when the host passes a resolved `assigneeAccountId`.
   - `toAsanaPayload(item, { workspaceGid, projectGid })` for `POST /tasks`.
   - `toTrelloPayload(item, { idList, idMembers })` for `POST /1/cards`.
   - `toSlackPayload(item, { channel })` and `toSlackDigestPayload(items, { channel, heading })` for `chat.postMessage`, Block Kit with a plain-text fallback.
   - `exportAll(item, config)` builds only the targets the config covers, so a Slack-only setup does not fail over a missing Jira project key.

Every payload carries the decision, owner, due date, priority, source meeting id, and a note when the item has been carried over before. No payload contains a key, token, or secret.

## Example

```js
import { FollowThroughStore, parseTranscript, dueReminders } from "./src/index.js";

const store = new FollowThroughStore();
store.addMeeting({ id: "zoom_1", title: "Weekly sync", seriesId: "weekly" });
store.addMeeting({ id: "zoom_2", title: "Weekly sync", seriesId: "weekly" });

for (const parsed of parseTranscript(transcriptText)) {
  store.captureActionItem({ meetingId: "zoom_1", ...parsed });
}

const { carried } = store.carryUnfinishedToNextMeeting({
  fromMeetingId: "zoom_1",
  toMeetingId: "zoom_2",
});

const nudges = dueReminders(store.listActionItems(), { now: new Date(), withinHours: 24 });
const summary = store.getSummary({ seriesId: "weekly" });
// { total, open, done, cancelled, carried, overdue, completionRate }
```

## Persistence

The store is in memory. `store.toJSON()` returns a plain snapshot and `FollowThroughStore.fromJSON(snapshot)` restores it, id sequence included. Where the snapshot lives (file, database, Zoom app storage) is the host's call.

## Layout

```
src/store.js       meetings, action items, carry-over, summary, snapshots
src/parse.js       ACTION line and transcript parsing
src/reminders.js   due-now checks and reminder planning
src/exporters.js   Jira, Asana, Trello, Slack payload builders
src/live.js        live caption analysis, candidate extraction, review queue
src/quality.js     caption confidence, corrections, fuzzy names/dates, diarization
src/ml.js          local ML action-vs-narration classifier (TF-IDF logistic)
src/ml-model.json  trained model weights (public QMSum, weak labels)
src/ai.js          BYOK external AI connector (OpenAI-compatible) + ML fallback
src/workflow.js    Jira/Asana/Trello/Slack/webhook import
src/followup.js    follow-up proposal, reviewer approval, Zoom/Jira/workflow commit
src/connectors.js  Jira, calendar, workflow, Zoom connector registry
src/mcp.js         MCP tools and JSON-RPC handler
bin/mcp-server.js  stdio MCP server
src/index.js       public exports
bin/settings-server.js  single-tenant settings server (fail-closed actor)
public/settings.html    company settings page
```

Requires Node 18 or later. Zero dependencies.

## Honest limits (what this is not, yet)

- Zoom Marketplace host app/panel packaging is separate; this core accepts live caption/transcript segments from that host.
- Workflow import is implemented; reminder delivery remains host-scheduled.
- No owner identity resolution across services (Jira accountId, Asana gid, Trello member id, Slack user id). The host passes those in.
- No recurring-meeting discovery. The host says which meeting is next.
- Caption quality handling reduces bad-caption damage; it cannot recover words the ASR never heard. Uncertain items wait for a human reviewer.
- Follow-up dates are proposals until reviewer approval; calendar availability/conflict checking is host/company workflow responsibility.

## Roadmap

1. Zoom host app: in-meeting panel to capture decision + owner + due date in 2 clicks.
2. Webhook receiver for meeting-ended events, auto carry-over for recurring series.
3. One-click send for the Slack digest, then Jira.
4. Completion-rate view per meeting series, so teams see whether follow-through is improving.

## Contributing

Issues and PRs welcome. The most useful feedback right now: how does your team track meeting action items today, and where does it break? If you build a host (Zoom app, bot, CLI) on top of this core, open an issue and it gets linked here.

If this saves your team one repeated meeting, a star helps other teams find it.

## License

MIT.
