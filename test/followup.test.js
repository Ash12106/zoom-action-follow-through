import test from "node:test";
import assert from "node:assert/strict";
import {
  LiveMeetingAnalyzer,
  commitApprovedFollowUp,
  detectFollowUpIntent,
  editFollowUpProposal,
  proposeFollowUp,
  proposeFollowUpFromLive,
  reviewFollowUpProposal,
  toICS,
  toZoomMeetingPayload,
} from "../src/index.js";

const now = new Date("2026-12-24T10:00:00Z");
const tasks = [{ title: "Ship pricing", owner: "Priya", due: "2026-12-30" }];

test("detects explicit follow-up date, time, and duration", () => {
  const intent = detectFollowUpIntent("Let's schedule a follow-up meeting on Friday at 3pm for 45 minutes", { now });
  assert.equal(intent.startsAt, "2026-12-25T15:00:00.000Z");
  assert.equal(intent.durationMinutes, 45);
  assert.equal(intent.explicitDate, true);
});

test("proposes follow-up from live meeting with agenda and attendees", () => {
  const live = new LiveMeetingAnalyzer({ meetingId: "zoom_1" });
  live.ingest({ speaker: "Ash", text: "Priya will ship pricing by 2026-12-30", at: now });
  live.ingest({ speaker: "Priya", text: "We should meet again next week", at: now });
  const proposal = proposeFollowUpFromLive(live, { title: "Launch sync", now });
  assert.equal(proposal.status, "pending_review");
  assert.equal(proposal.startsAt, "2026-12-31T10:00:00.000Z");
  assert.deepEqual(proposal.attendees, ["Ash", "Priya"]);
  assert.match(proposal.agenda[0], /Ship pricing/);
});

test("without a stated date, proposal follows latest task due date", () => {
  const proposal = proposeFollowUp({ meeting: { id: "z1", title: "Sync" }, tasks, participants: ["Ash"], now });
  assert.equal(proposal.startsAt, "2026-12-31T10:00:00.000Z");
  assert.match(proposal.reason, /latest task due date/);
});

test("reviewer can edit date and tasks, then approve with audit trail", () => {
  const proposal = proposeFollowUp({ tasks, participants: ["Ash"], now });
  const edited = editFollowUpProposal(proposal, {
    startsAt: "2027-01-05T15:00:00Z",
    durationMinutes: 60,
    attendees: ["Ash", "Priya"],
  }, { reviewer: "Ash", at: now, note: "Moved after release" });
  assert.equal(edited.endsAt, "2027-01-05T16:00:00.000Z");
  assert.equal(edited.status, "pending_review");
  const approved = reviewFollowUpProposal(edited, { decision: "approve", reviewer: "Ash", at: now });
  assert.equal(approved.status, "approved");
  assert.deepEqual(approved.audit.map((entry) => entry.action), ["proposed", "edited", "approved"]);
});

test("approval blocks incomplete tasks and unapproved commit", async () => {
  const proposal = proposeFollowUp({ tasks: [{ title: "Ship", owner: "Priya" }], participants: ["Ash"], now });
  assert.throws(
    () => reviewFollowUpProposal(proposal, { decision: "approve", reviewer: "Ash", at: now }),
    /owner and due date/,
  );
  await assert.rejects(() => commitApprovedFollowUp(proposal, { target: "webhook", config: { url: "https://co.example/hook" } }), /approved/);
});

test("approved proposal commits meeting and tasks to Jira without leaking token", async () => {
  const proposal = reviewFollowUpProposal(
    proposeFollowUp({ meeting: { id: "zoom_1", title: "Launch" }, tasks, participants: ["Ash"], now }),
    { decision: "approve", reviewer: "Ash", at: now },
  );
  const calls = [];
  const committed = await commitApprovedFollowUp(proposal, {
    target: "jira",
    config: { baseUrl: "https://co.atlassian.net", email: "a@co.com", apiToken: "company-token", projectKey: "OPS" },
    fetchImpl: async (url, options) => {
      calls.push({ url, options, body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ key: `OPS-${calls.length}` }) };
    },
    at: now,
  });
  assert.equal(committed.status, "committed");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.fields.summary, "Follow-up: Launch");
  assert.equal(calls[0].body.fields.duedate, "2026-12-31");
  assert.equal(calls[1].body.fields.summary, "Ship pricing");
  assert.ok(!JSON.stringify(calls.map((call) => call.body)).includes("company-token"));
});

test("approved proposal can create Zoom meeting and send company workflow webhook", async () => {
  const proposal = reviewFollowUpProposal(
    proposeFollowUp({ tasks, participants: ["Ash"], now }),
    { decision: "approve", reviewer: "Ash", at: now },
  );
  let webhook;
  const committed = await commitApprovedFollowUp(proposal, {
    target: "webhook",
    config: { url: "https://co.example/workflow" },
    createZoomMeeting: async (payload) => {
      assert.equal(payload.type, 2);
      return { join_url: "https://zoom.us/j/example" };
    },
    fetchImpl: async (url, options) => {
      webhook = JSON.parse(options.body);
      return { ok: true, json: async () => ({ ok: true }) };
    },
    at: now,
  });
  assert.equal(webhook.event, "meeting.follow_up.approved");
  assert.equal(webhook.meeting.zoomJoinUrl, "https://zoom.us/j/example");
  assert.equal(webhook.tasks[0].due, "2026-12-30");
  assert.equal(committed.committed.zoomJoinUrl, "https://zoom.us/j/example");
});

test("Zoom and ICS payloads carry approved dates", () => {
  const proposal = proposeFollowUp({ tasks, participants: ["Ash"], now });
  assert.equal(toZoomMeetingPayload(proposal).start_time, proposal.startsAt);
  assert.match(toICS(proposal), /DTSTART:20261231T100000Z/);
});
