// Structured logs (secret-redacted), counters, Prometheus text, health.
const SECRET_KEY = /(api[_-]?key|token|secret|password|authorization|cookie)/i;

export function redact(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
  return out;
}

export class Metrics {
  constructor() { this.counters = new Map(); this.latency = new Map(); }
  inc(name, labels = {}, by = 1) {
    const key = `${name}|${Object.entries(labels).sort().map(([k, v]) => `${k}=${v}`).join(",")}`;
    this.counters.set(key, (this.counters.get(key) || 0) + by);
  }
  observe(name, ms) {
    const entry = this.latency.get(name) || { count: 0, sum: 0, max: 0 };
    entry.count += 1; entry.sum += ms; entry.max = Math.max(entry.max, ms);
    this.latency.set(name, entry);
  }
  prometheus() {
    const lines = [];
    for (const [key, value] of this.counters) {
      const [name, labels] = key.split("|");
      lines.push(`${name}${labels ? `{${labels.split(",").map((l) => { const [k, v] = l.split("="); return `${k}="${String(v).replace(/"/g, "")}"`; }).join(",")}}` : ""} ${value}`);
    }
    for (const [name, e] of this.latency) {
      lines.push(`${name}_count ${e.count}`, `${name}_sum_ms ${Math.round(e.sum)}`, `${name}_max_ms ${Math.round(e.max)}`);
    }
    return lines.join("\n") + "\n";
  }
  snapshot() {
    return { counters: Object.fromEntries(this.counters), latency: Object.fromEntries(this.latency) };
  }
}

export function createLogger({ sink = (line) => console.log(line), service = "zoom-action-follow-through" } = {}) {
  const write = (level, msg, fields = {}) =>
    sink(JSON.stringify({ ts: new Date().toISOString(), level, service, msg, ...redact(fields) }));
  return {
    info: (msg, fields) => write("info", msg, fields),
    warn: (msg, fields) => write("warn", msg, fields),
    error: (msg, fields) => write("error", msg, fields),
  };
}
