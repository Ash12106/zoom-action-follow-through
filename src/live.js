import { assessTranscriptSegment, matchParticipantName, resolveFuzzyDue } from "./quality.js";
const DAY = 86400000;
export function resolveDue(text, now = new Date()) {
  const s = String(text).toLowerCase(); const d = new Date(now);
  const iso = s.match(/\b(20\d\d-\d\d-\d\d)\b/); if (iso) return iso[1];
  if (/\btoday\b/.test(s)) return d.toISOString().slice(0, 10);
  if (/\btomorrow\b/.test(s)) return new Date(d.getTime() + DAY).toISOString().slice(0, 10);
  const inDays = s.match(/\bin (\d+) days?\b/);
  if (inDays) return new Date(d.getTime() + Number(inDays[1]) * DAY).toISOString().slice(0, 10);
  const days = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
  const m = s.match(/\b(?:by|on|before) (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (m) { let delta = (days[m[1]] - d.getUTCDay() + 7) % 7; if (delta === 0) delta = 7; return new Date(d.getTime() + delta * DAY).toISOString().slice(0, 10); }
  return null;
}
export function extractFromUtterance({ speaker, text, at = new Date(), participants = [], quality = null } = {}) {
  if (!text) return null;
  const clean = String(text).trim();
  const decision = /\b(we decided|decision:|agreed to|we will go with)\b/i.test(clean);
  const self = clean.match(/^I(?:'ll| will)\s+(.+)$/i);
  const action = self || clean.match(/^([A-Z][\w.-]*(?: [A-Z][\w.-]*)?)(?:,| will| please| needs? to| should)\s+(.+)$/);
  if (!action && !decision) return null;
  let owner = speaker || null; let task = clean;
  const reviewReasons = [...(quality?.reviewReasons || [])];
  if (action) {
    if (self) {
      owner = speaker; task = action[1];
      if (!speaker) reviewReasons.push("self-commitment heard but speaker is unknown, owner cannot be assigned");
    } else {
      owner = action[1]; task = action[2];
      if (participants.length) {
        const matched = matchParticipantName(owner, participants);
        if (matched.match && matched.confidence < 1) {
          reviewReasons.push(`owner heard as "${owner}", matched to participant "${matched.match}"`);
          owner = matched.match;
        } else if (matched.ambiguous) {
          reviewReasons.push(`owner "${owner}" could match more than one participant`);
          owner = null;
        } else if (!matched.match && matched.alternatives.length) {
          reviewReasons.push(`owner "${owner}" does not clearly match a participant`);
        }
      }
    }
  }
  const fuzzyDue = quality?.dueCandidate || resolveFuzzyDue(clean, at);
  const due = resolveDue(clean, at) || fuzzyDue.due;
  if (fuzzyDue.needsReview && !reviewReasons.some((r) => r.includes("due date"))) {
    reviewReasons.push(`due date heard as "${fuzzyDue.matched}" needs confirmation`);
  }
  task = task.replace(/\b(by|on|before) (today|tomorrow|tomorow|sunday|monday|tuesday|wednesday|thursday|friday|saturday|20\d\d-\d\d-\d\d).*$/i, "").replace(/[.!]+$/, "").trim();
  task = task.charAt(0).toUpperCase() + task.slice(1);
  const baseConfidence = action ? 0.75 : 0.65;
  const confidence = quality ? Math.round(baseConfidence * quality.confidence.overall * 100) / 100 : baseConfidence;
  if (!owner) reviewReasons.push("owner is missing or uncertain");
  if (!due) reviewReasons.push("due date is missing or uncertain");
  return {
    type: decision && !action ? "decision" : "action",
    title: task, decision: clean, owner, due,
    sourceText: quality?.originalText || clean, cleanedText: clean,
    speaker: speaker || null, at: new Date(at).toISOString(), confidence,
    quality: quality || null,
    needsReview: Boolean(!owner || !due || quality?.needsReview || reviewReasons.length),
    reviewReasons: [...new Set(reviewReasons)],
  };
}
export class LiveMeetingAnalyzer {
  constructor({ meetingId, now = () => new Date(), onCandidate = null, participants = [], corrections = {}, reviewThreshold = 0.75 } = {}) {
    this.meetingId = meetingId; this.now = now; this.onCandidate = onCandidate;
    this.participants = participants; this.corrections = corrections; this.reviewThreshold = reviewThreshold;
    this.seen = new Set(); this.candidates = []; this.transcript = [];
  }
  ingest(segment = {}) {
    const text = String(segment.text || "").trim(); if (!text) return null;
    const key = `${segment.speaker || ""}|${text.toLowerCase()}`;
    if (this.seen.has(key)) return null; this.seen.add(key);
    const at = segment.at || this.now();
    const quality = assessTranscriptSegment({ ...segment, text, at }, {
      participants: this.participants, corrections: this.corrections,
      reviewThreshold: this.reviewThreshold, now: at,
    });
    const speaker = quality.speaker;
    this.transcript.push({ speaker, text: quality.cleanedText, originalText: quality.originalText, at: new Date(at).toISOString(), quality });
    const candidate = extractFromUtterance({ speaker, text: quality.cleanedText, at, participants: this.participants, quality });
    if (candidate) { candidate.meetingId = this.meetingId; this.candidates.push(candidate); this.onCandidate?.(candidate); }
    return candidate;
  }
  ingestMany(segments) { return segments.map((s) => this.ingest(s)).filter(Boolean); }
  readyTasks() { return this.candidates.filter((c) => c.type === "action" && c.owner && c.due && !c.needsReview); }
  needsReview() { return this.candidates.filter((c) => c.needsReview); }
  summary() {
    return {
      segments: this.transcript.length, candidates: this.candidates.length,
      ready: this.readyTasks().length, needsReview: this.needsReview().length,
      lowQualitySegments: this.transcript.filter((s) => s.quality.quality === "low").length,
      correctionsApplied: this.transcript.reduce((n, s) => n + s.quality.correctionsApplied.length, 0),
    };
  }
}
