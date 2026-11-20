import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanDiagnostic, ListenDiagnostics } from "../../../vapi-control/js/listen-diagnostics.js";

const CALL = "cccccccc-0000-4000-8000-000000000001";
const SESSION = "dddddddd-0000-4000-8000-000000000001";
const create = (send = async () => {}) => new ListenDiagnostics({ callId: CALL, sessionId: SESSION, send, environment: () => ({ online: true, hidden: false }) });

test("diagnostics accept technical values only, never raw error text, URLs or conversation", () => {
  assert.deepEqual(cleanDiagnostic({ event: "close", closeCode: 1008, closeReason: "Unauthorized Bearer secret", reason: "secret", transcript: "customer", audio: [1, 2], url: "wss://secret/", queueMs: -1, sampleRate: NaN, contextState: "running", wasClean: true }), { event: "close", closeCode: 1008, contextState: "running", wasClean: true });
  assert.equal(cleanDiagnostic({ event: "transcript" }), null);
});

test("reports preserve the first close evidence across reconnect and sanitize before sending", async () => {
  const sent = [];
  const capture = create(async (id, data) => sent.push({ id, data }));
  capture.record({ event: "connect", connection: 1 });
  capture.record({ event: "first_audio", firstAudioMs: 450 });
  capture.record({ event: "close", closeCode: 1006, closeReason: "network", wasClean: false, token: "secret" });
  capture.record({ event: "connect", connection: 2 });
  capture.finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(capture.summary(), /1 reconnects.*first audio 0.45s.*First close 1006 \(network\)/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, CALL);
  assert.equal(sent[0].data.events.length, 4);
  assert.ok(!JSON.stringify(capture.report()).includes("secret"));
});

test("history and remote batches are bounded during repeated playback glitches", async () => {
  const sent = [];
  const capture = create(async (_id, data) => sent.push(data));
  capture.record({ event: "connect", connection: 1 });
  capture.record({ event: "close", closeCode: 1006, closeReason: "network" });
  capture.record({ event: "connect", connection: 2 });
  for (let i = 0; i < 250; i++) capture.record({ event: "buffer", queueMs: i });
  assert.equal(capture.events.length, 200);
  assert.equal(capture.omitted, 53);
  assert.equal(capture.report().firstClose.closeCode, 1006, "first disconnect survives history rotation");
  assert.match(capture.summary(), /1 reconnects.*First close 1006/);
  capture.finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1, "frequent queue stats are throttled remotely");
  assert.ok(sent.every((batch) => batch.events.length <= 12));
});

test("telemetry failure leaves a downloadable report and never escapes into playback", async () => {
  const capture = create(async () => { throw new Error("offline"); });
  capture.record({ event: "close", closeCode: 1006, closeReason: "network" });
  capture.finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(capture.deliveryFailed, true);
  assert.equal(capture.report().events.length, 1);
  assert.match(capture.summary(), /kept on this device/);
  assert.equal(capture.timer, null);
  assert.equal(capture.pending[0].closeCode, 1006, "first close remains queued for a later connection event");
});

test("a failed first-close upload is included when a later connection recovers", async () => {
  const sent = [];
  let offline = true;
  const capture = create(async (_id, data) => { if (offline) throw new Error("offline"); sent.push(data); });
  capture.record({ event: "close", closeCode: 1006, closeReason: "network" });
  await capture.flush();
  offline = false;
  capture.record({ event: "connect", connection: 2 });
  capture.finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].events[0].closeCode, 1006);
  assert.equal(capture.deliveryFailed, false);
});
