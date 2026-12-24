import test from "node:test";
import assert from "node:assert/strict";
import { LiveMeetingAnalyzer, detectFollowUpIntent, stripTranscriptMarkers, assessTranscriptSegment } from "../src/index.js";
const participants = ["Project Manager","Industrial Designer","Marketing","User Interface"];
const now = new Date("2026-12-24T06:30:00Z");

test("discourse words are not owners", () => {
  const a = new LiveMeetingAnalyzer({ participants, now: () => now });
  a.ingest({ speaker: "Marketing", text: "Yeah, sure. Okay, cool. So, right.", at: now });
  assert.equal(a.candidates.length, 0);
});

test("gonna, role owners, joint owners, implicit due", () => {
  const a = new LiveMeetingAnalyzer({ participants, now: () => now });
  a.ingest({ speaker: "Project Manager", text: "Okay, so now we've got thirty minutes before our next meeting. In the meantime, the Industrial Designer over here is gonna work on the look and feel design,", at: now });
  a.ingest({ speaker: "Project Manager", text: "Um the User Interface Designer will work on the user interface design and the Marketing Expert is going to work on product evaluation. And as well as that, the two designers are going to work together on our prototype using modelling clay.", at: now });
  const actions = a.candidates.filter(c => c.type === "action");
  assert.equal(actions.length, 4);
  assert.deepEqual(actions.map(c => c.owner), ["Industrial Designer","User Interface","Marketing","Industrial Designer + User Interface"]);
  assert.ok(actions.every(c => c.due === "2026-12-24" && c.needsReview));
});

test("markers stripped, decisions separate with short titles", () => {
  assert.equal(stripTranscriptMarkers("Hello {vocalsound} world , again ."), "Hello world, again.");
  const a = new LiveMeetingAnalyzer({ participants, now: () => now });
  a.ingest({ speaker: "User Interface", text: "Okay, we decided to include voice recognition, so to have the standard buttons. {vocalsound}", at: now });
  a.ingest({ speaker: "Industrial Designer", text: "Okay, wood is out.", at: now });
  assert.deepEqual(a.decisions().map(c => c.title), ["Include voice recognition","No wood"]);
  assert.equal(a.readyTasks().length, 0);
});

test("relative next meeting timing, duration not parsed from it", () => {
  const intent = detectFollowUpIntent("We've got thirty minutes before our next meeting", { now });
  assert.equal(intent.startsAt, "2026-12-24T07:00:00.000Z");
  assert.equal(intent.durationMinutes, 30);
  assert.equal(detectFollowUpIntent("Next meeting in half an hour", { now }).startsAt, "2026-12-24T07:00:00.000Z");
});

test("absent ASR confidence labelled defaulted", () => {
  const q = assessTranscriptSegment({ speaker: "Ash", text: "Priya will ship it" }, { participants: ["Ash","Priya"] });
  assert.equal(q.confidenceSource, "defaulted");
});
