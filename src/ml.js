import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const MODEL = require("./ml-model.json");
const INDEX = new Map(MODEL.vocab.map((term, i) => [term, i]));

export const ML_MODEL_INFO = Object.freeze({
  version: MODEL.version,
  kind: MODEL.kind,
  task: MODEL.task,
  threshold: MODEL.threshold,
  dropThreshold: MODEL.dropThreshold,
  reviewThreshold: MODEL.reviewThreshold,
  features: MODEL.vocab.length,
  trainedOn: MODEL.trainedOn,
  eval: MODEL.eval,
});

export function tokenizeForMl(text) {
  const toks = String(text ?? "").toLowerCase().match(/[a-z0-9']+/g) || [];
  const out = [...toks];
  for (let i = 0; i + 1 < toks.length; i++) out.push(`${toks[i]} ${toks[i + 1]}`);
  return out;
}

export function classifyActionVsNarration(text) {
  const counts = new Map();
  for (const term of tokenizeForMl(text)) {
    const i = INDEX.get(term);
    if (i !== undefined) counts.set(i, (counts.get(i) || 0) + 1);
  }
  let norm = 0;
  const vec = [];
  for (const [i, count] of counts) {
    const value = (1 + Math.log(count)) * MODEL.idf[i];
    vec.push([i, value]);
    norm += value * value;
  }
  norm = Math.sqrt(norm) || 1;
  let z = MODEL.bias;
  const contributions = [];
  for (const [i, value] of vec) {
    const contribution = MODEL.weights[i] * (value / norm);
    z += contribution;
    contributions.push({ term: MODEL.vocab[i], contribution: Math.round(contribution * 10000) / 10000 });
  }
  const actionProbability = Math.round((1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))) * 10000) / 10000;
  contributions.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));
  return {
    label: actionProbability >= MODEL.threshold ? "action" : "narration",
    actionProbability,
    narrationProbability: Math.round((1 - actionProbability) * 10000) / 10000,
    threshold: MODEL.threshold,
    uncertain: actionProbability >= 0.35 && actionProbability <= 0.65,
    modelVersion: MODEL.version,
    topFeatures: contributions.slice(0, 5),
  };
}

export function annotateCandidateWithMl(candidate) {
  if (!candidate || candidate.type !== "action") return candidate;
  const ml = classifyActionVsNarration(candidate.sourceText || candidate.title || "");
  candidate.ml = ml;
  if (ml.actionProbability < MODEL.reviewThreshold) {
    candidate.needsReview = true;
    const reason = `ML action-vs-narration probability ${ml.actionProbability} is below ${MODEL.reviewThreshold}; reviewer or BYOK AI should confirm`;
    if (!candidate.reviewReasons?.includes(reason)) {
      candidate.reviewReasons = [...(candidate.reviewReasons || []), reason];
    }
  }
  return candidate;
}

export function mlDropsAsNarration(candidate) {
  return Boolean(
    candidate?.type === "action"
    && candidate.ml
    && candidate.ml.actionProbability < MODEL.dropThreshold
    && !candidate.due
    && !candidate.byokVerified,
  );
}
