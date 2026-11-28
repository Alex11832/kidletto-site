import { StreamingPcmQueue } from "./audio-queue.js";

// Live Call Listen player.
//
// Vapi supplies the stream format in its first JSON start message.
// Older transports may omit it, so the player:
//   1. uses format hints from JSON text frames if Vapi sends any;
//   2. otherwise auto-detects from the stream itself: byte rate over ~1.5 s
//      gives rate x channels, and the sample-correlation pattern tells mono
//      from interleaved stereo;
//   3. lets the operator override the format (persisted locally).
// Output is mixed to mono so both sides of the call are heard in both ears.
// The microphone is never requested.

export const STANDARD_RATES = [8000, 16000, 24000, 32000, 44100, 48000];

export const FORMAT_PRESETS = {
  auto: null,
  "pcm16-16000-1": { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
  "pcm16-16000-2": { encoding: "pcm_s16le", sampleRate: 16000, channels: 2 },
  "pcm16-8000-1": { encoding: "pcm_s16le", sampleRate: 8000, channels: 1 },
  "pcm16-8000-2": { encoding: "pcm_s16le", sampleRate: 8000, channels: 2 },
  "pcm16-24000-1": { encoding: "pcm_s16le", sampleRate: 24000, channels: 1 },
  "pcm16-48000-1": { encoding: "pcm_s16le", sampleRate: 48000, channels: 1 },
  "mulaw-8000-1": { encoding: "mulaw", sampleRate: 8000, channels: 1 },
};

export function describeFormat(f) {
  if (!f) return "detecting…";
  const enc = f.encoding === "mulaw" ? "μ-law" : "PCM16";
  return `${enc} ${f.sampleRate / 1000} kHz ${f.channels === 2 ? "stereo" : "mono"}`;
}

export function snapRate(rate) {
  let best = STANDARD_RATES[0];
  for (const r of STANDARD_RATES) if (Math.abs(r - rate) < Math.abs(best - rate)) best = r;
  return best;
}

// Evidence for interleaved stereo in a block of int16 samples.
//   ratio   = mean|s[i]-s[i+1]| / mean|s[i]-s[i+2]|
//             mono speech: neighbours are close  -> ratio < 1
//             stereo: s[i], s[i+1] are different channels -> ratio > 1
//   balance = min(E_even, E_odd) / max(E_even, E_odd)
//             stereo with one silent side -> ~0; mono -> ~1
export function channelEvidence(samples) {
  let d1 = 0;
  let d2 = 0;
  let eEven = 0;
  let eOdd = 0;
  let n = 0;
  for (let i = 0; i + 2 < samples.length; i += 2) {
    const a = samples[i];
    const b = samples[i + 1];
    const c = samples[i + 2];
    d1 += Math.abs(a - b);
    d2 += Math.abs(a - c);
    eEven += a * a;
    eOdd += b * b;
    n++;
  }
  if (n === 0) return { verdict: "unknown" };
  const rms = Math.sqrt((eEven + eOdd) / (2 * n));
  if (rms < 60) return { verdict: "silent", rms };
  const ratio = d1 / Math.max(1, d2);
  const balance = Math.min(eEven, eOdd) / Math.max(1, Math.max(eEven, eOdd));
  let verdict = "unknown";
  if (balance < 0.15 || ratio > 1.15) verdict = "stereo";
  else if (ratio < 0.9 && balance > 0.35) verdict = "mono";
  return { verdict, ratio, balance, rms };
}

// bytesPerSecond: measured stream byte rate. samples: Int16Array of stream data.
export function detectFormat({ bytesPerSecond, samples, fallback = { sampleRate: 16000, channels: 1 } }) {
  const evidence = samples && samples.length > 64 ? channelEvidence(samples) : { verdict: "unknown" };
  const channels = evidence.verdict === "stereo" ? 2 : evidence.verdict === "mono" ? 1 : null;
  if (!(bytesPerSecond > 0)) {
    return { encoding: "pcm_s16le", sampleRate: fallback.sampleRate, channels: channels || fallback.channels, confidence: "low", evidence };
  }
  if (channels) {
    return { encoding: "pcm_s16le", sampleRate: snapRate(bytesPerSecond / (2 * channels)), channels, confidence: "high", evidence };
  }
  // No channel evidence (e.g. silence): pick the most plausible voice format
  // matching the byte rate; 16 kHz PCM is Vapi's documented default.
  const hit = PREFERRED_FORMATS.find(([rate, ch]) => Math.abs(rate * ch * 2 - bytesPerSecond) / bytesPerSecond < 0.12);
  if (hit) return { encoding: "pcm_s16le", sampleRate: hit[0], channels: hit[1], confidence: "medium", evidence };
  return { encoding: "pcm_s16le", sampleRate: snapRate(bytesPerSecond / 2), channels: 1, confidence: "low", evidence };
}

const PREFERRED_FORMATS = [
  [16000, 1],
  [16000, 2],
  [8000, 1],
  [8000, 2],
  [24000, 1],
  [24000, 2],
  [48000, 1],
  [44100, 1],
  [48000, 2],
  [32000, 1],
];

// Looks for sample-rate / channel hints in a JSON text frame.
export function extractFormatHint(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 3) return null;
  const rate = Number(obj.sampleRate ?? obj.sample_rate ?? obj.sampleRateHz);
  const channels = Number(obj.channels ?? obj.numChannels ?? obj.channelCount ?? obj.num_channels);
  if (STANDARD_RATES.includes(rate)) {
    const enc = String(obj.encoding ?? obj.format ?? "").toLowerCase();
    return {
      encoding: enc.includes("mulaw") || enc.includes("ulaw") ? "mulaw" : "pcm_s16le",
      sampleRate: rate,
      channels: channels === 2 ? 2 : channels === 1 ? 1 : null,
    };
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") {
      const hint = extractFormatHint(value, depth + 1);
      if (hint) return hint;
    }
  }
  return null;
}

const MULAW_TABLE = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const u = ~i & 0xff;
    const sign = u & 0x80;
    const exponent = (u >> 4) & 0x07;
    const mantissa = u & 0x0f;
    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;
    table[i] = (sign ? -sample : sample) / 32768;
  }
  return table;
})();

// Decodes a byte block into mono float samples (channels mixed together).
export function decodeToMono(bytes, format) {
  if (format.encoding === "mulaw") {
    const frames = Math.floor(bytes.length / format.channels);
    const out = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      let sum = 0;
      for (let c = 0; c < format.channels; c++) sum += MULAW_TABLE[bytes[f * format.channels + c]];
      out[f] = sum / format.channels;
    }
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frameBytes = 2 * format.channels;
  const frames = Math.floor(bytes.byteLength / frameBytes);
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < format.channels; c++) sum += view.getInt16(f * frameBytes + c * 2, true) / 32768;
    out[f] = sum / format.channels;
  }
  return out;
}

function concat(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

const DETECT_SECONDS = 1.5;
const DETECT_MAX_SECONDS = 2;
const MAX_DETECT_BYTES = 768_000;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 8000];
const HANDSHAKE_TIMEOUT_MS = 15_000;
const NO_AUDIO_WARNING_MS = 15_000;
const NO_ACTIVITY_TIMEOUT_MS = 30_000;
const STABLE_STREAM_MS = 10_000;

function closeReason(code, reason = "") {
  if (code === 1008 && /unauthori[sz]ed/i.test(reason)) return "unauthorized";
  if (code === 1000) return "normal";
  if (code === 1001) return "going_away";
  if (code === 1011 || code === 1012 || code === 1013) return "server_error";
  if (code === 1006) return "network";
  return "unknown";
}

function sameFormat(a, b) {
  return a && b && a.encoding === b.encoding && a.sampleRate === b.sampleRate && a.channels === b.channels;
}

export class ListenPlayer {
  constructor({ url, formatKey = "auto", volume = 1, onState = () => {}, onFormat = () => {}, onDiagnostic = () => {}, shouldReconnect = () => true }) {
    this.url = url;
    this.formatKey = formatKey;
    this.volume = volume;
    this.onState = onState;
    this.onFormat = onFormat;
    this.onDiagnostic = onDiagnostic;
    this.shouldReconnect = shouldReconnect;
    this.stopped = true;
    this.attempt = 0;
    this.connection = 0;
    this.generation = 0;
    this.stream = 0;
    this.ws = null;
    this.ctx = null;
    this.gain = null;
    this.output = null;
    this.timer = null;
    this.watchdog = null;
    this.cachedFormat = null;
    this.format = null;
    this.backend = null;
    this.pendingChunks = [];
    this.pendingFrames = 0;
    this.pendingRate = 0;
    this.holding = false;
    this.bytesReceived = 0;
    this.connectionBytesReceived = 0;
    this.lastCloseCode = null;
    this.lastCloseReason = null;
    this.lastWasClean = null;
    this.lastCloseCause = null;
    this.playbackBase = { framesPlayed: 0, underruns: 0, droppedMs: 0 };
    this.playbackStats = { queueMs: 0, framesPlayed: 0, underruns: 0, droppedMs: 0 };
    this.startedAt = performance.now();
    this.resetStream();
  }

  diagnostic(event, extra = {}) {
    const stats = this.stats();
    try {
      this.onDiagnostic({
        event,
        connection: this.connection,
        elapsedMs: Math.round(performance.now() - this.startedAt),
        bytesReceived: stats.bytesReceived,
        framesPlayed: stats.framesPlayed,
        queueMs: Math.round(stats.queueMs),
        underruns: stats.underruns,
        droppedMs: Math.round(stats.droppedMs),
        contextState: stats.contextState,
        attempt: this.attempt,
        ...(this.backend ? { backend: this.backend } : {}),
        ...(this.format ? { formatSource: this.format.source, sampleRate: this.format.sampleRate, channels: this.format.channels } : {}),
        ...extra,
      });
    } catch {
      // Diagnostic reporting must never interrupt live audio.
    }
  }

  resetStream() {
    this.format = FORMAT_PRESETS[this.formatKey]
      ? { ...FORMAT_PRESETS[this.formatKey], source: "manual" }
      : this.cachedFormat ? { ...this.cachedFormat } : null;
    this.detectChunks = [];
    this.detectBytes = 0;
    this.detectFirstAt = null;
    this.detectFirstBytes = 0;
    this.lastDetectEval = 0;
    this.remainder = null;
    this.firstAudioAt = null;
    this.connectionBytesReceived = 0;
    this.openedAt = null;
    this.lastMessageAt = null;
    this.lastAudioAt = null;
    this.stallReported = false;
    this.playbackReported = false;
  }

  setState(state, detail) {
    this.state = state;
    this.onState(state, detail);
  }

  async start() {
    if (!this.stopped) return;
    this.stopped = false;
    const generation = ++this.generation;
    this.startedAt = performance.now();
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error("Web Audio is not available in this browser.");
    const ctx = new Ctx({ latencyHint: "interactive" });
    this.ctx = ctx;
    ctx.onstatechange = () => {
      if (this.ctx !== ctx || this.stopped) return;
      if (ctx.state === "running") this.flushPending();
      this.diagnostic("context");
    };
    // Autoplay can leave this promise pending until a future gesture. Keep
    // connecting so the stream and its diagnostic timeline are not blocked.
    void this.resume();
    if (this.stopped || this.generation !== generation || this.ctx !== ctx) return;
    this.gain = ctx.createGain();
    this.gain.gain.value = this.volume;
    this.gain.connect(ctx.destination);
    if (ctx.audioWorklet && typeof globalThis.AudioWorkletNode === "function") {
      try {
        await ctx.audioWorklet.addModule(new URL("./audio-worklet.js", import.meta.url), { credentials: "same-origin" });
        if (this.stopped || this.generation !== generation || this.ctx !== ctx) return;
        const output = new AudioWorkletNode(ctx, "vapi-listen-pcm", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
        output.port.onmessage = ({ data }) => {
          if (this.output !== output || data.stream !== this.stream || this.stopped) return;
          this.handlePlayback(data);
        };
        output.onprocessorerror = () => {
          if (this.output !== output || this.stopped) return;
          this.diagnostic("error", { cause: "processor_error" });
          this.stop("Audio processor failed. Start LISTEN again.");
        };
        this.output = output;
        this.backend = "worklet";
      } catch {
        if (this.stopped || this.generation !== generation || this.ctx !== ctx) return;
        this.diagnostic("error", { backend: "worklet", cause: "worklet_unavailable" });
      }
    }
    if (!this.output) {
      if (!ctx.createScriptProcessor) throw new Error("The audio player could not be initialized.");
      const output = ctx.createScriptProcessor(1024, 0, 1);
      output.onaudioprocess = ({ outputBuffer }) => {
        if (this.output !== output || this.stopped) return;
        if (!this.queue) {
          outputBuffer.getChannelData(0).fill(0);
          return;
        }
        const previous = this.queue.underruns;
        const written = this.queue.render(outputBuffer.getChannelData(0));
        this.handlePlayback({ event: written > 0 && !this.playbackReported ? "playback" : previous !== this.queue.underruns ? "buffer" : "stats", ...this.queue.stats() });
      };
      this.output = output;
      this.backend = "script-processor";
    }
    this.output.connect(this.gain);
    this.connect();
  }

  resetPlayback() {
    const stats = this.queue ? this.queue.stats() : this.playbackStats;
    this.playbackBase.framesPlayed += stats.framesPlayed;
    this.playbackBase.underruns += stats.underruns;
    this.playbackBase.droppedMs += stats.droppedMs + stats.queueMs + (this.pendingRate ? (this.pendingFrames / this.pendingRate) * 1000 : 0);
    this.playbackStats = { queueMs: 0, framesPlayed: 0, underruns: 0, droppedMs: 0 };
    this.queue = null;
    this.pendingChunks = [];
    this.pendingFrames = 0;
    this.pendingRate = 0;
    this.holding = false;
    this.stream++;
    this.playbackReported = false;
    if (this.backend === "worklet" && !this.format) this.output?.port.postMessage({ type: "reset", stream: this.stream });
    if (this.format && this.ctx) {
      if (this.backend === "worklet") {
        this.output?.port.postMessage({ type: "configure", stream: this.stream, sampleRate: this.format.sampleRate });
      } else {
        this.queue = new StreamingPcmQueue(this.format.sampleRate, this.ctx.sampleRate);
      }
    }
  }

  handlePlayback(data) {
    this.playbackStats = { queueMs: data.queueMs, framesPlayed: data.framesPlayed, underruns: data.underruns, droppedMs: data.droppedMs };
    if (data.event === "playback" && !this.playbackReported) {
      this.playbackReported = true;
      this.diagnostic("playback");
      if (this.ws?.readyState === 1) this.setState("connected");
    } else if (data.event === "buffer") {
      const now = performance.now();
      if (!this.lastBufferDiagnosticAt || now - this.lastBufferDiagnosticAt >= 1000) {
        this.lastBufferDiagnosticAt = now;
        this.diagnostic("buffer");
      }
    }
  }

  connect() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    clearInterval(this.watchdog);
    this.setState(this.connection > 0 ? "reconnecting" : "connecting");
    this.resetStream();
    this.resetPlayback();
    if (this.format) this.onFormat(this.format);
    this.connection++;
    this.connectAt = performance.now();
    this.diagnostic("connect");
    let ws;
    try { ws = new WebSocket(this.url); } catch {
      this.diagnostic("error");
      this.scheduleReconnect("error");
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws || this.stopped) return;
      this.openedAt = this.lastMessageAt = performance.now();
      this.setState("buffering");
      this.diagnostic("open", { connectMs: Math.round(this.openedAt - this.connectAt) });
    };
    ws.onmessage = ({ data }) => {
      if (this.ws !== ws || this.stopped) return;
      this.lastMessageAt = performance.now();
      if (typeof data === "string") this.onText(data);
      else if (data instanceof ArrayBuffer) this.onBinary(new Uint8Array(data));
    };
    ws.onerror = () => {
      if (this.ws === ws && !this.stopped) this.diagnostic("error");
    };
    ws.onclose = (event) => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      clearInterval(this.watchdog);
      this.lastCloseCode = event.code;
      this.lastCloseReason = closeReason(event.code, event.reason);
      this.lastWasClean = event.wasClean === true;
      this.lastCloseCause = null;
      this.diagnostic("close", { closeCode: this.lastCloseCode, closeReason: this.lastCloseReason, wasClean: this.lastWasClean });
      this.scheduleReconnect(event.code === 1000 ? "closed" : "lost");
    };
    this.watchdog = setInterval(() => this.checkConnection(ws), 1000);
  }

  checkConnection(ws) {
    if (this.stopped || this.ws !== ws) return;
    const now = performance.now();
    const connecting = this.openedAt === null;
    const gap = now - (this.lastAudioAt ?? this.openedAt ?? this.connectAt);
    if (!connecting && gap >= NO_AUDIO_WARNING_MS && !this.stallReported) {
      this.stallReported = true;
      this.diagnostic("stall", { gapMs: Math.round(gap), cause: "no_audio" });
    }
    const timedOut = connecting ? now - this.connectAt >= HANDSHAKE_TIMEOUT_MS : now - this.lastMessageAt >= NO_ACTIVITY_TIMEOUT_MS;
    if (!timedOut) return;
    const cause = connecting ? "handshake_timeout" : "inactivity_timeout";
    this.diagnostic("stall", { gapMs: Math.round(now - (this.lastMessageAt ?? this.connectAt)), cause });
    this.ws = null;
    clearInterval(this.watchdog);
    this.lastCloseCode = 4000;
    this.lastCloseReason = "unknown";
    this.lastWasClean = false;
    this.lastCloseCause = cause;
    this.diagnostic("close", { closeCode: 4000, closeReason: "unknown", wasClean: false, cause });
    try { ws.close(4000, "listen stream timeout"); } catch { /* Already closed. */ }
    this.scheduleReconnect("lost");
  }

  scheduleReconnect(reason) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    if (!this.shouldReconnect() || this.attempt >= RECONNECT_DELAYS_MS.length) {
      this.stopped = true;
      this.closeAudio();
      this.setState(reason === "closed" ? "disconnected" : "error", reason === "closed" ? "Stream closed" : "Listen stream lost");
      return;
    }
    const delay = RECONNECT_DELAYS_MS[this.attempt++];
    this.diagnostic("retry");
    this.setState("reconnecting", `retry in ${Math.round(delay / 1000)}s`);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  setFormat(format) {
    const changed = !sameFormat(this.format, format);
    this.format = format;
    if (format.source === "stream" || (format.source === "auto" && format.confidence !== "low")) this.cachedFormat = { ...format };
    if (changed) {
      this.remainder = null;
      this.resetPlayback();
      if (this.ws?.readyState === 1) this.setState("buffering");
    }
    this.onFormat(format);
    this.diagnostic("format");
    this.flushDetection();
  }

  onText(text) {
    let obj;
    try { obj = JSON.parse(text); } catch { return; }
    // Other call events can embed transcriber/voice sample rates. They are
    // not the listen format and must never change playback configuration.
    if (obj.type !== "start" && !obj.audioFormat) return;
    const hint = extractFormatHint(obj);
    // A saved manual override is only a fallback for older headerless streams.
    // An explicit start format describes the bytes actually arriving now.
    if (hint && (this.formatKey === "auto" || hint.channels)) this.setFormat({ ...hint, channels: hint.channels || this.format?.channels || 1, source: "stream" });
  }

  onBinary(bytes) {
    if (!bytes.length || this.stopped) return;
    const now = performance.now();
    this.bytesReceived += bytes.length;
    this.connectionBytesReceived += bytes.length;
    this.lastAudioAt = now;
    this.stallReported = false;
    if (this.firstAudioAt === null) {
      this.firstAudioAt = now;
      this.diagnostic("first_audio", { firstAudioMs: Math.round(now - this.connectAt) });
    } else if (now - this.firstAudioAt >= STABLE_STREAM_MS) {
      this.attempt = 0;
    }
    if (!this.format) {
      if (this.detectFirstAt === null) {
        this.detectFirstAt = now;
        this.detectFirstBytes = bytes.length;
      }
      this.detectChunks.push(bytes);
      this.detectBytes += bytes.length;
      const elapsed = (now - this.detectFirstAt) / 1000;
      if ((elapsed >= DETECT_SECONDS && now - this.lastDetectEval >= 250) || this.detectBytes >= MAX_DETECT_BYTES) {
        this.lastDetectEval = now;
        const all = concat(this.detectChunks, this.detectBytes);
        const bytesPerSecond = elapsed > 0 ? (this.detectBytes - this.detectFirstBytes) / elapsed : 0;
        const offset = Math.max(0, all.length - Math.floor(bytesPerSecond)) & ~3;
        const samples = new Int16Array(all.buffer, offset, (all.length - offset) >> 1);
        const detected = detectFormat({ bytesPerSecond, samples });
        if (detected.confidence === "low" && elapsed < DETECT_MAX_SECONDS && this.detectBytes < MAX_DETECT_BYTES) return;
        this.setFormat({ ...detected, source: "auto" });
      }
      return;
    }
    this.play(bytes);
  }

  flushDetection() {
    if (!this.detectChunks.length || !this.format) return;
    const all = concat(this.detectChunks, this.detectBytes);
    this.detectChunks = [];
    this.detectBytes = 0;
    // Preserve the beginning. The PCM queue alone enforces its documented
    // two-second bound; every necessary overflow is counted in diagnostics.
    this.play(all);
  }

  play(bytes) {
    if (!this.ctx || !this.format || this.stopped) return;
    const frame = this.format.channels * (this.format.encoding === "mulaw" ? 1 : 2);
    let data = bytes;
    if (this.remainder) {
      data = concat([this.remainder, bytes], this.remainder.length + bytes.length);
      this.remainder = null;
    }
    const extra = data.length % frame;
    if (extra) {
      this.remainder = data.slice(data.length - extra);
      data = data.subarray(0, data.length - extra);
    }
    if (!data.length) return;
    const samples = decodeToMono(data, this.format);
    if (this.ctx.state !== "running") {
      this.holdSamples(samples);
      return;
    }
    this.flushPending();
    this.enqueueSamples(samples);
  }

  holdSamples(samples) {
    // A suspended worklet may stop consuming its MessagePort. Keep its
    // pending audio here instead, with the same two-second memory bound.
    if (!this.holding) {
      this.resetPlayback();
      this.holding = true;
    }
    this.pendingRate = this.format.sampleRate;
    this.pendingChunks.push(samples);
    this.pendingFrames += samples.length;
    let discard = Math.max(0, this.pendingFrames - this.pendingRate * 2);
    const dropped = discard;
    while (discard > 0) {
      const first = this.pendingChunks[0];
      const count = Math.min(discard, first.length);
      if (count === first.length) this.pendingChunks.shift();
      else this.pendingChunks[0] = first.slice(count);
      this.pendingFrames -= count;
      discard -= count;
    }
    if (dropped) {
      this.playbackBase.droppedMs += (dropped / this.pendingRate) * 1000;
      const now = performance.now();
      if (!this.lastBufferDiagnosticAt || now - this.lastBufferDiagnosticAt >= 1000) {
        this.lastBufferDiagnosticAt = now;
        this.diagnostic("buffer");
      }
    }
  }

  flushPending() {
    if (this.ctx?.state !== "running" || !this.output || !this.format || this.stopped) return;
    const pending = this.pendingChunks;
    this.pendingChunks = [];
    this.pendingFrames = 0;
    this.pendingRate = 0;
    this.holding = false;
    for (const samples of pending) this.enqueueSamples(samples);
  }

  enqueueSamples(samples) {
    if (this.backend === "worklet") {
      this.output.port.postMessage({ type: "samples", stream: this.stream, samples }, [samples.buffer]);
    } else if (this.queue) {
      const dropped = this.queue.droppedSamples;
      this.queue.push(samples);
      this.handlePlayback({ event: dropped !== this.queue.droppedSamples ? "buffer" : "stats", ...this.queue.stats() });
    }
  }

  stats() {
    const playback = this.queue ? this.queue.stats() : this.playbackStats;
    return {
      bytesReceived: this.bytesReceived,
      connectionBytesReceived: this.connectionBytesReceived,
      firstAudioMs: this.firstAudioAt === null ? null : Math.round(this.firstAudioAt - this.connectAt),
      framesPlayed: this.playbackBase.framesPlayed + playback.framesPlayed,
      queueMs: playback.queueMs + (this.pendingRate ? (this.pendingFrames / this.pendingRate) * 1000 : 0),
      underruns: this.playbackBase.underruns + playback.underruns,
      droppedMs: this.playbackBase.droppedMs + playback.droppedMs,
      contextState: this.ctx ? this.ctx.state : "closed",
      format: this.format,
      backend: this.backend,
      connections: this.connection,
      reconnects: Math.max(0, this.connection - 1),
      lastCloseCode: this.lastCloseCode,
      lastCloseReason: this.lastCloseReason,
      lastWasClean: this.lastWasClean,
      lastCloseCause: this.lastCloseCause,
    };
  }

  setVolume(volume) {
    this.volume = volume;
    if (this.gain) this.gain.gain.value = volume;
  }

  resume() {
    const ctx = this.ctx;
    if (!ctx || this.stopped || (ctx.state !== "suspended" && ctx.state !== "interrupted")) return Promise.resolve();
    const failed = () => {
      if (this.ctx === ctx && !this.stopped) this.diagnostic("error", { cause: "playback_resume_failed" });
    };
    try { return Promise.resolve(ctx.resume()).catch(failed); } catch { failed(); return Promise.resolve(); }
  }

  setFormatKey(formatKey) {
    this.formatKey = formatKey in FORMAT_PRESETS ? formatKey : "auto";
    this.cachedFormat = null;
    this.format = FORMAT_PRESETS[this.formatKey] ? { ...FORMAT_PRESETS[this.formatKey], source: "manual" } : null;
    this.detectChunks = [];
    this.detectBytes = 0;
    this.detectFirstAt = null;
    this.detectFirstBytes = 0;
    this.lastDetectEval = 0;
    this.remainder = null;
    this.resetPlayback();
    if (this.ws?.readyState === 1) this.setState("buffering");
    if (this.format) {
      this.onFormat(this.format);
      this.diagnostic("format");
    }
  }

  closeAudio() {
    clearInterval(this.watchdog);
    this.pendingChunks = [];
    this.pendingFrames = 0;
    this.pendingRate = 0;
    this.queue = null;
    if (this.output) {
      this.output.disconnect();
      if (this.output.port) {
        this.output.port.onmessage = null;
        this.output.port.close();
      }
      this.output.onaudioprocess = null;
      this.output.onprocessorerror = null;
      this.output = null;
    }
    if (this.ctx) {
      this.ctx.onstatechange = null;
      this.ctx.close().catch(() => {});
      this.ctx = null;
      this.gain = null;
    }
  }

  stop(reason = "stopped") {
    this.diagnostic("stop");
    this.stopped = true;
    this.generation++;
    clearTimeout(this.timer);
    clearInterval(this.watchdog);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.close(1000, "operator stopped listening"); } catch { /* Already closed. */ }
    }
    this.closeAudio();
    this.setState("disconnected", reason);
  }
}
