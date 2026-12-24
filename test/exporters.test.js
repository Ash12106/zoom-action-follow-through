import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FollowThroughStore,
  toJiraPayload,
  toAsanaPayload,
  toTrelloPayload,
  toSlackPayload,
  toSlackDigestPayload,
  exportAll,
} from "../src/index.js";

function sampleItem() {
  const store = new FollowThroughStore();
  store.addMeeting({ id: "m1", title: "Sync" });
  store.addMeeting({ id: "m2", title: "Sync" });
  store.captureActionItem({
    meetingId: "m1",
    decision: "Launch v1 pricing",
    title: "Ship pricing page",
    owner: { name: "Ash", email: "ash@example.com" },
    due: "2026-12-30T17:00:00Z",
    priority: "high",
    tags: ["pricing"],
  });
  const { carried } = store.carryUnfinishedToNextMeeting({ fromMeetingId: "m1", toMeetingId: "m2" });
  return carried[0];
}

const SECRET_PATTERN = /api[_-]?key|token|secret|password|authorization/i;

test("jira payload has project, summary, due date, ADF description, no secrets", () => {
  const payload = toJiraPayload(sampleItem(), { projectKey: "OPS" });
  assert.equal(payload.fields.project.key, "OPS");
  assert.equal(payload.fields.summary, "Ship pricing page");
  assert.equal(payload.fields.duedate, "2026-12-30");
  assert.equal(payload.fields.description.type, "doc");
  assert.ok(!("assignee" in payload.fields), "assignee omitted until host resolves accountId");
  assert.deepEqual(payload.fields.labels, ["zoom-action-item", "pricing"]);
  assert.doesNotMatch(JSON.stringify(payload), SECRET_PATTERN);
  assert.throws(() => toJiraPayload(sampleItem(), {}), /projectKey is required/);
});

test("asana payload wraps fields in data with due_on", () => {
  const payload = toAsanaPayload(sampleItem(), { workspaceGid: "ws_1", projectGid: "p_1" });
  assert.equal(payload.data.name, "Ship pricing page");
  assert.equal(payload.data.due_on, "2026-12-30");
  assert.equal(payload.data.workspace, "ws_1");
  assert.deepEqual(payload.data.projects, ["p_1"]);
  assert.match(payload.data.notes, /Carried over from 1 earlier meeting/);
  assert.doesNotMatch(JSON.stringify(payload), SECRET_PATTERN);
});

test("trello payload targets a list with ISO due", () => {
  const payload = toTrelloPayload(sampleItem(), { idList: "list_1", idMembers: ["mem_1"] });
  assert.equal(payload.idList, "list_1");
  assert.equal(payload.due, "2026-12-30T17:00:00.000Z");
  assert.deepEqual(payload.idMembers, ["mem_1"]);
  assert.doesNotMatch(JSON.stringify(payload), SECRET_PATTERN);
  assert.throws(() => toTrelloPayload(sampleItem(), {}), /idList is required/);
});

test("slack payload is Block Kit with a text fallback; digest lists items", () => {
  const item = sampleItem();
  const payload = toSlackPayload(item, { channel: "#ops" });
  assert.equal(payload.channel, "#ops");
  assert.match(payload.text, /Ship pricing page/);
  assert.equal(payload.blocks[0].type, "header");
  assert.match(JSON.stringify(payload.blocks), /carried 1x/);
  assert.doesNotMatch(JSON.stringify(payload), SECRET_PATTERN);

  const digest = toSlackDigestPayload([item], { channel: "#ops", heading: "Carried into this week" });
  assert.match(digest.text, /1 item/);
  assert.match(digest.blocks[1].text.text, /Ash, due 2026-12-30/);
  assert.match(toSlackDigestPayload([], { channel: "#ops" }).blocks[1].text.text, /Nothing open/);
});

test("exportAll includes only configured targets", () => {
  const item = sampleItem();
  assert.deepEqual(Object.keys(exportAll(item, { slack: { channel: "#ops" } })), ["slack"]);
  assert.deepEqual(
    Object.keys(
      exportAll(item, {
        jira: { projectKey: "OPS" },
        asana: { workspaceGid: "ws_1" },
        trello: { idList: "list_1" },
        slack: { channel: "#ops" },
      }),
    ),
    ["jira", "asana", "trello", "slack"],
  );
  assert.deepEqual(exportAll(item, {}), {});
});
