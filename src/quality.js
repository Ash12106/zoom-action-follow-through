const DAY = 86400000;

export const DEFAULT_CORRECTIONS = {
  jeera: "Jira",
  "jira board": "Jira board",
  "zoom meat": "Zoom meet",
  "google meat": "Google Meet",
  tomorow: "tomorrow",
  tomarrow: "tomorrow",
  "to morrow": "tomorrow",
};

const WEEKDAYS = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const NUMBER_WORDS = {
  one: 1, won: 1, two: 2, too: 2, to: 2, three: 3, tree: 3,
  four: 4, for: 4, fore: 4, five: 5, six: 6, seven: 7,
  eight: 8, ate: 8, nine: 9, ten: 10,
};

const clamp01 = (n) => Math.max(0, Math.min(1, n));
const round2 = (n) => Math.round(n * 100) / 100;

export function normalizeConfidence(value) {
  if (typeof value !== "number" || Number.isNaN(value)) return null;
  if (value > 1 && value <= 100) return clamp01(value / 100);
  return clamp01(value);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function correctionEntries(corrections) {
  if (!corrections) return [];
  if (corrections instanceof Map) return [...corrections.entries()];
  if (Array.isArray(corrections)) {
    return corrections.map((c) => Array.isArray(c) ? c : [c.from ?? c.heard, c.to ?? c.corrected]);
  }
  return Object.entries(corrections);
}

export function stripTranscriptMarkers(text) {
  return String(text ?? "")
    .replace(/\{[^}]+\}/g, " ")
    .replace(/\[(?:inaudible|unclear|crosstalk|laughter|noise|silence)\]/gi, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function applyCorrections(text, corrections = {}) {
  let cleaned = stripTranscriptMarkers(text);
  const applied = [];
  const entries = [
    ...Object.entries(DEFAULT_CORRECTIONS),
    ...correctionEntries(corrections),
  ]
    .filter(([from, to]) => from && to && String(from).toLowerCase() !== String(to).toLowerCase())
    .sort((a, b) => String(b[0]).length - String(a[0]).length);
  const seen = new Set();
  for (const [fromRaw, toRaw] of entries) {
    const from = String(fromRaw).trim();
    const to = String(toRaw).trim();
    const key = from.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const pattern = new RegExp(`\\b${escapeRegExp(from)}\\b`, "gi");
    let count = 0;
    cleaned = cleaned.replace(pattern, (match) => {
      count += 1;
      return /^[A-Z]/.test(match) ? to.charAt(0).toUpperCase() + to.slice(1) : to;
    });
    if (count) applied.push({ from, to, count });
  }
  return { text: cleaned.replace(/\s+/g, " ").trim(), correctionsApplied: applied };
}

export function levenshtein(a, b) {
  const s = String(a).toLowerCase();
  const t = String(b).toLowerCase();
  const rows = Array.from({ length: s.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= t.length; j += 1) rows[0][j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    for (let j = 1; j <= t.length; j += 1) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1),
      );
    }
  }
  return rows[s.length][t.length];
}

function phonetic(value) {
  return String(value).toLowerCase()
    .replace(/ph/g, "f").replace(/ck/g, "k").replace(/c(?=[aou])/g, "k")
    .replace(/[^a-z]/g, "").replace(/(.)\1+/g, "$1");
}

export function similarity(a, b) {
  const s = String(a).trim().toLowerCase();
  const t = String(b).trim().toLowerCase();
  if (!s || !t) return 0;
  if (s === t) return 1;
  const edit = 1 - levenshtein(s, t) / Math.max(s.length, t.length);
  const ps = phonetic(s);
  const pt = phonetic(t);
  const sound = ps && pt ? 1 - levenshtein(ps, pt) / Math.max(ps.length, pt.length) : 0;
  const prefix = s.startsWith(t) || t.startsWith(s)
    ? Math.min(s.length, t.length) / Math.max(s.length, t.length)
    : 0;
  return round2(Math.max(edit, sound * 0.97, prefix));
}

export function matchParticipantName(candidate, participants = [], { threshold = 0.72 } = {}) {
  if (!candidate || !participants.length) {
    return { input: candidate || null, match: null, confidence: 0, ambiguous: false, alternatives: [] };
  }
  const scored = participants
    .map((name) => {
      const full = similarity(candidate, name);
      const first = similarity(candidate, String(name).split(/\s+/)[0]);
      return { name, confidence: Math.max(full, first) };
    })
    .sort((a, b) => b.confidence - a.confidence);
  const [best, second] = scored;
  const ambiguous = Boolean(best.confidence < 1 && second && best.confidence - second.confidence < 0.08 && second.confidence >= threshold);
  return {
    input: candidate,
    match: best.confidence >= threshold && !ambiguous ? best.name : null,
    confidence: best.confidence,
    ambiguous,
    alternatives: scored.filter((s) => s.confidence >= threshold).slice(0, 3),
  };
}

function isoAfter(now, days) {
  return new Date(new Date(now).getTime() + days * DAY).toISOString().slice(0, 10);
}

export function resolveFuzzyDue(text, now = new Date()) {
  const s = ` ${String(text ?? "").toLowerCase().replace(/[^a-z0-9 -]/g, " ")} `;
  const iso = s.match(/\b(20\d\d-\d\d-\d\d)\b/);
  if (iso) return { due: iso[1], confidence: 0.98, matched: iso[1], needsReview: false, alternatives: [] };
  if (/\b(today|to day)\b/.test(s)) return { due: isoAfter(now, 0), confidence: 0.95, matched: "today", needsReview: false, alternatives: [] };
  if (/\b(tomorrow|tomorow|tomarrow|to morrow)\b/.test(s)) {
    const exact = /\btomorrow\b/.test(s);
    return { due: isoAfter(now, 1), confidence: exact ? 0.95 : 0.82, matched: "tomorrow", needsReview: !exact, alternatives: [] };
  }
  const inDays = s.match(/\bin (\d+|one|won|two|too|to|three|tree|four|for|fore|five|six|seven|eight|ate|nine|ten) days?\b/);
  if (inDays) {
    const n = /^\d+$/.test(inDays[1]) ? Number(inDays[1]) : NUMBER_WORDS[inDays[1]];
    const homophone = ["won", "too", "to", "tree", "for", "fore", "ate"].includes(inDays[1]);
    return { due: isoAfter(now, n), confidence: homophone ? 0.7 : 0.92, matched: inDays[0].trim(), needsReview: homophone, alternatives: [] };
  }
  if (/\bnext week\b/.test(s)) {
    return { due: isoAfter(now, 7), confidence: 0.6, matched: "next week", needsReview: true, alternatives: [] };
  }
  const tokens = s.trim().split(/\s+/);
  const candidates = [];
  for (const token of tokens) {
    for (const [day, index] of Object.entries(WEEKDAYS)) {
      const score = similarity(token, day);
      if (score >= 0.68) candidates.push({ day, index, token, confidence: score });
    }
  }
  candidates.sort((a, b) => b.confidence - a.confidence);
  const best = candidates[0];
  if (!best) return { due: null, confidence: 0, matched: null, needsReview: false, alternatives: [] };
  const rival = candidates.find((c) => c.day !== best.day);
  const ambiguous = Boolean(rival && best.confidence - rival.confidence < 0.08);
  let delta = (best.index - new Date(now).getUTCDay() + 7) % 7;
  if (delta === 0) delta = 7;
  const exact = best.token === best.day;
  return {
    due: ambiguous ? null : isoAfter(now, delta),
    confidence: exact ? 0.95 : round2(best.confidence * 0.9),
    matched: best.token,
    interpretedAs: best.day,
    needsReview: !exact || ambiguous,
    alternatives: candidates.slice(0, 3).map(({ day, token, confidence }) => ({ day, token, confidence })),
  };
}

export function assessSpeaker(segment = {}, participants = []) {
  const reasons = [];
  const alternatives = Array.isArray(segment.speakerAlternatives)
    ? segment.speakerAlternatives
      .map((a) => ({ speaker: a.speaker || a.name, confidence: normalizeConfidence(a.confidence) ?? 0 }))
      .filter((a) => a.speaker)
      .sort((a, b) => b.confidence - a.confidence)
    : [];
  let speaker = segment.speaker || alternatives[0]?.speaker || null;
  let confidence = normalizeConfidence(segment.speakerConfidence ?? segment.diarizationConfidence)
    ?? alternatives[0]?.confidence
    ?? (speaker ? 0.8 : 0);
  if (!speaker || /^(unknown|speaker ?\d+|guest ?\d+)$/i.test(String(speaker).trim())) {
    reasons.push("speaker is unknown or unlabelled");
    speaker = null;
    confidence = Math.min(confidence, 0.4);
  }
  if (alternatives.length > 1 && alternatives[0].confidence - alternatives[1].confidence < 0.15) {
    reasons.push("speaker diarization is ambiguous between two speakers");
    confidence = Math.min(confidence, alternatives[0].confidence);
  }
  if (segment.overlappingSpeech || segment.overlap) {
    reasons.push("overlapping speech may mix two speakers");
    confidence = Math.min(confidence, 0.55);
  }
  if (speaker && participants.length) {
    const matched = matchParticipantName(speaker, participants);
    if (matched.match && matched.confidence < 1) {
      reasons.push(`speaker name heard as "${speaker}", matched to participant "${matched.match}"`);
      speaker = matched.match;
      confidence = Math.min(confidence, matched.confidence);
    } else if (!matched.match && matched.alternatives.length) {
      reasons.push(`speaker name "${speaker}" does not clearly match a participant`);
      confidence = Math.min(confidence, 0.6);
    }
  }
  if (confidence < 0.7) reasons.push("speaker confidence is below 0.70");
  return {
    speaker,
    confidence: round2(confidence),
    alternatives,
    needsReview: reasons.length > 0,
    reasons: [...new Set(reasons)],
  };
}

export function scoreCaptionConfidence(segment = {}) {
  const text = String(segment.text ?? "").trim();
  const reasons = [];
  let score = normalizeConfidence(segment.confidence ?? segment.captionConfidence ?? segment.asrConfidence);
  const words = Array.isArray(segment.words) ? segment.words : [];
  const wordScores = words.map((w) => normalizeConfidence(w.confidence)).filter((v) => v !== null);
  if (wordScores.length) {
    const avg = wordScores.reduce((a, b) => a + b, 0) / wordScores.length;
    const min = Math.min(...wordScores);
    const wordScore = avg * 0.7 + min * 0.3;
    score = score === null ? wordScore : Math.min(score, wordScore);
    if (min < 0.6) reasons.push("at least one word was transcribed with low confidence");
  }
  const measured = score !== null;
  if (score === null) score = 0.8;
  if (/\[inaudible\]|\(inaudible\)|\binaudible\b|\?\?\?|\[unclear\]|\[crosstalk\]/i.test(text)) {
    score = Math.min(score, 0.45);
    reasons.push("caption contains inaudible or unclear audio");
  }
  if (/\b(um+|uh+|erm+)\b/i.test(text)) {
    score -= 0.05;
    reasons.push("caption contains filler that may hide a misheard word");
  }
  if (/\b(\w+)( \1\b){2,}/i.test(text)) {
    score -= 0.15;
    reasons.push("caption repeats the same word, a common ASR error");
  }
  if (text && text === text.toUpperCase() && /[A-Z]{8,}/.test(text)) {
    score -= 0.1;
    reasons.push("caption is all caps, punctuation and names may be unreliable");
  }
  if (segment.isFinal === false || segment.final === false) {
    score = Math.min(score, 0.6);
    reasons.push("caption is interim, not final");
  }
  score = round2(clamp01(score));
  if (score < 0.7) reasons.push("caption confidence is below 0.70");
  return { confidence: score, level: score >= 0.85 ? "high" : score >= 0.7 ? "medium" : "low", source: measured ? "measured" : "defaulted", measured, reasons: [...new Set(reasons)] };
}

export function assessTranscriptSegment(segment = {}, options = {}) {
  const participants = options.participants || [];
  const originalText = String(segment.text ?? "").trim();
  const { text: cleanedText, correctionsApplied } = applyCorrections(originalText, options.corrections);
  const caption = scoreCaptionConfidence({ ...segment, text: originalText });
  const speaker = assessSpeaker(segment, participants);
  const due = resolveFuzzyDue(cleanedText, segment.at || options.now || new Date());
  const reasons = [...caption.reasons, ...speaker.reasons];
  if (correctionsApplied.length) {
    reasons.push(`applied ${correctionsApplied.length} dictionary correction(s); reviewer should confirm`);
  }
  if (due.needsReview) reasons.push(`due date heard as "${due.matched}" needs confirmation`);
  const overall = round2(clamp01(
    caption.confidence * 0.6
    + speaker.confidence * 0.25
    + (due.due ? due.confidence : 0.8) * 0.15
    - correctionsApplied.length * 0.03,
  ));
  const threshold = options.reviewThreshold ?? 0.75;
  return {
    originalText,
    cleanedText,
    correctionsApplied,
    speaker: speaker.speaker,
    confidenceSource: caption.source,
    confidence: {
      overall,
      caption: caption.confidence,
      speaker: speaker.confidence,
      date: due.due ? due.confidence : null,
    },
    quality: overall >= 0.85 ? "high" : overall >= threshold ? "medium" : "low",
    dueCandidate: due,
    speakerAssessment: speaker,
    needsReview: overall < threshold || speaker.needsReview || due.needsReview || correctionsApplied.length > 0,
    reviewReasons: [...new Set(reasons)],
  };
}

export function cleanTranscriptSegments(segments = [], options = {}) {
  const assessed = segments.map((segment) => {
    const quality = assessTranscriptSegment(segment, options);
    return { ...segment, text: quality.cleanedText, quality };
  });
  return {
    segments: assessed,
    summary: {
      total: assessed.length,
      needsReview: assessed.filter((s) => s.quality.needsReview).length,
      lowQuality: assessed.filter((s) => s.quality.quality === "low").length,
      correctionsApplied: assessed.reduce((n, s) => n + s.quality.correctionsApplied.length, 0),
      unknownConfidence: assessed.filter((s) => s.quality.confidenceSource === "defaulted").length,
    },
  };
}
