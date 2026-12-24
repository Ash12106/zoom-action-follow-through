// Optional Phantom (Tech-Side-Quest/phantom, MIT; Falcon Apache-2.0) sidecar.
// Post-meeting speaker extraction only. Disabled by default, consent required,
// never a core dependency: the plugin works fully without it.
export class PhantomError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function sidecarUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new PhantomError("PHANTOM_BASE_URL must be a valid URL", 500); }
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new PhantomError("Phantom sidecar must use HTTPS (HTTP allowed only for localhost)", 500);
  }
  if (url.username || url.password) throw new PhantomError("Phantom URL must not contain credentials", 500);
  return url.toString().replace(/\/$/, "");
}

export function phantomConfigFromEnv(env = process.env) {
  return {
    enabled: env.PHANTOM_ENABLED === "true",
    baseUrl: env.PHANTOM_BASE_URL || "http://127.0.0.1:8790",
    apiKey: env.PHANTOM_API_KEY || null,
    timeoutMs: Number(env.PHANTOM_TIMEOUT_MS || 120000),
  };
}

export class PhantomConnector {
  constructor(config = {}, fetchImpl = globalThis.fetch) {
    this.id = "phantom";
    this.config = { enabled: false, baseUrl: "http://127.0.0.1:8790", timeoutMs: 120000, ...config };
    this.fetchImpl = fetchImpl;
  }
  describe() {
    return {
      id: this.id, name: "Phantom speaker extraction (optional sidecar)",
      configured: Boolean(this.config.enabled),
      operations: ["health", "extract_speakers"],
      credentialSource: "server environment (PHANTOM_API_KEY) or encrypted company settings",
      license: "Phantom MIT, Falcon Apache-2.0; see THIRD_PARTY_NOTICES.md",
      privacy: "consented recordings only; face/voice processing stays in the sidecar; no biometric templates stored by this plugin",
    };
  }
  assertEnabled() {
    if (!this.config.enabled) throw new PhantomError("Phantom sidecar is disabled (set PHANTOM_ENABLED=true and run the sidecar)", 503);
  }
  async #request(path, { method = "GET", body } = {}) {
    this.assertEnabled();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetchImpl(`${sidecarUrl(this.config.baseUrl)}${path}`, {
        method, redirect: "error", signal: controller.signal,
        headers: { "content-type": "application/json", ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      let data = null; try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
      if (!response.ok) throw new PhantomError(`Phantom sidecar returned HTTP ${response.status}`, 502);
      return data;
    } catch (error) {
      if (error instanceof PhantomError) throw error;
      throw new PhantomError(error.name === "AbortError" ? "Phantom sidecar timed out" : "Phantom sidecar unreachable", 502);
    } finally { clearTimeout(timer); }
  }
  async health() {
    if (!this.config.enabled) return { ok: false, enabled: false, reason: "disabled" };
    const started = Date.now();
    const data = await this.#request("/health");
    return { ok: true, enabled: true, latencyMs: Date.now() - started, sidecar: data };
  }
  // recordingUrl: consented recording the sidecar can fetch, or recordingPath on
  // the sidecar host. consent is mandatory and recorded by the caller/audit log.
  async extractSpeakers({ recordingUrl, recordingPath, meetingId, participants = [], consent, language } = {}) {
    this.assertEnabled();
    if (consent !== true) throw new PhantomError("Speaker extraction requires recorded participant consent (consent: true)", 403);
    if (!recordingUrl && !recordingPath) throw new PhantomError("recordingUrl or recordingPath is required");
    if (recordingUrl) sidecarUrl(recordingUrl.replace(/^http:/, "https:")); // shape check; sidecar fetches it
    const result = await this.#request("/extract", {
      method: "POST",
      body: { recording_url: recordingUrl || null, recording_path: recordingPath || null, meeting_id: meetingId || null, language: language || null },
    });
    return normalizePhantomResult(result, { participants });
  }
}

// Map sidecar tracks to plugin transcript segments. Face tracks are NOT names:
// unmapped or low-confidence tracks stay needsReview for reviewer confirmation.
export function normalizePhantomResult(result, { participants = [] } = {}) {
  const tracks = Array.isArray(result?.tracks) ? result.tracks : [];
  const segments = [];
  const trackSummaries = tracks.map((track, index) => {
    const label = track.label || track.speaker || `Speaker ${index + 1}`;
    const confidence = typeof track.confidence === "number" ? track.confidence : null;
    const matched = participants.find((p) => String(p).toLowerCase() === String(label).toLowerCase()) || null;
    for (const seg of track.segments || track.transcript || []) {
      const text = String(seg.text || "").trim();
      if (!text) continue;
      segments.push({
        speaker: matched || label,
        text,
        startMs: seg.start_ms ?? seg.startMs ?? null,
        endMs: seg.end_ms ?? seg.endMs ?? null,
        confidence: typeof seg.confidence === "number" ? seg.confidence : confidence,
        source: "phantom",
        needsReview: !matched || (confidence !== null && confidence < 0.7),
        reviewReasons: [!matched && "speaker identity unconfirmed", confidence !== null && confidence < 0.7 && "low extraction confidence"].filter(Boolean),
      });
    }
    return { label, matchedParticipant: matched, confidence, audioRef: track.audio_url || track.audio_path || null, segmentCount: (track.segments || track.transcript || []).length };
  });
  segments.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
  return { tracks: trackSummaries, segments, needsReview: segments.filter((s) => s.needsReview).length, engine: "phantom-sidecar" };
}
