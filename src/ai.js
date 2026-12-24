export function aiConfigFromEnv(env=process.env){
  return {provider:env.AI_PROVIDER||'openai-compatible',baseUrl:(env.AI_BASE_URL||'https://api.openai.com/v1').replace(/\/$/,''),apiKey:env.AI_API_KEY||null,model:env.AI_MODEL||null};
}
export function buildExtractionPrompt(transcript,context={}){
  return `Extract meeting action items. Return JSON only: {"tasks":[{"title":"","decision":"","owner":"","due":"YYYY-MM-DD or null","priority":"low|normal|high|urgent","confidence":0}]}\nRules: only explicit commitments, never invent owner/due, use null if missing. Meeting date: ${context.meetingDate||'unknown'}. Participants: ${(context.participants||[]).join(', ')||'unknown'}.\nTranscript:\n${transcript}`;
}
export function parseAiTasks(content){
  const raw=typeof content==='string'?content:JSON.stringify(content);
  const json=raw.match(/\{[\s\S]*\}/)?.[0]; if(!json) throw new Error('AI response contained no JSON');
  const parsed=JSON.parse(json); const tasks=Array.isArray(parsed)?parsed:parsed.tasks;
  if(!Array.isArray(tasks)) throw new Error('AI response tasks must be an array');
  return tasks.filter(t=>t&&t.title).map(t=>({title:String(t.title),decision:String(t.decision||t.title),owner:t.owner||null,due:t.due||null,priority:['low','normal','high','urgent'].includes(t.priority)?t.priority:'normal',confidence:typeof t.confidence==='number'?t.confidence:null,needsReview:!t.owner||!t.due,source:'external-ai'}));
}
export class ExternalAiConnector{
  constructor(config={},fetchImpl=globalThis.fetch){this.config={...aiConfigFromEnv({}),...config};this.fetch=fetchImpl;
    if(!this.config.model)throw new TypeError('AI model is required (company supplied)');
    if(!this.fetch)throw new TypeError('fetch implementation required');}
  async extractTasks(transcript,context={}){
    const headers={'content-type':'application/json'}; if(this.config.apiKey)headers.authorization=`Bearer ${this.config.apiKey}`;
    const res=await this.fetch(`${this.config.baseUrl}/chat/completions`,{method:'POST',headers,body:JSON.stringify({model:this.config.model,temperature:0,messages:[{role:'system',content:'You extract verifiable meeting action items.'},{role:'user',content:buildExtractionPrompt(transcript,context)}]})});
    if(!res.ok)throw new Error(`External AI request failed: ${res.status}`);
    const data=await res.json(); return parseAiTasks(data.choices?.[0]?.message?.content||'');
  }
  async classifyActionVsNarration(texts,context={}){
    const headers={'content-type':'application/json'}; if(this.config.apiKey)headers.authorization=`Bearer ${this.config.apiKey}`;
    const res=await this.fetch(`${this.config.baseUrl}/chat/completions`,{method:'POST',headers,body:JSON.stringify({model:this.config.model,temperature:0,messages:[{role:'system',content:'You classify meeting sentences as action commitments or narration.'},{role:'user',content:buildClassificationPrompt(texts)}]})});
    if(!res.ok)throw new Error(`External AI classification failed: ${res.status}`);
    const data=await res.json();
    return parseAiClassifications(data.choices?.[0]?.message?.content||'', texts.length);
  }
  async cleanupTranscript(segments,context={}){
    const headers={'content-type':'application/json'}; if(this.config.apiKey)headers.authorization=`Bearer ${this.config.apiKey}`;
    const res=await this.fetch(`${this.config.baseUrl}/chat/completions`,{method:'POST',headers,body:JSON.stringify({model:this.config.model,temperature:0,messages:[{role:'system',content:'You clean imperfect captions without inventing content.'},{role:'user',content:buildCleanupPrompt(segments,context)}]})});
    if(!res.ok)throw new Error(`External AI cleanup failed: ${res.status}`);
    const data=await res.json();
    return parseAiCleanup(data.choices?.[0]?.message?.content||'', Array.isArray(segments)?segments:[{text:String(segments)}]);
  }
}

export function buildCleanupPrompt(segments, context = {}) {
  const list = (Array.isArray(segments) ? segments : [{ text: String(segments) }])
    .map((s, i) => `${i}. [${s.speaker || "unknown"}] ${s.text || ""}`)
    .join("\n");
  const dictionary = context.corrections
    ? Object.entries(context.corrections).map(([from, to]) => `${from} -> ${to}`).join("; ")
    : "none";
  return `Clean up imperfect live captions. Return JSON only: {"segments":[{"index":0,"speaker":"name or null","text":"","confidence":0,"corrections":[{"from":"","to":""}],"needsReview":true,"reviewReasons":[]}]}\nRules: fix only likely ASR errors (names, product terms, dates); never invent words, owners, dates, or commitments; keep [inaudible] where audio is unclear; mark needsReview when a name, date, number, or speaker is uncertain; preserve segment count and order. Participants: ${(context.participants || []).join(", ") || "unknown"}. Company dictionary: ${dictionary}.\nSegments:\n${list}`;
}
export function parseAiCleanup(content, originalSegments = []) {
  const raw = typeof content === "string" ? content : JSON.stringify(content);
  const json = raw.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("AI cleanup response contained no JSON");
  const parsed = JSON.parse(json);
  const segments = Array.isArray(parsed) ? parsed : parsed.segments;
  if (!Array.isArray(segments)) throw new Error("AI cleanup response segments must be an array");
  return segments.map((s, i) => {
    const original = originalSegments[s.index ?? i] || {};
    const confidence = typeof s.confidence === "number"
      ? Math.max(0, Math.min(1, s.confidence > 1 ? s.confidence / 100 : s.confidence))
      : null;
    return {
      index: s.index ?? i,
      speaker: s.speaker || original.speaker || null,
      text: String(s.text || original.text || ""),
      originalText: original.text || null,
      confidence,
      corrections: Array.isArray(s.corrections) ? s.corrections : [],
      needsReview: Boolean(s.needsReview || confidence === null || confidence < 0.75),
      reviewReasons: Array.isArray(s.reviewReasons) ? s.reviewReasons.map(String) : [],
      source: "external-ai-cleanup",
    };
  });
}

import { classifyActionVsNarration } from "./ml.js";

export function buildClassificationPrompt(texts) {
  const list = texts.map((t, i) => `${i}. ${t}`).join("\n");
  return `Classify each meeting sentence as a real future action commitment or meeting narration/procedure. Return JSON only: {"results":[{"index":0,"label":"action|narration","confidence":0,"reason":""}]}\nRules: action means someone committed to a concrete deliverable after this moment; narration means presenting, explaining, procedural talk, questions, hypotheticals, or scoring. Never invent owners or dates.\nSentences:\n${list}`;
}
export function parseAiClassifications(content, count = 0) {
  const raw = typeof content === "string" ? content : JSON.stringify(content);
  const json = raw.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("AI classification response contained no JSON");
  const parsed = JSON.parse(json);
  const results = Array.isArray(parsed) ? parsed : parsed.results;
  if (!Array.isArray(results)) throw new Error("AI classification results must be an array");
  return results.map((r, i) => ({
    index: Number.isInteger(r.index) ? r.index : i,
    label: r.label === "action" ? "action" : "narration",
    confidence: typeof r.confidence === "number" ? Math.max(0, Math.min(1, r.confidence > 1 ? r.confidence / 100 : r.confidence)) : null,
    reason: String(r.reason || ""),
    source: "byok-ai",
  })).filter((r) => r.index >= 0 && (count === 0 || r.index < count));
}

// Local ML first; only the uncertain band goes to the company BYOK AI.
// Without a BYOK connector, uncertain candidates stay needs-review.
export async function classifyWithByokFallback(candidates, aiConnector = null, context = {}) {
  const annotated = candidates.map((candidate) => {
    if (candidate.type && candidate.type !== "action") return candidate;
    if (!candidate.ml) candidate.ml = classifyActionVsNarration(candidate.sourceText || candidate.title || "");
    return candidate;
  });
  const uncertain = annotated.filter((c) => c.ml?.uncertain && !c.byokVerified);
  if (!uncertain.length) return { candidates: annotated, byokUsed: false, uncertain: 0 };
  if (!aiConnector) {
    for (const c of uncertain) {
      c.needsReview = true;
      const reason = "ML action-vs-narration uncertain and no BYOK AI configured; reviewer should confirm";
      if (!c.reviewReasons?.includes(reason)) c.reviewReasons = [...(c.reviewReasons || []), reason];
    }
    return { candidates: annotated, byokUsed: false, uncertain: uncertain.length };
  }
  const texts = uncertain.map((c) => c.sourceText || c.title || "");
  const results = await aiConnector.classifyActionVsNarration(texts, context);
  for (const result of results) {
    const candidate = uncertain[result.index];
    if (!candidate) continue;
    candidate.byokClassification = result;
    if (result.label === "action" && (result.confidence ?? 0) >= 0.7) {
      candidate.byokVerified = true;
      candidate.reviewReasons = (candidate.reviewReasons || []).filter((r) => !r.startsWith("ML action-vs-narration"));
      candidate.needsReview = Boolean(candidate.reviewReasons.length);
    } else {
      candidate.needsReview = true;
      const reason = `BYOK AI classified as ${result.label}${result.reason ? `: ${result.reason}` : ""}`;
      if (!candidate.reviewReasons?.includes(reason)) candidate.reviewReasons = [...(candidate.reviewReasons || []), reason];
    }
  }
  return { candidates: annotated, byokUsed: true, uncertain: uncertain.length };
}
