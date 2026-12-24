import { readFileSync, writeFileSync } from "node:fs";
import {
  LiveMeetingAnalyzer,
  cleanTranscriptSegments,
  proposeFollowUpFromLive,
} from "../../src/index.js";

const MEETING_INDEX = 13;
const now = new Date("2026-12-24T06:30:00Z");
const rows = readFileSync(new URL("./qmsum-val.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const meeting = rows[MEETING_INDEX];
const turns = meeting.meeting_transcripts.map((turn) => ({
  speaker: turn.speaker,
  text: turn.content,
  at: now,
}));
const participants = [...new Set(turns.map((turn) => turn.speaker))];

function captionLikeSegments(sourceTurns) {
  const segments = [];
  for (const turn of sourceTurns) {
    const withoutAnnotations = turn.text.replace(/\{[^}]+\}/g, " ");
    const sentences = withoutAnnotations
      .split(/(?<=[.!?])\s+/)
      .map((sentence) => sentence.replace(/\s+([,.!?])/g, "$1").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    for (const text of sentences) segments.push({ speaker: turn.speaker, text, at: now });
  }
  return segments;
}

function run(label, segments) {
  const live = new LiveMeetingAnalyzer({
    meetingId: `qmsum-val-${MEETING_INDEX}`,
    participants,
    now: () => now,
  });
  live.ingestMany(segments);
  const quality = cleanTranscriptSegments(segments, { participants, now });
  const followUp = proposeFollowUpFromLive(live, {
    title: "QMSum product meeting (technical design)",
    now,
    timezone: "Asia/Kolkata",
    participants,
  });
  return {
    label,
    inputSegments: segments.length,
    summary: live.summary(),
    qualitySummary: quality.summary,
    qualityDistribution: {
      high: quality.segments.filter((s) => s.quality.quality === "high").length,
      medium: quality.segments.filter((s) => s.quality.quality === "medium").length,
      low: quality.segments.filter((s) => s.quality.quality === "low").length,
      averageOverallConfidence:
        Math.round(
          (quality.segments.reduce((sum, s) => sum + s.quality.confidence.overall, 0) /
            quality.segments.length) *
            1000,
        ) / 1000,
    },
    readyTasks: live.readyTasks(),
    needsReview: live.needsReview(),
    candidates: live.candidates,
    followUp,
  };
}

const captionSegments = captionLikeSegments(turns);
const result = {
  source: {
    dataset: "QMSum validation split, meeting index 13 (AMI product meeting)",
    download: "https://huggingface.co/datasets/NouFay/QMSum/resolve/main/val.jsonl",
    upstream: "https://github.com/Yale-LILY/QMSum",
    topics: meeting.topic_list.map((topic) => topic.topic),
    generalSummary: meeting.general_query_list[0].answer,
    turns: turns.length,
    participants,
    analysedAt: now.toISOString(),
  },
  rawTurns: run("raw transcript turns", turns),
  captionLike: run("sentence-split caption-like segments, annotation markers removed", captionSegments),
};

writeFileSync(
  new URL("./qmsum-meeting-13-transcript.txt", import.meta.url),
  turns.map((turn) => `${turn.speaker}: ${turn.text}`).join("\n") + "\n",
);
writeFileSync(new URL("./analysis.json", import.meta.url), JSON.stringify(result, null, 2) + "\n");

for (const runResult of [result.rawTurns, result.captionLike]) {
  console.log(`\n=== ${runResult.label} ===`);
  console.log("summary", runResult.summary);
  console.log("quality", runResult.qualitySummary, runResult.qualityDistribution);
  console.log("ready", runResult.readyTasks.length);
  for (const candidate of runResult.candidates) {
    console.log(
      `- [${candidate.type}] owner=${candidate.owner} due=${candidate.due} confidence=${candidate.confidence} review=${candidate.needsReview} title=${candidate.title} reasons=${candidate.reviewReasons.join("; ")}`,
    );
  }
  console.log("followUp", {
    startsAt: runResult.followUp.startsAt,
    durationMinutes: runResult.followUp.durationMinutes,
    confidence: runResult.followUp.confidence,
    reason: runResult.followUp.reason,
    sourceText: runResult.followUp.sourceText,
    attendees: runResult.followUp.attendees,
    agenda: runResult.followUp.agenda,
    tasks: runResult.followUp.tasks,
  });
}
