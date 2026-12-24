import { applyCorrections, assessSpeaker, assessTranscriptSegment, matchParticipantName, resolveFuzzyDue, scoreCaptionConfidence, stripTranscriptMarkers } from "./quality.js";
import { annotateCandidateWithMl, mlDropsAsNarration } from "./ml.js";
const DAY = 86400000;
const NUMBER_WORDS = { a:1, an:1, one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10, fifteen:15, twenty:20, thirty:30, forty:40, fortyfive:45, "forty-five":45, fifty:50, sixty:60, ninety:90 };
const DISCOURSE = new Set(["yeah","okay","ok","so","right","sorry","well","um","uh","cool","fabulous","excellent","wood","thanks","thank","now","then","actually","basically","maybe","probably","we","i","you","they","it","he","she","this","that","there"]);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cap = (s) => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;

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

export function relativeMinutes(text) {
  const s = String(text).toLowerCase();
  if (/\bhalf an hour\b/.test(s)) return 30;
  const m = s.match(/\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty-?five|forty|fifty|sixty|ninety)\s*(minutes?|mins?|hours?|hrs?)\b/);
  if (!m) return null;
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1].replace("fortyfive","forty-five")];
  return /hour|hr/.test(m[2]) ? n * 60 : n;
}

export function splitSentences(text) {
  return stripTranscriptMarkers(text)
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/^(?:um+|uh+|erm+)[,\s]+/i, "").trim())
    .filter(Boolean);
}

const DUE_VALUE = String.raw`(?:today|tomorrow|tomorow|tomarrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday|20\d\d-\d\d-\d\d|in\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+days?)`;
const EXPLICIT_DUE = new RegExp(String.raw`\b(?:by|before|on|due(?:\s+on|\s+by)?|deadline(?:\s+is)?|no\s+later\s+than)\s+(${DUE_VALUE})\b`, "i");
const EXPLICIT_RELATIVE_DUE = /\bin\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+days?\b/i;

export function hasExplicitDue(sentence) {
  const s = String(sentence ?? "");
  return EXPLICIT_DUE.test(s) || EXPLICIT_RELATIVE_DUE.test(s)
    || /\b(?:by|before|on|due(?:\s+on|\s+by)?)\s+[a-z]+\b/i.test(s) && resolveFuzzyDue(s).needsReview && Boolean(resolveFuzzyDue(s).due);
}

const NARRATION_TITLE = /^(?:be\s+\w+ing|have\s+a\s+chance\s+to|give\s+(?:the\s+floor|it\s+a\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b)|go\s+for\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b|take\s+notes|see\s+you|thank|welcome|present|show|explain|talk\s+(?:about|through)|go\s+through|look\s+at|scroll|click|draw|rub\s+that|use\s+the\s+whiteboard|open\s+(?:the|this|that)\s+(?:slide|slides|deck|presentation|document)|answer\s+the\s+question|temporarily\s+chair|chair\s+(?:while|the\s+meeting)|split(?:ting)?\s+(?:my\s+)?time|remind\s+the\s+member\s+to\s+look)\b/i;

export function isNarrationOrProcedural(title, sentence = "") {
  const t = String(title ?? "").trim();
  if (NARRATION_TITLE.test(t)) return true;
  if (/\b(?:give\s+the\s+floor|take\s+notes\s+during\s+this\s+meeting|see\s+you\s+later)\b/i.test(sentence)) return true;
  return false;
}

function sentenceQualityFor(sentence, { speaker, at, participants = [], quality = null, segment = null, corrections = {}, reviewThreshold = 0.75 } = {}) {
  const baseSegment = segment || { speaker };
  const sentenceWords = new Set(sentence.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean));
  const words = Array.isArray(baseSegment.words)
    ? baseSegment.words.filter((w) => sentenceWords.has(String(w.word ?? w.text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")))
    : undefined;
  const caption = scoreCaptionConfidence({ ...baseSegment, text: sentence, words: words?.length ? words : undefined });
  const speakerAssessment = quality?.speakerAssessment || assessSpeaker({ ...baseSegment, speaker }, participants);
  const fromWhole = (quality?.correctionsApplied || []).filter((c) => sentence.toLowerCase().includes(String(c.to).toLowerCase()));
  const correctionsApplied = fromWhole.length ? fromWhole : applyCorrections(sentence, corrections).correctionsApplied;
  const dueCandidate = resolveFuzzyDue(sentence, at);
  const reasons = [...caption.reasons, ...speakerAssessment.reasons];
  if (correctionsApplied.length) reasons.push(`applied ${correctionsApplied.length} dictionary correction(s); reviewer should confirm`);
  if (dueCandidate.needsReview) reasons.push(`due date heard as "${dueCandidate.matched}" needs confirmation`);
  const overall = Math.round(Math.max(0, Math.min(1,
    caption.confidence * 0.6 + speakerAssessment.confidence * 0.25
    + (dueCandidate.due ? dueCandidate.confidence : 0.8) * 0.15
    - correctionsApplied.length * 0.03)) * 100) / 100;
  return {
    originalText: sentence,
    cleanedText: sentence,
    correctionsApplied,
    speaker: speakerAssessment.speaker,
    confidenceSource: caption.source,
    confidence: { overall, caption: caption.confidence, speaker: speakerAssessment.confidence, date: dueCandidate.due ? dueCandidate.confidence : null },
    quality: overall >= 0.85 ? "high" : overall >= reviewThreshold ? "medium" : "low",
    dueCandidate,
    speakerAssessment,
    needsReview: overall < reviewThreshold || speakerAssessment.needsReview || dueCandidate.needsReview || correctionsApplied.length > 0,
    reviewReasons: [...new Set(reasons)],
  };
}

function participantAliases(participants = []) {
  const out = [];
  for (const name of participants) {
    const variants = new Set([name]);
    if (/user interface/i.test(name)) variants.add("User Interface Designer");
    if (/^marketing$/i.test(name)) variants.add("Marketing Expert");
    if (/industrial designer/i.test(name)) variants.add("Industrial Designer");
    if (/project manager/i.test(name)) variants.add("Project Manager");
    for (const alias of variants) out.push({ alias, owner: name });
  }
  return out.sort((a,b)=>b.alias.length-a.alias.length);
}

function cleanTask(task) {
  let t = stripTranscriptMarkers(task)
    .replace(/^(?:work together on|work on)\s+/i, (m)=>m.toLowerCase().includes("together") ? "Work together on " : "Work on ")
    .replace(/\s+(?:following those instructions|and you will get|which i'll presume|which i will presume).*$/i, "")
    .replace(/\b(by|on|before) (today|tomorrow|tomorow|sunday|monday|tuesday|wednesday|thursday|friday|saturday|20\d\d-\d\d-\d\d).*$/i, "")
    .replace(/\s+(?:because|so that|and then we can|right\?*)$/i, "")
    .replace(/[.!?,;]+$/, "").trim();
  const words = t.split(/\s+/);
  if (words.length > 14) t = words.slice(0, 14).join(" ");
  return cap(t);
}

function makeCandidate({type="action", title, owner=null, owners=null, due, speaker, at, quality, clean, extraReasons=[], baseConfidence=0.75}) {
  const reviewReasons = [...(quality?.reviewReasons || []), ...extraReasons];
  const fuzzyDue = quality?.dueCandidate || resolveFuzzyDue(clean, at);
  const explicitDue = due === undefined && hasExplicitDue(clean);
  let resolvedDue = due !== undefined ? due : (resolveDue(clean, at) || fuzzyDue.due);
  if (type === "action") {
    if (!owner && !owners?.length) reviewReasons.push("owner is missing or uncertain");
    if (!resolvedDue) reviewReasons.push("due date is missing or uncertain");
    else if (!explicitDue && !reviewReasons.some((r)=>r.includes("due date"))) reviewReasons.push("due date is not explicit in the same sentence");
    if (fuzzyDue.needsReview && resolvedDue && !reviewReasons.some((r)=>r.includes("due date"))) reviewReasons.push(`due date heard as "${fuzzyDue.matched}" needs confirmation`);
    if (/\?/.test(clean) || /\b(?:if|would|could|maybe|probably|might)\b/i.test(clean)) reviewReasons.push("commitment is hypothetical or phrased as a question");
    if (cleanTask(title).split(/\s+/).filter(Boolean).length <= 1) reviewReasons.push("task title is too vague");
    if (clean.split(/\s+/).filter(Boolean).length > 50) reviewReasons.push("source sentence is unusually long; reviewer should confirm the task");
  } else {
    resolvedDue = resolvedDue || null;
    reviewReasons.push("decision needs reviewer confirmation");
  }
  const confidence = quality ? Math.round(baseConfidence * quality.confidence.overall * 100) / 100 : baseConfidence;
  const uniqueReasons = [...new Set(reviewReasons)];
  return {
    type, title: cleanTask(title), decision: type === "decision" ? cleanTask(title) : clean,
    owner: owner || (owners?.length ? owners.join(" + ") : null), owners: owners || (owner ? [owner] : []),
    due: resolvedDue, explicitDue: type === "action" ? explicitDue : false, sourceText: clean, cleanedText: clean,
    speaker: speaker || null, at: new Date(at).toISOString(), confidence,
    quality: quality || null,
    needsReview: Boolean(type === "decision" || !resolvedDue || !(owner || owners?.length) || quality?.needsReview || uniqueReasons.length),
    reviewReasons: uniqueReasons,
  };
}

function decisionCandidates(sentence, ctx) {
  const out = []; const s = sentence;
  let m;
  if ((m = s.match(/\bwe decided to\s+(.+?)(?:,?\s+so\b|[.!?]|$)/i))) out.push(makeCandidate({...ctx,type:"decision",title:m[1],baseConfidence:0.8}));
  if ((m = s.match(/\b(?:we're|we are|we've basically worked out that we're|we have basically worked out that we are)\s+going with\s+(.+?)(?:[.!?]|$)/i))) out.push(makeCandidate({...ctx,type:"decision",title:`Use ${m[1].replace(/^a\s+/i,"")}`,baseConfidence:0.78}));
  if ((m = s.match(/\b(.+?)\s+(?:is|are)\s+(?:definitely\s+)?out\b/i)) && m[1].split(/\s+/).length <= 6) out.push(makeCandidate({...ctx,type:"decision",title:`No ${m[1].replace(/^(?:okay,?\s*)?(?:the\s+)?/i,"")}`,baseConfidence:0.72}));
  if (/\bkeep (?:it\s+)?an option\b|\bkeep an option\b/i.test(s)) out.push(makeCandidate({...ctx,type:"decision",title:"Keep as an option",extraReasons:["decision subject is implicit in transcript"],baseConfidence:0.6}));
  if ((m = s.match(/\b(.+?)\s+is the way to go\b/i))) out.push(makeCandidate({...ctx,type:"decision",title:m[1].replace(/^(?:so\s+)?(?:probably\s+)?/i,""),baseConfidence:0.7}));
  if ((m = s.match(/\bdecision:\s*(.+)/i))) out.push(makeCandidate({...ctx,type:"decision",title:m[1],baseConfidence:0.85}));
  if ((m = s.match(/\bagreed to\s+(.+?)(?:[.!?]|$)/i))) out.push(makeCandidate({...ctx,type:"decision",title:m[1],baseConfidence:0.8}));
  return out;
}

export function extractAllFromUtterance({ speaker, text, at = new Date(), participants = [], quality = null, segment = null, corrections = {}, reviewThreshold = 0.75, implicitDue = null } = {}) {
  if (!text) return [];
  const aliases = participantAliases(participants);
  const out = [];
  for (const rawSentence of splitSentences(text)) {
    const sentence = quality ? rawSentence : applyCorrections(rawSentence, corrections).text;
    const sentenceQuality = sentenceQualityFor(sentence, { speaker, at, participants, quality, segment, corrections, reviewThreshold });
    const ctx = { speaker, at, quality: sentenceQuality, clean: sentence };
    out.push(...decisionCandidates(sentence, ctx));

    const relMin = relativeMinutes(sentence);
    const sentenceImplicitDue = /\bnext meeting\b/i.test(sentence) && relMin !== null
      ? new Date(new Date(at).getTime() + relMin * 60000).toISOString().slice(0,10)
      : implicitDue;
    const dueExtra = sentenceImplicitDue && !resolveDue(sentence, at)
      ? { due: sentenceImplicitDue, extraReasons: ["due date is implicit: before the next meeting"] }
      : {};

    // Anyone-task
    let m = sentence.match(/\banyone who (?:hasn't|has not|haven't|have not)\s+(?:put|uploaded|added)\s+(?:their\s+)?(.+?)(?:,?\s+it would be good|[.!?]|$)/i);
    if (m) out.push(makeCandidate({...ctx, title:`Put ${m[1]}`, owner:null, ...dueExtra, extraReasons:[...(dueExtra.extraReasons||[]),"owner is anyone who has not done it yet"], baseConfidence:0.7}));

    // Joint: two designers
    if (/\btwo designers\b.*\b(?:are going to|will|gonna|are gonna)\s+(.+)/i.test(sentence)) {
      const task = sentence.match(/\btwo designers\b.*?\b(?:are going to|will|gonna|are gonna)\s+(.+)/i)[1];
      const designers = participants.filter((p)=>/designer|user interface/i.test(p));
      out.push(makeCandidate({...ctx,title:task,owners:designers.length?designers:null,...dueExtra,baseConfidence:0.78}));
      continue;
    }

    // Known participant / role owners, possibly several in one sentence
    const verb = String.raw`(?:\s+over here)?\s+(?:is\s+going\s+to|is\s+gonna|are\s+going\s+to|will|gonna|needs?\s+to|should)\s+`;
    let foundKnown = false;
    if (aliases.length) {
      const pattern = new RegExp(`\\b(${aliases.map(a=>esc(a.alias)).join("|")})${verb}`, "gi");
      const hits = [...sentence.matchAll(pattern)];
      // Joint X and Y will...
      const joint = sentence.match(new RegExp(`\\b(${aliases.map(a=>esc(a.alias)).join("|")})\\s+and\\s+(${aliases.map(a=>esc(a.alias)).join("|")})${verb}(.+)`, "i"));
      if (joint) {
        const owners = [joint[1], joint[2]].map((a)=>aliases.find(x=>x.alias.toLowerCase()===a.toLowerCase())?.owner).filter(Boolean);
        out.push(makeCandidate({...ctx,title:joint[3],owners:[...new Set(owners)],...dueExtra,baseConfidence:0.8}));
        foundKnown = true;
      } else {
        hits.forEach((hit, i) => {
          const owner = aliases.find(a=>a.alias.toLowerCase()===hit[1].toLowerCase())?.owner;
          const start = hit.index + hit[0].length;
          const end = i + 1 < hits.length ? sentence.lastIndexOf(" and ", hits[i+1].index) : sentence.length;
          let task = sentence.slice(start, end > start ? end : sentence.length).trim();
          task = task.replace(/\s+and\s*$/i,"");
          if (owner && task && !DISCOURSE.has(owner.toLowerCase())) {
            out.push(makeCandidate({...ctx,title:task,owner,...dueExtra,baseConfidence:0.82}));
            foundKnown = true;
          }
        });
      }
      // Comma assignment only for known participant
      if (!foundKnown) {
        const comma = sentence.match(new RegExp(`^(${aliases.map(a=>esc(a.alias)).join("|")}),\\s+(.+)`, "i"));
        if (comma) {
          const owner = aliases.find(a=>a.alias.toLowerCase()===comma[1].toLowerCase())?.owner;
          out.push(makeCandidate({...ctx,title:comma[2],owner,...dueExtra,baseConfidence:0.75}));
          foundKnown = true;
        }
      }
    }

    // Self commitment
    m = sentence.match(/\bI(?:'ll| will|'m gonna| am gonna| am going to)\s+(.+)/i);
    if (m && !/^(?:presume|think|go and sit|go sit|hope|guess|mean)\b/i.test(m[1])) {
      const reasons = [...(dueExtra.extraReasons||[])];
      if (!speaker) reasons.push("self-commitment heard but speaker is unknown, owner cannot be assigned");
      out.push(makeCandidate({...ctx,title:m[1],owner:speaker||null,...dueExtra,extraReasons:reasons,baseConfidence:0.78}));
      continue;
    }
    if (foundKnown) continue;

    // Generic owner only when no participant list to validate against
    if (!participants.length) {
      m = sentence.match(/^([A-Z][\w.-]*(?: [A-Z][\w.-]*)?)(?:,| will| is going to| is gonna| gonna| please| needs? to| should)\s+(.+)$/);
      if (m && !DISCOURSE.has(m[1].toLowerCase().split(" ")[0])) {
        out.push(makeCandidate({...ctx,title:m[2],owner:m[1],...dueExtra,baseConfidence:0.75}));
      }
    } else {
      // Fuzzy known-owner attempt: capitalised name + will/gonna, match participant
      m = sentence.match(/^([A-Z][\w.-]*(?: [A-Z][\w.-]*)?)\s+(?:will|is going to|is gonna|gonna|needs? to|should)\s+(.+)$/);
      if (m && !DISCOURSE.has(m[1].toLowerCase().split(" ")[0])) {
        const matched = matchParticipantName(m[1], participants);
        if (matched.match) {
          const reasons = matched.confidence < 1 ? [`owner heard as "${m[1]}", matched to participant "${matched.match}"`] : [];
          out.push(makeCandidate({...ctx,title:m[2],owner:matched.match,...dueExtra,extraReasons:[...(dueExtra.extraReasons||[]),...reasons],baseConfidence:0.72}));
        }
        // Unknown/discourse owners are dropped, not queued for review.
      }
    }
  }
  // Dedupe within utterance
  const seen = new Set();
  return out.filter((c)=>{
    if (c.type === "action" && isNarrationOrProcedural(c.title, c.sourceText)) return false;
    annotateCandidateWithMl(c);
    if (mlDropsAsNarration(c)) return false;
    const k=`${c.type}|${c.owner}|${c.title.toLowerCase()}`; if(seen.has(k)) return false; seen.add(k); return true;
  });
}

export function extractFromUtterance(args = {}) {
  return extractAllFromUtterance(args)[0] || null;
}

export class LiveMeetingAnalyzer {
  constructor({ meetingId, now = () => new Date(), onCandidate = null, participants = [], corrections = {}, reviewThreshold = 0.75 } = {}) {
    this.meetingId = meetingId; this.now = now; this.onCandidate = onCandidate;
    this.participants = participants; this.corrections = corrections; this.reviewThreshold = reviewThreshold;
    this.seen = new Set(); this.candidates = []; this.transcript = []; this.implicitDue = null; this.nextMeetingAt = null;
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
    const relMin = relativeMinutes(quality.cleanedText);
    if (/\bnext meeting\b/i.test(quality.cleanedText) && relMin !== null) {
      this.nextMeetingAt = new Date(new Date(at).getTime() + relMin * 60000).toISOString();
      this.implicitDue = this.nextMeetingAt.slice(0,10);
    }
    const found = extractAllFromUtterance({ speaker, text: quality.cleanedText, at, participants: this.participants, quality, segment: { ...segment, speaker }, corrections: this.corrections, reviewThreshold: this.reviewThreshold, implicitDue: this.implicitDue });
    const fresh = [];
    for (const candidate of found) {
      const ck = `${candidate.type}|${candidate.owner}|${candidate.title.toLowerCase()}`;
      if (this.candidates.some((c)=>`${c.type}|${c.owner}|${c.title.toLowerCase()}`===ck)) continue;
      candidate.meetingId = this.meetingId; this.candidates.push(candidate); fresh.push(candidate); this.onCandidate?.(candidate);
    }
    return fresh[0] || null;
  }
  ingestMany(segments) { return segments.map((s) => this.ingest(s)).filter(Boolean); }
  readyTasks() { return this.candidates.filter((c) => c.type === "action" && c.owner && c.due && c.explicitDue && !c.needsReview && (c.byokVerified || (c.ml?.actionProbability ?? 0) >= (c.ml?.threshold ?? 0.55))); }
  needsReview() { return this.candidates.filter((c) => c.needsReview); }
  decisions() { return this.candidates.filter((c) => c.type === "decision"); }
  summary() {
    return {
      segments: this.transcript.length, candidates: this.candidates.length,
      actions: this.candidates.filter((c)=>c.type==="action").length,
      decisions: this.decisions().length,
      ready: this.readyTasks().length, needsReview: this.needsReview().length,
      mlAction: this.candidates.filter((c)=>c.ml?.label==="action").length,
      mlNarration: this.candidates.filter((c)=>c.ml?.label==="narration").length,
      mlUncertain: this.candidates.filter((c)=>c.ml?.uncertain).length,
      lowQualitySegments: this.transcript.filter((s) => s.quality.quality === "low").length,
      correctionsApplied: this.transcript.reduce((n, s) => n + s.quality.correctionsApplied.length, 0),
      unknownConfidenceSegments: this.transcript.filter((s)=>s.quality.confidenceSource==="defaulted").length,
    };
  }
}
