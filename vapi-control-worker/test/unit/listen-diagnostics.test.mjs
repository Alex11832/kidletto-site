import { test } from "node:test";
import assert from "node:assert/strict";
import { ListenDiagnosticLimiter, openListenUpstream, sanitizeListenEvent, validateListenDiagnostics } from "../../src/listenDiagnostics.js";
import { createApi } from "../../../vapi-control/js/api.js";

const SESSION = "60000000-0000-4000-8000-000000000001";

test("listen telemetry accepts technical fields and strips all untrusted content", () => {
  const safe = sanitizeListenEvent({
    event: "close", connection: 1, closeCode: 1008, closeReason: "unauthorized", wasClean: false,
    queueMs: 250.12345, online: true, hidden: false, contextState: "running", formatSource: "stream", backend: "worklet",
    transcript: "private conversation", url: "wss://secret.vapi.ai/call/listen", authorization: "Bearer secret", customer: "+15550001111", reason: "private string",
    gapMs: NaN, elapsedMs: Infinity, droppedMs: -10, bytesReceived: "200", framesPlayed: 1e13,
  });
  assert.deepEqual(safe, { event: "close", connection: 1, queueMs: 250.12, closeCode: 1008, closeReason: "unauthorized", contextState: "running", formatSource: "stream", backend: "worklet", wasClean: false, online: true, hidden: false });
  assert.deepEqual(sanitizeListenEvent({ event: "error", closeReason: "Bearer secret", backend: "private string", contextState: "custom", online: "true" }), { event: "error" });
  assert.throws(() => sanitizeListenEvent({ event: "private transcript" }), { code: "invalid_listen_diagnostics" });
});

test("diagnostic batches validate UUID and bound event count before logging", () => {
  assert.deepEqual(validateListenDiagnostics({ sessionId: SESSION, events: [{ event: "open", connectMs: 12 }] }), { sessionId: SESSION, events: [{ event: "open", connectMs: 12 }] });
  for (const body of [null, {}, { sessionId: "Bearer private", events: [{ event: "open" }] }, { sessionId: SESSION, events: [] }, { sessionId: SESSION, events: Array.from({ length: 13 }, () => ({ event: "open" })) }]) {
    assert.throws(() => validateListenDiagnostics(body), { code: "invalid_listen_diagnostics" });
  }
});

test("limits bound each session, rotated sessions per identity, and map memory", () => {
  const limiter = new ListenDiagnosticLimiter();
  assert.equal(limiter.take("operator", SESSION, 120, 1000), true);
  assert.equal(limiter.take("operator", SESSION, 1, 1001), false);
  for (let i = 0; i < 4; i++) assert.equal(limiter.take("operator", `session-${i}`, 120, 1001), true);
  assert.equal(limiter.take("operator", "rotated", 1, 1001), false);
  assert.equal(limiter.take("operator", SESSION, 12, 61_000), true);
  for (let i = 0; i < 1000; i++) limiter.take(`operator-${i}`, `session-${i}`, 1, 61_001);
  assert.ok(limiter.identities.size <= 256);
  assert.ok(limiter.sessions.size <= 512);
  assert.equal(limiter.take("fresh", SESSION, 1, 121_002), true);
});

test("successful WebSocket upgrade cancels its timeout rather than killing the stream later", async () => {
  let signal;
  const upstream = { status: 101, webSocket: {} };
  assert.equal(await openListenUpstream("https://example.invalid/listen", {}, { timeoutMs: 5, fetchImpl: async (_url, options) => { signal = options.signal; return upstream; } }), upstream);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(signal.aborted, false);
});

test("stalled upstream upgrade aborts at its deadline", async () => {
  let signal;
  await assert.rejects(openListenUpstream("https://example.invalid/listen", {}, { timeoutMs: 5, fetchImpl: async (_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError"))));
  } }), { name: "AbortError" });
  assert.equal(signal.aborted, true);
});

test("browser API keeps diagnostics bounded and separates fast listen capabilities", async () => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const requests = [];
  globalThis.window = { location: { href: "https://www.vivpod.com/vapi-control/" } };
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return Response.json({ ok: true });
  };
  try {
    const api = createApi("api/");
    await api.call(SESSION, { select: true, listenOnly: true });
    assert.equal(requests[0].url, `https://www.vivpod.com/vapi-control/api/calls/${SESSION}?select=1&capabilities=listen`);
    await api.call(SESSION);
    assert.equal(requests[1].url, `https://www.vivpod.com/vapi-control/api/calls/${SESSION}`);
    await api.listenDiagnostics(SESSION, { sessionId: SESSION, events: [{ event: "open" }] });
    assert.equal(requests[2].options.keepalive, true);
    assert.equal(requests[2].options.credentials, "same-origin");
    assert.ok(requests[2].options.signal instanceof AbortSignal);
    assert.equal(requests[2].options.method, "POST");
  } finally {
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
});
