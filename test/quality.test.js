import test from "node:test";
import assert from "node:assert/strict";
import {
  applyCorrections,
  assessSpeaker,
  assessTranscriptSegment,
  cleanTranscriptSegments,
  ExternalAiConnector,
  LiveMeetingAnalyzer,
  matchParticipantName,
  McpServer,
  resolveFuzzyDue,
  scoreCaptionConfidence,
} from "../src/index.js";

const NOW = "2026-12-24T10:00:00Z"; // Thursday

test("corrections dictionary fixes known mishearings and company terms", () => {
  const { text, correctionsApplied } = applyCorrections(
    "Preeya will update the jeera board for Ahoyaa by tomorow",
    { Ahoyaa: "Ahoya" },
  );
  assert.equal(text, "Preeya will update the Jira board for Ahoya by tomorrow");
  assert.equal(correctionsApplied.length, 3);
});

test("caption confidence drops for inaudible, interim, and low word scores", () => {
  const bad = scoreCaptionConfidence({ text: "ship it [inaudible]", confidence: 0.95 });
  assert.ok(bad.confidence <= 0.45);
  assert.match(bad.reasons.join(" "), /inaudible/);
  const interim = scoreCaptionConfidence({ text: "Priya will ship", isFinal: false });
  assert.ok(interim.confidence <= 0.6);
  const words = scoreCaptionConfidence({
    text: "Priya will ship",
    words: [{ word: "Priya", confidence: 0.4 }, { word: "ship", confidence: 0.95 }],
  });
  assert.ok(words.confidence < 0.75);
  const pct = scoreCaptionConfidence({ text: "Priya will ship", confidence: 92 });
  assert.equal(pct.confidence, 0.92);
});

test("fuzzy name matching corrects misheard participant, flags ambiguity", () => {
  const matched = matchParticipantName("Preeya", ["Priya", "Ash"]);
  assert.equal(matched.match, "Priya");
  assert.ok(matched.confidence >= 0.72 && matched.confidence < 1);
  const ambiguous = matchParticipantName("Ann", ["Anna", "Anne"]);
  assert.equal(ambiguous.match, null);
  assert.equal(ambiguous.ambiguous, true);
  const exact = matchParticipantName("Priya", ["Priya", "Ash"]);
  assert.equal(exact.confidence, 1);
});

test("fuzzy dates interpret misheard weekdays and homophone numbers with review", () => {
  const friday = resolveFuzzyDue("ship by frieday", NOW);
  assert.equal(friday.due, "2026-12-25");
  assert.equal(friday.interpretedAs, "friday");
  assert.equal(friday.needsReview, true);
  const exact = resolveFuzzyDue("ship by friday", NOW);
  assert.equal(exact.due, "2026-12-25");
  assert.equal(exact.needsReview, false);
  const homophone = resolveFuzzyDue("ship in too days", NOW);
  assert.equal(homophone.due, "2026-12-26");
  assert.equal(homophone.needsReview, true);
  const vague = resolveFuzzyDue("ship next week", NOW);
  assert.equal(vague.needsReview, true);
  assert.equal(resolveFuzzyDue("no date here", NOW).due, null);
});

test("speaker diarization uncertainty: unknown, ambiguous, overlap", () => {
  const unknown = assessSpeaker({ speaker: "Speaker 2", speakerConfidence: 0.9 });
  assert.equal(unknown.speaker, null);
  assert.equal(unknown.needsReview, true);
  const ambiguous = assessSpeaker({
    speakerAlternatives: [
      { speaker: "Priya", confidence: 0.55 },
      { speaker: "Ash", confidence: 0.5 },
    ],
  });
  assert.equal(ambiguous.needsReview, true);
  assert.match(ambiguous.reasons.join(" "), /ambiguous/);
  const overlap = assessSpeaker({ speaker: "Priya", speakerConfidence: 0.95, overlappingSpeech: true });
  assert.ok(overlap.confidence <= 0.55);
  const clear = assessSpeaker({ speaker: "Priya", speakerConfidence: 0.95 }, ["Priya", "Ash"]);
  assert.equal(clear.needsReview, false);
});

test("assessTranscriptSegment combines quality into needs-review with reasons", () => {
  const q = assessTranscriptSegment(
    { speaker: "Speaker 1", speakerConfidence: 0.5, text: "Preeya will ship jeera by frieday [inaudible]", confidence: 0.55, at: NOW },
    { participants: ["Priya", "Ash"] },
  );
  assert.equal(q.quality, "low");
  assert.equal(q.needsReview, true);
  assert.match(q.cleanedText, /Jira/);
  assert.ok(q.reviewReasons.length >= 3);
  const clean = assessTranscriptSegment(
    { speaker: "Ash", speakerConfidence: 0.95, text: "Priya will ship by tomorrow", confidence: 0.95, at: NOW },
    { participants: ["Priya", "Ash"] },
  );
  assert.equal(clean.needsReview, false);
  assert.ok(clean.confidence.overall >= 0.85);
});

test("live analyzer: clean caption is ready, bad caption goes to review not ready", () => {
  const live = new LiveMeetingAnalyzer({ meetingId: "z", participants: ["Priya", "Ash"] });
  live.ingest({ speaker: "Ash", speakerConfidence: 0.95, confidence: 0.95, text: "Priya will ship pricing by tomorrow", at: NOW });
  live.ingest({ speaker: "Speaker 1", speakerConfidence: 0.5, confidence: 0.5, text: "Preeya will ship jeera board by frieday", at: NOW });
  assert.equal(live.readyTasks().length, 1);
  assert.equal(live.readyTasks()[0].owner, "Priya");
  const review = live.needsReview();
  assert.equal(review.length, 1);
  assert.equal(review[0].owner, "Priya"); // fuzzy-corrected, but held for review
  assert.equal(review[0].due, "2026-12-25");
  assert.ok(review[0].reviewReasons.length >= 2);
  assert.equal(live.summary().lowQualitySegments, 1);
  assert.ok(live.summary().correctionsApplied >= 1);
});

test("unknown speaker self-commitment cannot become a ready task", () => {
  const live = new LiveMeetingAnalyzer({ participants: ["Priya", "Ash"] });
  live.ingest({ speaker: "Speaker 2", text: "I will send the recap by tomorrow", at: NOW });
  assert.equal(live.readyTasks().length, 0);
  assert.equal(live.needsReview()[0].owner, null);
});

test("cleanTranscriptSegments batch summary", () => {
  const { segments, summary } = cleanTranscriptSegments([
    { speaker: "Ash", speakerConfidence: 0.95, confidence: 0.95, text: "Priya will ship by tomorrow", at: NOW },
    { speaker: "Speaker 1", text: "uh ship jeera [inaudible]", confidence: 0.4, at: NOW },
  ], { participants: ["Priya", "Ash"] });
  assert.equal(summary.total, 2);
  assert.equal(summary.needsReview, 1);
  assert.match(segments[1].text, /Jira/);
});

test("BYOK AI cleanup uses company key only in header and flags uncertainty", async () => {
  let seen;
  const ai = new ExternalAiConnector(
    { baseUrl: "https://ai.company.example/v1", apiKey: "company-secret", model: "company-model" },
    async (url, opts) => {
      seen = { url, opts };
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                segments: [
                  { index: 0, speaker: "Ash", text: "Priya will ship the Jira board by Friday", confidence: 0.82, corrections: [{ from: "jeera", to: "Jira" }], needsReview: true, reviewReasons: ["date heard as frieday"] },
                  { index: 1, speaker: null, text: "[inaudible]", confidence: 0.3, corrections: [], needsReview: true, reviewReasons: ["unclear audio"] },
                ],
              }),
            },
          }],
        }),
      };
    },
  );
  const cleaned = await ai.cleanupTranscript(
    [
      { speaker: "Ash", text: "Preeya will ship jeera board by frieday" },
      { speaker: "Speaker 1", text: "[inaudible]" },
    ],
    { participants: ["Priya", "Ash"], corrections: { jeera: "Jira" } },
  );
  assert.equal(cleaned.length, 2);
  assert.match(cleaned[0].text, /Jira/);
  assert.equal(cleaned[0].needsReview, true);
  assert.equal(cleaned[1].needsReview, true);
  assert.equal(seen.opts.headers.authorization, "Bearer company-secret");
  assert.ok(!seen.opts.body.includes("company-secret"));
  assert.match(seen.opts.body, /never invent/);
});

test("MCP clean_transcript and analyze quality flow", async () => {
  const server = new McpServer({ env: {} });
  const cleaned = await server.callTool("clean_transcript", {
    participants: ["Priya", "Ash"],
    segments: [{ speaker: "Speaker 1", text: "Preeya ship jeera by frieday", confidence: 0.5, at: NOW }],
  });
  assert.equal(cleaned.summary.needsReview, 1);
  const analyzed = await server.callTool("analyze_live_meeting", {
    participants: ["Priya", "Ash"],
    segments: [
      { speaker: "Ash", speakerConfidence: 0.95, confidence: 0.95, text: "Priya will ship pricing by tomorrow", at: NOW },
      { speaker: "Speaker 1", confidence: 0.5, text: "Preeya will ship jeera by frieday", at: NOW },
    ],
  });
  assert.equal(analyzed.readyTasks.length, 1);
  assert.equal(analyzed.needsReview.length, 1);
  assert.equal(analyzed.transcript.length, 2);
});
