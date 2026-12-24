import {
  LiveMeetingAnalyzer,
  proposeFollowUpFromLive,
  editFollowUpProposal,
  reviewFollowUpProposal,
} from "../src/index.js";

const now = new Date("2026-12-24T10:00:00Z");
const live = new LiveMeetingAnalyzer({
  meetingId: "zoom_live",
  onCandidate: (candidate) => console.log("Candidate:", candidate),
});
live.ingestMany([
  { speaker: "Ash", text: "Priya will ship the pricing page by tomorrow", at: now },
  { speaker: "Priya", text: "I will send the recap by Friday", at: now },
  { speaker: "Ash", text: "Let's schedule a follow-up meeting next week at 3pm for 45 minutes", at: now },
]);
console.log(live.summary(), live.readyTasks());

let proposal = proposeFollowUpFromLive(live, { title: "Launch sync", now });
console.log("Follow-up proposal:", proposal);
proposal = editFollowUpProposal(
  proposal,
  { startsAt: "2027-01-05T15:00:00Z", durationMinutes: 45 },
  { reviewer: "Ash", at: now, note: "After pricing release" },
);
proposal = reviewFollowUpProposal(proposal, { decision: "approve", reviewer: "Ash", at: now });
console.log("Reviewer approved; ready to commit meeting + tasks to Jira/workflow:", proposal);
