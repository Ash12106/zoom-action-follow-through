import { test } from "node:test";
import assert from "node:assert/strict";
import { FollowThroughStore, dueReminders, planReminders } from "../src/index.js";

function items() {
  const store = new FollowThroughStore();
  store.addMeeting({ id: "m1", title: "Sync" });
  const overdue = store.captureActionItem({ meetingId: "m1", decision: "Late task", owner: "Ash", due: "2026-12-27T10:00:00Z" });
  const soon = store.captureActionItem({ meetingId: "m1", decision: "Soon task", owner: "Priya", due: "2026-12-29T09:00:00Z" });
  const later = store.captureActionItem({ meetingId: "m1", decision: "Later task", owner: "Ash", due: "2027-01-10T09:00:00Z" });
  const done = store.captureActionItem({ meetingId: "m1", decision: "Done task", owner: "Ash", due: "2026-12-27T10:00:00Z" });
  store.completeActionItem(done.id);
  return { overdue, soon, later, all: store.listActionItems() };
}

test("dueReminders flags overdue and due-soon open items only", () => {
  const { overdue, soon, all } = items();
  const reminders = dueReminders(all, { now: "2026-12-28T10:00:00Z", withinHours: 24 });
  assert.deepEqual(
    reminders.map((r) => [r.actionItemId, r.kind]),
    [
      [overdue.id, "overdue"],
      [soon.id, "due_soon"],
    ],
  );
  assert.equal(reminders[0].hoursUntilDue, -24);
  assert.match(reminders[0].message, /Overdue since 2026-12-27/);
  assert.match(reminders[1].message, /owner: Priya/);
});

test("planReminders schedules offsets before due and drops past sends", () => {
  const { soon } = items();
  const planned = planReminders(soon, {
    offsetsHours: [48, 24, 2, 24],
    now: "2026-12-28T10:00:00Z",
  });
  // 48h and 24h before 2026-12-29T09:00Z are both past at now; the
  // duplicate 24h offset collapses, leaving only the 2h send.
  assert.deepEqual(
    planned.map((r) => [r.offsetHours, r.sendAt]),
    [[2, "2026-12-29T07:00:00.000Z"]],
  );
  const withPast = planReminders(soon, { offsetsHours: [48, 24, 2], now: "2026-12-28T10:00:00Z", includePast: true });
  assert.deepEqual(withPast.map((r) => r.offsetHours), [48, 24, 2]);
  assert.deepEqual(planReminders({ ...soon, status: "done" }), []);
});
