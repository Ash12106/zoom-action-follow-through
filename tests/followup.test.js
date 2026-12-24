import assert from "node:assert/strict";
import test from "node:test";
import { reviewFollowUpProposal } from "../src/followup.js";

const at = new Date("2026-01-01T12:00:00.000Z");

function proposal(overrides = {}) {
  return {
    status: "pending_review",
    title: "Follow-up: planning",
    startsAt: "2026-01-08T12:00:00.000Z",
    attendees: ["Ash"],
    tasks: [{ title: "Send the plan", owner: "Ash", due: "2026-01-07" }],
    audit: [],
    ...overrides,
  };
}

test("approval rejects a task without an owner or due date without mutating the proposal", () => {
  for (const task of [
    { title: "Send the plan", owner: null, due: "2026-01-07" },
    { title: "Send the plan", owner: "Ash", due: null },
  ]) {
    const original = proposal({ tasks: [task] });

    assert.throws(
      () => reviewFollowUpProposal(original, { decision: "approve", reviewer: "reviewer", at }),
      /every task needs an owner and due date/,
    );
    assert.equal(original.status, "pending_review");
    assert.deepEqual(original.audit, []);
  }
});

test("approval rejects a follow-up that is not in the future", () => {
  const original = proposal({ startsAt: at.toISOString() });

  assert.throws(
    () => reviewFollowUpProposal(original, { decision: "approve", reviewer: "reviewer", at }),
    /follow-up must start in the future/,
  );
  assert.equal(original.status, "pending_review");
});

test("approval accepts a future follow-up with attendees and complete tasks", () => {
  const approved = reviewFollowUpProposal(proposal(), {
    decision: "approve",
    reviewer: "reviewer",
    at,
  });

  assert.equal(approved.status, "approved");
  assert.equal(approved.reviewer, "reviewer");
  assert.equal(approved.audit.at(-1).action, "approved");
});
