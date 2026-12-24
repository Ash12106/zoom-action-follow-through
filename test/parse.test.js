import { test } from "node:test";
import assert from "node:assert/strict";
import { parseActionLine, parseTranscript, FollowThroughStore } from "../src/index.js";

test("parses the pipe format with decision, owner, and due", () => {
  const parsed = parseActionLine(
    "ACTION: Ship the pricing page | owner: Ash | due: 2026-12-30 | decision: Launch v1 pricing",
  );
  assert.deepEqual(parsed, {
    title: "Ship the pricing page",
    decision: "Launch v1 pricing",
    owner: "Ash",
    due: "2026-12-30",
  });
});

test("parses @owner and inline due shorthand", () => {
  const parsed = parseActionLine("ACTION: Book the venue @Priya due:2027-01-15");
  assert.equal(parsed.title, "Book the venue");
  assert.equal(parsed.owner, "Priya");
  assert.equal(parsed.due, "2027-01-15");
  assert.equal(parsed.decision, "Book the venue");
});

test("non-action lines return null and transcripts keep only ACTION lines", () => {
  assert.equal(parseActionLine("We talked about pricing for a while"), null);
  const parsed = parseTranscript(
    ["Intro chatter", "ACTION: One @Ash due:2026-12-30", "more talk", "ACTION: Two @Priya due:2026-12-31"].join("\n"),
  );
  assert.equal(parsed.length, 2);
});

test("a parsed line feeds captureActionItem; a missing owner is rejected there", () => {
  const store = new FollowThroughStore();
  store.addMeeting({ id: "m1", title: "Sync" });
  const good = parseActionLine("ACTION: Ship it @Ash due:2026-12-30");
  const item = store.captureActionItem({ meetingId: "m1", ...good });
  assert.equal(item.owner.name, "Ash");

  const incomplete = parseActionLine("ACTION: Orphan task due:2026-12-30");
  assert.equal(incomplete.owner, null);
  assert.throws(
    () => store.captureActionItem({ meetingId: "m1", ...incomplete }),
    /owner is required/,
  );
});
