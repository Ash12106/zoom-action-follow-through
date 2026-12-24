import { test } from "node:test";
import assert from "node:assert/strict";
import { FollowThroughStore } from "../src/index.js";

function seededStore() {
  const store = new FollowThroughStore();
  store.addMeeting({ id: "m1", title: "Weekly sync", seriesId: "weekly", startsAt: "2026-12-21T10:00:00Z" });
  store.addMeeting({ id: "m2", title: "Weekly sync", seriesId: "weekly", startsAt: "2026-12-28T10:00:00Z" });
  return store;
}

test("capture requires decision, owner, and a valid due date", () => {
  const store = seededStore();
  assert.throws(
    () => store.captureActionItem({ meetingId: "m1", decision: "", owner: "Ash", due: "2026-12-30" }),
    /decision is required/,
  );
  assert.throws(
    () => store.captureActionItem({ meetingId: "m1", decision: "Ship it", owner: "  ", due: "2026-12-30" }),
    /owner is required/,
  );
  assert.throws(
    () => store.captureActionItem({ meetingId: "m1", decision: "Ship it", owner: "Ash", due: "next friday-ish" }),
    /due must be a valid date/,
  );
  assert.throws(
    () => store.captureActionItem({ meetingId: "nope", decision: "Ship it", owner: "Ash", due: "2026-12-30" }),
    /unknown meeting/,
  );
});

test("capture stores decision, owner, due, and defaults title to the decision", () => {
  const store = seededStore();
  const item = store.captureActionItem({
    meetingId: "m1",
    decision: "Launch v1 pricing",
    owner: { name: "Ash", email: "ash@example.com" },
    due: "2026-12-30",
    priority: "high",
    tags: ["pricing"],
    createdAt: "2026-12-21T10:30:00Z",
  });
  assert.equal(item.id, "ai_1");
  assert.equal(item.title, "Launch v1 pricing");
  assert.equal(item.owner.name, "Ash");
  assert.equal(item.due, "2026-12-30T00:00:00.000Z");
  assert.equal(item.status, "open");
  assert.equal(item.seriesId, "weekly");
  assert.equal(item.carryCount, 0);
});

test("carry moves only unfinished items, links them, and is idempotent", () => {
  const store = seededStore();
  const open = store.captureActionItem({ meetingId: "m1", decision: "Open one", owner: "Ash", due: "2026-12-25" });
  const done = store.captureActionItem({ meetingId: "m1", decision: "Done one", owner: "Ash", due: "2026-12-25" });
  const cancelled = store.captureActionItem({ meetingId: "m1", decision: "Dropped one", owner: "Ash", due: "2026-12-25" });
  store.completeActionItem(done.id, { completedAt: "2026-12-24T09:00:00Z" });
  store.cancelActionItem(cancelled.id, { reason: "no longer needed" });

  const { carried, skipped } = store.carryUnfinishedToNextMeeting({
    fromMeetingId: "m1",
    toMeetingId: "m2",
    at: "2026-12-28T10:00:00Z",
  });

  assert.equal(carried.length, 1);
  assert.equal(skipped.length, 2);
  assert.equal(carried[0].meetingId, "m2");
  assert.equal(carried[0].status, "open");
  assert.equal(carried[0].carriedFromId, open.id);
  assert.equal(carried[0].carryCount, 1);
  assert.equal(carried[0].due, open.due, "due date is preserved, not extended");
  assert.equal(store.getActionItem(open.id).status, "carried");
  assert.equal(store.listActionItems({ status: "open" }).length, 1, "no double counting");

  const again = store.carryUnfinishedToNextMeeting({ fromMeetingId: "m1", toMeetingId: "m2" });
  assert.equal(again.carried.length, 0);
});

test("complete and cancel reject non-open items; carried items cannot reopen", () => {
  const store = seededStore();
  const item = store.captureActionItem({ meetingId: "m1", decision: "X", owner: "Ash", due: "2026-12-30" });
  store.completeActionItem(item.id);
  assert.throws(() => store.completeActionItem(item.id), /status is done/);
  store.reopenActionItem(item.id);
  assert.equal(store.getActionItem(item.id).status, "open");

  store.carryUnfinishedToNextMeeting({ fromMeetingId: "m1", toMeetingId: "m2" });
  assert.throws(() => store.reopenActionItem(item.id), /carried to a later meeting/);
});

test("summary counts overdue and completion rate without carried inflation", () => {
  const store = seededStore();
  const late = store.captureActionItem({ meetingId: "m1", decision: "Late", owner: "Ash", due: "2026-12-20" });
  const done = store.captureActionItem({ meetingId: "m1", decision: "Done", owner: "Ash", due: "2026-12-20" });
  store.completeActionItem(done.id);
  store.carryUnfinishedToNextMeeting({ fromMeetingId: "m1", toMeetingId: "m2" });

  const summary = store.getSummary({ now: "2026-12-28T10:00:00Z", seriesId: "weekly" });
  assert.deepEqual(
    { open: summary.open, done: summary.done, carried: summary.carried, overdue: summary.overdue },
    { open: 1, done: 1, carried: 1, overdue: 1 },
  );
  assert.equal(summary.completionRate, 0.5);
  assert.equal(store.overdueItems({ now: "2026-12-28T10:00:00Z" })[0].carriedFromId, late.id);
});

test("snapshot round-trips through JSON and keeps the id sequence", () => {
  const store = seededStore();
  store.captureActionItem({ meetingId: "m1", decision: "One", owner: "Ash", due: "2026-12-30" });
  const restored = FollowThroughStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
  assert.equal(restored.listMeetings().length, 2);
  const next = restored.captureActionItem({ meetingId: "m2", decision: "Two", owner: "Ash", due: "2027-01-05" });
  assert.equal(next.id, "ai_2");
  assert.throws(() => FollowThroughStore.fromJSON({ version: 99 }), /unsupported snapshot/);
});
