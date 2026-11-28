// Bounded technical history. Never accepts audio, transcripts, URLs or raw
// server error text. Reporting runs independently from playback and controls.
const EVENTS = new Set(["connect", "open", "first_audio", "format", "close", "error", "retry", "stall", "playback", "stop", "context", "buffer"]);
const NUMBERS = ["connection", "elapsedMs", "connectMs", "firstAudioMs", "bytesReceived", "framesPlayed", "queueMs", "underruns", "droppedMs", "gapMs", "closeCode", "sampleRate", "channels", "attempt"];
const ENUMS = {
  closeReason: ["normal", "unauthorized", "going_away", "server_error", "network", "unknown"],
  contextState: ["running", "suspended", "interrupted", "closed"],
  formatSource: ["stream", "manual", "auto", "cached"],
  backend: ["worklet", "scheduled", "script-processor"],
  cause: ["handshake_timeout", "inactivity_timeout", "no_audio", "worklet_unavailable", "processor_error", "playback_resume_failed"],
};

export function cleanDiagnostic(value) {
  if (!value || !EVENTS.has(value.event)) return null;
  const clean = { event: value.event };
  for (const key of NUMBERS) {
    if (typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0) clean[key] = Math.min(1e12, Math.round(value[key] * 100) / 100);
  }
  for (const [key, allowed] of Object.entries(ENUMS)) if (allowed.includes(value[key])) clean[key] = value[key];
  for (const key of ["wasClean", "online", "hidden"]) if (typeof value[key] === "boolean") clean[key] = value[key];
  return clean;
}

export class ListenDiagnostics {
  constructor({ callId, send, onUpdate = () => {}, sessionId = globalThis.crypto.randomUUID(), environment = () => ({ online: navigator.onLine, hidden: document.hidden }) }) {
    this.callId = callId;
    this.sessionId = sessionId;
    this.startedAt = new Date().toISOString();
    this.send = send;
    this.onUpdate = onUpdate;
    this.environment = environment;
    this.events = [];
    this.pending = [];
    this.omitted = 0;
    this.connections = 0;
    this.firstClose = null;
    this.firstAudio = null;
    this.timer = null;
    this.sending = false;
    this.finished = false;
    this.deliveryFailed = false;
    this.deliveryFailures = 0;
    this.lastBufferAt = -Infinity;
  }

  record(value) {
    const event = cleanDiagnostic({ ...value, ...this.environment() });
    if (!event) return;
    const entry = { at: new Date().toISOString(), ...event };
    this.events.push(entry);
    if (event.event === "connect") this.connections++;
    if (event.event === "close" && !this.firstClose) this.firstClose = entry;
    if (event.event === "first_audio" && !this.firstAudio) this.firstAudio = entry;
    if (this.events.length > 200) { this.events.shift(); this.omitted++; }
    // Buffer reports may arrive every second; remote logs need only occasional
    // samples. Connection and close evidence always take priority.
    if (event.event !== "buffer" || Date.now() - this.lastBufferAt >= 10000) {
      if (event.event === "buffer") this.lastBufferAt = Date.now();
      if (this.pending.length >= 60) this.pending.shift();
      this.pending.push(event);
    }
    this.onUpdate();
    this.schedule(event.event === "close" || event.event === "stop" ? 0 : 1500);
  }

  schedule(delay) {
    if (this.finished) return;
    if (this.timer !== null) {
      if (delay !== 0) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delay);
  }

  async flush() {
    if (this.sending || !this.pending.length) return;
    this.sending = true;
    const events = this.pending.splice(0, 12);
    try {
      await this.send(this.callId, { sessionId: this.sessionId, events });
      this.deliveryFailed = false;
      this.deliveryFailures = 0;
    } catch {
      // Keep the local downloadable report; a telemetry failure must never
      // interrupt the call or create an unbounded background retry loop.
      this.deliveryFailed = true;
      this.deliveryFailures++;
      this.pending = [...events, ...this.pending].slice(0, 60);
    } finally {
      this.sending = false;
      this.onUpdate();
      if (this.pending.length && !this.deliveryFailed) {
        if (this.finished) void this.flush();
        else this.schedule(1500);
      } else if (this.pending.length && this.deliveryFailures <= 2) this.schedule(5000);
    }
  }

  finish() {
    this.finished = true;
    clearTimeout(this.timer);
    this.timer = null;
    void this.flush();
  }

  summary() {
    const close = this.firstClose;
    const first = this.firstAudio;
    const parts = [`${Math.max(0, this.connections - 1)} reconnects`];
    if (first?.firstAudioMs !== undefined) parts.push(`first audio ${(first.firstAudioMs / 1000).toFixed(2)}s`);
    if (close?.closeCode !== undefined) parts.push(`First close ${close.closeCode}${close.cause || close.closeReason ? ` (${close.cause || close.closeReason})` : ""}`);
    if (this.deliveryFailed) parts.push("report kept on this device");
    return parts.join(" · ");
  }

  report() {
    return { version: 1, sessionId: this.sessionId, callId: this.callId, startedAt: this.startedAt, connections: this.connections, firstClose: this.firstClose && { ...this.firstClose }, firstAudio: this.firstAudio && { ...this.firstAudio }, omitted: this.omitted, events: this.events.map((event) => ({ ...event })) };
  }
}
