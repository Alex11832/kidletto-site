// Technical listen telemetry only. Never accept free-form strings: a socket
// close reason, URL or accidental transcript must not enter operational logs.
import { HttpError } from "./http.js";

const EVENTS = new Set(["connect", "open", "first_audio", "format", "close", "error", "retry", "stall", "playback", "stop", "context", "buffer"]);
const NUMBERS = new Set(["connection", "elapsedMs", "connectMs", "firstAudioMs", "bytesReceived", "framesPlayed", "queueMs", "underruns", "droppedMs", "gapMs", "closeCode", "sampleRate", "channels", "attempt"]);
const ENUMS = {
  closeReason: new Set(["normal", "unauthorized", "going_away", "server_error", "network", "unknown"]),
  contextState: new Set(["running", "suspended", "interrupted", "closed"]),
  formatSource: new Set(["stream", "manual", "auto", "cached"]),
  backend: new Set(["worklet", "script-processor"]),
  cause: new Set(["handshake_timeout", "inactivity_timeout", "no_audio", "worklet_unavailable", "processor_error", "playback_resume_failed"]),
};
const BOOLEANS = ["wasClean", "online", "hidden"];
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WINDOW_MS = 60_000;

export function sanitizeListenEvent(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !EVENTS.has(input.event)) {
    throw new HttpError(400, "invalid_listen_diagnostics", "Unknown listen diagnostic event.");
  }
  const result = { event: input.event };
  for (const key of NUMBERS) {
    const value = input[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e12) result[key] = Math.round(value * 100) / 100;
  }
  for (const [key, values] of Object.entries(ENUMS)) if (values.has(input[key])) result[key] = input[key];
  for (const key of BOOLEANS) if (typeof input[key] === "boolean") result[key] = input[key];
  return result;
}

export function validateListenDiagnostics(body) {
  if (!SESSION_ID.test(body?.sessionId || "") || typeof body.sessionId !== "string") {
    throw new HttpError(400, "invalid_listen_diagnostics", "A listen session UUID is required.");
  }
  if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > 12) {
    throw new HttpError(400, "invalid_listen_diagnostics", "Send between 1 and 12 listen diagnostic events.");
  }
  return { sessionId: body.sessionId.toLowerCase(), events: body.events.map(sanitizeListenEvent) };
}

// Best-effort per-isolate protection, not a distributed quota. Both identity
// and session limits prevent a diagnostic loop flooding logs. Bounded maps
// expire after one minute and retain at most 256 identities / 512 sessions.
export class ListenDiagnosticLimiter {
  constructor() {
    this.identities = new Map();
    this.sessions = new Map();
  }

  take(identity, sessionId, count, now = Date.now()) {
    for (const entries of [this.identities, this.sessions]) {
      for (const [key, entry] of entries) if (now - entry.at >= WINDOW_MS) entries.delete(key);
    }
    const identityKey = String(identity || "operator");
    const sessionKey = `${identityKey}:${sessionId}`;
    const checks = [[this.identities, identityKey, 600, 256], [this.sessions, sessionKey, 120, 512]];
    for (const [entries, key, limit, maxEntries] of checks) {
      const entry = entries.get(key);
      if ((entry?.count || 0) + count > limit || (!entry && entries.size >= maxEntries)) return false;
    }
    for (const [entries, key] of checks) {
      const entry = entries.get(key);
      entries.set(key, { at: entry?.at ?? now, count: (entry?.count || 0) + count });
    }
    return true;
  }
}

// The timeout applies only to opening the upgrade. Clearing the timer after
// fetch resolves is essential: an AbortSignal.timeout would remain live and
// could abort a healthy spliced WebSocket later.
export async function openListenUpstream(url, headers, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
