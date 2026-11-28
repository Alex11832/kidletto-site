import { test } from "node:test";
import assert from "node:assert/strict";
import { ListenPlayer } from "../../../vapi-control/js/audio.js";
import { StreamingPcmQueue } from "../../../vapi-control/js/audio-queue.js";

function pcm(samples) {
  return new Uint8Array(Int16Array.from(samples).buffer);
}

function fixture(t, { worklet = false, resume, loadModule } = {}) {
  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  const contexts = [];
  const sockets = [];
  const outputs = [];
  const diagnostics = [];
  class FakeOutput {
    constructor() {
      this.messages = [];
      this.port = { postMessage: (message) => this.messages.push(message), close: () => { this.port.closed = true; } };
      outputs.push(this);
    }
    connect() {}
    disconnect() { this.disconnected = true; }
    render(count) {
      const output = new Float32Array(count);
      this.onaudioprocess({ outputBuffer: { getChannelData: () => output } });
      return output;
    }
  }
  class FakeContext {
    constructor() {
      this.sampleRate = 48000;
      this.state = resume ? "suspended" : "running";
      this.destination = {};
      if (worklet) this.audioWorklet = { addModule: loadModule || (async () => {}) };
      contexts.push(this);
    }
    resume() { return resume(); }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createScriptProcessor() { return new FakeOutput(); }
    close() { this.state = "closed"; return Promise.resolve(); }
  }
  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    message(data) { this.onmessage({ data }); }
    remoteClose(code, reason = "", wasClean = true) { this.readyState = 3; this.onclose({ code, reason, wasClean }); }
    close(code, reason) { this.readyState = 3; this.closedWith = { code, reason }; }
  }
  const originals = new Map();
  const override = (key, value) => {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  override("window", { AudioContext: FakeContext });
  override("WebSocket", FakeWebSocket);
  override("AudioWorkletNode", worklet ? FakeOutput : undefined);
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback, delay) => { const id = nextTimer++; timers.set(id, { callback, delay }); return id; });
  t.mock.method(globalThis, "clearTimeout", (id) => timers.delete(id));
  t.mock.method(globalThis, "setInterval", (callback, delay) => { const id = nextTimer++; timers.set(id, { callback, delay, interval: true }); return id; });
  t.mock.method(globalThis, "clearInterval", (id) => timers.delete(id));
  const player = new ListenPlayer({ url: "wss://console.invalid/vapi-control/api/calls/test/listen", onDiagnostic: (event) => diagnostics.push(event) });
  t.after(() => {
    player.stop();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return {
    player, contexts, sockets, outputs, diagnostics, timers,
    advance(ms) { now += ms; },
    retry() {
      const entry = [...timers.entries()].find(([, timer]) => !timer.interval);
      assert.ok(entry, "reconnect scheduled");
      timers.delete(entry[0]);
      now += entry[1].delay;
      entry[1].callback();
    },
  };
}

test("packet bursts remain one ordered queue without overlapping playback", () => {
  const queue = new StreamingPcmQueue(16000, 16000);
  for (let packet = 0; packet < 40; packet++) {
    queue.push(Float32Array.from({ length: 320 }, (_, i) => (packet * 320 + i) / 16000));
  }
  const output = new Float32Array(12000);
  assert.equal(queue.render(output), 12000);
  for (let i = 0; i < output.length; i++) assert.ok(Math.abs(output[i] - i / 16000) < 1e-7, `sample ${i} remains ordered`);
  assert.equal(queue.stats().underruns, 0);
  assert.equal(queue.stats().droppedMs, 0);
});

test("linear resampling stays continuous across packet and render boundaries", () => {
  const queue = new StreamingPcmQueue(16000, 48000, { targetSeconds: 0.001 });
  const source = Float32Array.from({ length: 4000 }, (_, i) => i / 10000);
  for (let offset = 0; offset < source.length; offset += 137) queue.push(source.subarray(offset, offset + 137));
  let sample = 0;
  while (queue.playing || queue.length >= queue.target) {
    const block = new Float32Array(128);
    const written = queue.render(block);
    for (let i = 0; i < written; i++, sample++) {
      if (queue.playing || i < written - 240) assert.ok(Math.abs(block[i] - sample / 30000) < 1e-7, `resampled frame ${sample}`);
    }
  }
  assert.ok(sample >= 11996 && sample <= 11998);
});

test("resampling also preserves sequence when the source rate exceeds device rate", () => {
  const queue = new StreamingPcmQueue(48000, 44100, { targetSeconds: 0.001 });
  queue.push(Float32Array.from({ length: 12000 }, (_, i) => i / 20000));
  const output = new Float32Array(10000);
  assert.equal(queue.render(output), output.length);
  for (let i = 0; i < output.length; i++) assert.ok(Math.abs(output[i] - (i * 48000) / (44100 * 20000)) < 1e-7);
});

test("underrun waits for a fresh jitter buffer and counts once per starvation", () => {
  const queue = new StreamingPcmQueue(8000, 8000);
  const output = new Float32Array(128);
  queue.push(new Float32Array(1000).fill(0.25));
  assert.equal(queue.render(output), 0);
  assert.equal(queue.stats().underruns, 0);
  queue.push(new Float32Array(1000).fill(0.25));
  assert.equal(queue.render(new Float32Array(2048)), 1999);
  assert.equal(queue.stats().underruns, 1);
  for (let i = 0; i < 20; i++) assert.equal(queue.render(output), 0);
  assert.equal(queue.stats().underruns, 1);
});

test("overflow is bounded at two seconds and counts only the discarded samples", () => {
  const queue = new StreamingPcmQueue(8000, 8000);
  queue.push(new Float32Array(12000).fill(0.1));
  queue.push(new Float32Array(8000).fill(0.2));
  assert.equal(queue.stats().queueMs, 2000);
  assert.equal(queue.stats().droppedMs, 500);
  const output = new Float32Array(8000);
  queue.render(output);
  assert.ok(Math.abs(output[0] - 0.1) < 1e-7);
  assert.ok(Math.abs(output[7999] - 0.1) < 1e-7);
  queue.render(output);
  assert.ok(Math.abs(output[0] - 0.2) < 1e-7);
});

test("initial format detection preserves all buffered audio within the queue bound", async (t) => {
  const f = fixture(t);
  await f.player.start();
  const ws = f.sockets[0];
  ws.open();
  assert.equal(f.player.state, "buffering", "an open socket is not reported as audible playback");
  ws.message(pcm([1000, 1000]).buffer);
  f.advance(1500);
  ws.message(pcm(new Array(24000).fill(1000)).buffer);
  assert.equal(f.player.format.sampleRate, 16000);
  assert.equal(f.player.format.channels, 1);
  assert.equal(f.player.queue.length, 24002, "the opening samples were not discarded");
  assert.equal(f.player.stats().droppedMs, 0);
  const output = f.outputs[0].render(128);
  assert.ok(output.every((sample) => sample > 0));
  assert.equal(f.player.state, "connected");
});

test("reconnect retains confirmed format and cumulative byte/playback counters", async (t) => {
  const f = fixture(t);
  await f.player.start();
  const first = f.sockets[0];
  first.open();
  first.message(JSON.stringify({ type: "start", sampleRate: 16000, channels: 2, encoding: "linear16" }));
  first.message(pcm(new Array(10000).fill(1000)).buffer);
  f.outputs[0].render(1024);
  const before = f.player.stats();
  first.remoteClose(1006, "private transport URL must never be copied", false);
  f.retry();
  const second = f.sockets[1];
  second.open();
  assert.equal(f.player.stats().connectionBytesReceived, 0);
  assert.equal(f.player.format.sampleRate, 16000);
  assert.equal(f.player.format.channels, 2);
  assert.equal(f.player.stats().framesPlayed, before.framesPlayed);
  second.message(pcm([1000, 0, 1000, 0]).buffer);
  assert.equal(f.player.detectBytes, 0, "known format is used immediately");
  assert.equal(f.player.stats().bytesReceived, before.bytesReceived + 8);
  assert.equal(f.player.stats().connectionBytesReceived, 8);
  assert.equal(f.player.stats().reconnects, 1);
});

test("new start metadata supersedes the cached format but unrelated event rates do not", async (t) => {
  const f = fixture(t);
  await f.player.start();
  f.sockets[0].open();
  f.player.onText(JSON.stringify({ type: "start", sampleRate: 16000, channels: 1 }));
  f.sockets[0].remoteClose(1006);
  f.retry();
  f.sockets[1].open();
  f.player.onText(JSON.stringify({ type: "conversation-update", voice: { sampleRate: 48000 } }));
  assert.equal(f.player.format.sampleRate, 16000);
  f.player.onText(JSON.stringify({ type: "start", encoding: "linear16", sampleRate: 8000, channels: 2 }));
  assert.deepEqual([f.player.format.sampleRate, f.player.format.channels, f.player.format.source], [8000, 2, "stream"]);
});

test("close diagnostics preserve code and safe reason without raw provider text", async (t) => {
  const f = fixture(t);
  await f.player.start();
  f.sockets[0].open();
  f.sockets[0].remoteClose(1008, "Unauthorized token=super-secret", true);
  const close = f.diagnostics.find((event) => event.event === "close");
  assert.equal(close.closeCode, 1008);
  assert.equal(close.closeReason, "unauthorized");
  assert.equal(close.wasClean, true);
  assert.ok(!JSON.stringify(f.diagnostics).includes("super-secret"));
});

test("short opens do not reset backoff; useful stable audio does", async (t) => {
  const f = fixture(t);
  await f.player.start();
  f.sockets[0].open();
  f.sockets[0].remoteClose(1006);
  f.retry();
  f.sockets[1].open();
  assert.equal(f.player.attempt, 1);
  f.sockets[1].remoteClose(1006);
  assert.equal(f.player.attempt, 2);
  f.retry();
  f.sockets[2].open();
  f.sockets[2].message(pcm([1]).buffer);
  f.advance(10001);
  f.sockets[2].message(pcm([1]).buffer);
  assert.equal(f.player.attempt, 0);
});

test("watchdog recovers a stuck handshake but does not reconnect active silent audio", async (t) => {
  const f = fixture(t);
  await f.player.start();
  const stuck = f.sockets[0];
  f.advance(15001);
  f.player.checkConnection(stuck);
  assert.equal(stuck.closedWith.code, 4000);
  assert.equal(f.player.state, "reconnecting");
  const close = f.diagnostics.find((event) => event.event === "close");
  assert.equal(close.closeCode, 4000);
  assert.equal(close.cause, "handshake_timeout");
  f.retry();
  const active = f.sockets[1];
  active.open();
  for (let i = 0; i < 60; i++) {
    f.advance(1000);
    active.message(pcm(new Array(16000).fill(0)).buffer);
    f.player.checkConnection(active);
  }
  assert.equal(f.player.ws, active);
  assert.equal(active.closedWith, undefined);
});

test("audio absence is reported while live JSON events prevent unnecessary reconnect", async (t) => {
  const f = fixture(t);
  await f.player.start();
  const ws = f.sockets[0];
  ws.open();
  for (let i = 0; i < 40; i++) {
    f.advance(1000);
    ws.message('{"type":"speech-update"}');
    f.player.checkConnection(ws);
  }
  assert.equal(f.player.ws, ws);
  assert.equal(f.diagnostics.filter((event) => event.event === "stall").length, 1);
});

test("manual format change does not erase live socket activity timestamps", async (t) => {
  const f = fixture(t);
  await f.player.start();
  const ws = f.sockets[0];
  ws.open();
  f.advance(20000);
  ws.message('{"type":"speech-update"}');
  f.player.setFormatKey("pcm16-8000-1");
  f.player.checkConnection(ws);
  assert.equal(f.player.ws, ws);
  assert.equal(f.player.format.source, "manual");
  f.player.onText('{"type":"start","sampleRate":16000,"channels":2}');
  assert.equal(f.player.format.sampleRate, 16000, "authoritative stream format overrides stale manual settings");
  assert.equal(f.player.format.channels, 2);
});

test("bursty delivery increases the buffer only after starvation and caps at 750ms", () => {
  const queue = new StreamingPcmQueue(8000, 8000);
  assert.equal(queue.target, 2000);
  for (let i = 0; i < 10; i++) {
    queue.push(new Float32Array(queue.target + 1).fill(0.5));
    const output = new Float32Array(8000);
    const written = queue.render(output);
    assert.ok(written > 0);
    assert.equal(output[written - 1], 0, "audible tail fades to silence");
  }
  assert.equal(queue.target, 6000);
  assert.equal(queue.underruns, 10);
  assert.equal(queue.stats().droppedMs, 0);
});

test("simultaneous stereo speech is mixed without clipping", async () => {
  const { decodeToMono } = await import("../../../vapi-control/js/audio.js");
  assert.equal(decodeToMono(pcm([24576, 24576]), { encoding: "pcm_s16le", channels: 2 })[0], 0.75);
});

test("pending AudioContext resume neither blocks connection nor resurrects a stopped player", async (t) => {
  let resolve;
  const f = fixture(t, { resume: () => new Promise((done) => { resolve = done; }) });
  const starting = f.player.start();
  await starting;
  assert.equal(f.sockets.length, 1, "the browser autoplay promise does not block connecting");
  f.player.stop();
  resolve();
  await Promise.resolve();
  assert.equal(f.sockets.length, 1, "no late socket was opened");
  assert.equal(f.sockets[0].closedWith.code, 1000);
  assert.equal(f.contexts[0].state, "closed");
  assert.equal(f.outputs[0].disconnected, true);
});

test("a gesture can resume the player's suspended context after initial start", async (t) => {
  let attempts = 0;
  const f = fixture(t, { resume: () => { attempts++; return Promise.resolve(); } });
  await f.player.start();
  assert.equal(attempts, 1);
  f.contexts[0].state = "interrupted";
  await f.player.resume();
  assert.equal(attempts, 2);
  f.player.stop();
  await f.player.resume();
  assert.equal(attempts, 2);
});

test("stop during pending worklet loading releases context and prevents late output", async (t) => {
  let resolve;
  const f = fixture(t, { worklet: true, loadModule: () => new Promise((done) => { resolve = done; }) });
  const starting = f.player.start();
  f.player.stop();
  resolve();
  await starting;
  assert.equal(f.sockets.length, 0);
  assert.equal(f.outputs.length, 0);
  assert.equal(f.contexts[0].state, "closed");
});

test("worklet receives ordered samples and ignores stale render reports after reconnect", async (t) => {
  const f = fixture(t, { worklet: true });
  await f.player.start();
  const ws = f.sockets[0];
  ws.open();
  ws.message('{"type":"start","sampleRate":16000,"channels":1}');
  ws.message(pcm([1000, 2000, 3000, 4000]).buffer);
  const output = f.outputs[0];
  const samples = output.messages.filter((message) => message.type === "samples");
  assert.equal(samples.length, 1);
  assert.deepEqual([...samples[0].samples], [1000, 2000, 3000, 4000].map((sample) => sample / 32768));
  const oldStream = f.player.stream;
  ws.remoteClose(1006);
  f.retry();
  output.port.onmessage({ data: { event: "playback", stream: oldStream, queueMs: 100, framesPlayed: 4000, underruns: 5, droppedMs: 100 } });
  assert.equal(f.player.stats().framesPlayed, 0);
  assert.equal(f.player.stats().backend, "worklet");
});

test("suspended contexts hold at most two seconds without filling the worklet message port", async (t) => {
  const f = fixture(t, { worklet: true, resume: () => new Promise(() => {}) });
  await f.player.start();
  const ws = f.sockets[0];
  ws.open();
  ws.message('{"type":"start","sampleRate":16000,"channels":1}');
  for (let second = 0; second < 60; second++) {
    f.advance(1000);
    ws.message(pcm(new Array(16000).fill(second + 1)).buffer);
  }
  assert.equal(f.player.stats().queueMs, 2000);
  assert.equal(f.player.pendingFrames, 32000);
  assert.equal(f.player.stats().droppedMs, 58000);
  assert.equal(f.outputs[0].messages.filter((message) => message.type === "samples").length, 0);
  f.contexts[0].state = "running";
  f.contexts[0].onstatechange();
  const sent = f.outputs[0].messages.filter((message) => message.type === "samples");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].samples[0], 59 / 32768);
  assert.equal(sent[1].samples[0], 60 / 32768);
  f.contexts[0].onstatechange();
  assert.equal(f.outputs[0].messages.filter((message) => message.type === "samples").length, 2, "pending data flushes exactly once");
});
