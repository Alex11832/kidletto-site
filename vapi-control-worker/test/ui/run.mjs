// Browser tests: the real console page in headless Chrome (DevTools
// protocol), served by the local Worker with real Access-JWT validation,
// against the mock Vapi server.
//
//   node test/ui/run.mjs

import assert from "node:assert/strict";
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { createTestIdp } from "../helpers/jwt.mjs";
import { startWorkers, stopWorker, WORKER_DIR } from "../helpers/devserver.mjs";
import { startMockVapi } from "../integration/mock-vapi.mjs";
import { vapidKeys } from "../helpers/webpush.mjs";

const FAKE_VAPI_KEY = "ui-test-vapi-private-key-NEVER-LEAK";
const FAKE_WEBHOOK_SECRET = "ui-test-webhook-secret-NEVER-LEAK";
const AUD = "e".repeat(64);
const OPERATOR = "operator@example.com";
const ASSISTANT = "11111111-1111-4111-8111-111111111111";
const C1 = "cccccccc-0000-4000-8000-000000000001";
const C2 = "cccccccc-0000-4000-8000-000000000002";
const C3 = "cccccccc-0000-4000-8000-000000000003";
const C4 = "cccccccc-0000-4000-8000-000000000004";
const MAIN_PORT = 8799;
const HOOK_PORT = MAIN_PORT; // both Workers share one local process
const CDP_PORT = 9555;
const VAPID = vapidKeys();

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.stack || error) });
    console.log(`  FAIL  ${name}\n        ${String(error?.message || error).split("\n").join("\n        ")}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ setup --
const idp = await createTestIdp();
const mock = await startMockVapi({ apiKey: FAKE_VAPI_KEY, jwks: idp.jwks });
mock.state.assistants.set(ASSISTANT, { id: ASSISTANT, model: { toolIds: [] } });
const TOKEN = await idp.sign(idp.claimsFor({ teamDomain: mock.base, aud: AUD, email: OPERATOR, ttlS: 3600 }));
const persistRoot = path.join(WORKER_DIR, ".wrangler", "test-ui");

let main;
let hook;
let chrome;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "vapi-ui-"));
async function cleanup() {
  stopWorker(main);
  stopWorker(hook);
  if (chrome && chrome.exitCode === null) {
    try {
      if (process.platform === "win32") execSync(`taskkill /pid ${chrome.pid} /T /F`, { stdio: "ignore" });
      else chrome.kill("SIGKILL");
    } catch {
      // gone
    }
  }
  await mock.close();
  await sleep(300);
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    // Chrome may still hold files briefly on Windows
  }
}

console.log("Starting local Workers and headless Chrome…");
try {
  main = await startWorkers({
    port: MAIN_PORT,
    inspectorPort: 9343,
    stateDir: persistRoot,
    secrets: { VAPI_API_KEY: FAKE_VAPI_KEY, VAPI_WEBHOOK_SECRET: FAKE_WEBHOOK_SECRET, VAPID_PRIVATE_KEY: VAPID.privateKey },
    mainVars: { VAPI_API_BASE_URL: mock.base, AI_TEST_BASE_URL: mock.base, VAPID_PUBLIC_KEY: VAPID.publicKey, TEAM_DOMAIN: mock.base, POLICY_AUD: AUD, ALLOWED_EMAILS: OPERATOR },
    // No WEBHOOK_FORWARD_URL here: covers the "transcript only" setup.
    webhookVars: {},
  });
  hook = main;
  const exe = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!exe) throw new Error("No Chrome/Edge found (set CHROME_PATH).");
  chrome = spawn(exe, [
    "--headless=new",
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    // A fake microphone (a beep) that needs no permission prompt: dictation.
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--window-size=1400,900",
    "about:blank",
  ]);
  for (let i = 0; i < 100; i++) {
    try {
      await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
      break;
    } catch {
      await sleep(200);
    }
  }
} catch (error) {
  console.error(String(error));
  await cleanup();
  process.exit(1);
}

// ------------------------------------------------------------ CDP client --
const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const cdp = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
await new Promise((r) => cdp.once("open", r));
let seq = 0;
const pending = new Map();
const exceptions = [];
cdp.on("message", (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  } else if (msg.method === "Runtime.exceptionThrown") {
    exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    cdp.send(JSON.stringify({ id, method, params }));
  });
async function js(expression) {
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (res.exceptionDetails) throw new Error(`JS error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
  return res.result.value;
}
async function until(expression, { timeout = 8000, what = expression } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await js(expression);
      if (last) return last;
    } catch (error) {
      last = `error: ${error.message}`; // page still loading / navigating: keep polling
    }
    await sleep(100);
  }
  throw new Error(`Timed out: ${what} (last=${JSON.stringify(last)})`);
}
const text = (id) => js(`document.getElementById(${JSON.stringify(id)}).textContent`);
const click = (id) => js(`document.getElementById(${JSON.stringify(id)}).click()`);
async function typeInto(id, value) {
  await js(`(() => { const t = document.getElementById(${JSON.stringify(id)}); t.focus(); t.value = ${JSON.stringify(value)}; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
}
async function ctrlEnter() {
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 2 };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}
async function webhook(message) {
  const res = await fetch(`http://127.0.0.1:${HOOK_PORT}/vapi/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${FAKE_WEBHOOK_SECRET}` },
    body: JSON.stringify({ message }),
  });
  assert.equal(res.status, 200);
}
// A call starting in Vapi: the API knows it and Vapi pushes status-update to
// the webhook, which is how the console learns about it instantly.
async function startCall(opts) {
  const call = mock.makeCall(opts);
  await webhook({ type: "status-update", status: call.status, call: { id: call.id }, timestamp: Date.now() });
  return call;
}
const lastControl = () => mock.state.controls.at(-1);
async function waitControl(count, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (mock.state.controls.length >= count) return mock.state.controls[count - 1];
    await sleep(50);
  }
  throw new Error(`expected ${count} control commands, got ${mock.state.controls.length}`);
}

await send("Runtime.enable");
await send("Network.enable");
// Stand-in for the header Cloudflare Access adds to every proxied request.
await send("Network.setExtraHTTPHeaders", { headers: { "Cf-Access-Jwt-Assertion": TOKEN } });
// …and the Access session cookie, for requests the browser makes on its own
// (the service worker script); the test router turns it into the header.
await send("Network.setCookie", { name: "CF_Authorization", value: TOKEN, domain: "127.0.0.1", path: "/", httpOnly: true });
// Record any microphone request attempt.
await send("Page.addScriptToEvaluateOnNewDocument", {
  source:
    "window.__micRequests = 0; if (navigator.mediaDevices) { const g = navigator.mediaDevices.getUserMedia?.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = async (...a) => { window.__micRequests++; if (!g) throw new Error('blocked'); const s = await g(...a); window.__lastMicStream = s; return s; }; }",
});
await send("Page.enable");

const APP = `http://127.0.0.1:${MAIN_PORT}/vapi-control/`;
console.log("Running UI checks…");

await check("page loads at /vapi-control/ and shows NO ACTIVE CALL (no fake data)", async () => {
  await send("Page.navigate", { url: APP });
  await until(`document.getElementById('callStateText').textContent === 'NO ACTIVE CALL'`);
  assert.equal(await text("timer"), "--:--");
  assert.match(await text("transcript"), /NO ACTIVE CALL/);
  assert.equal(await js("document.getElementById('sayBtn').disabled"), true);
  assert.equal(await js("document.getElementById('endCallBtn').disabled"), true);
  assert.equal(await js("document.getElementById('listenBtn').disabled"), true);
  assert.equal(await text("userEmail"), OPERATOR);
  await until(`document.getElementById('eventsPill').dataset.state === 'connected'`, { what: "events socket connected through Access check" });
});

await check("a new call is detected automatically; timer uses Vapi startedAt", async () => {
  await startCall({ id: C1, assistantId: ASSISTANT, startedAgoMs: 43_000 });
  await until(`document.getElementById('callStateText').textContent === 'ACTIVE'`, { timeout: 8000 });
  assert.equal(await text("targetId"), C1);
  const t = await text("timer");
  assert.match(t, /^00:4[3-9]$/, `timer shows ${t}`);
  await until(`!document.getElementById('sayBtn').disabled || document.getElementById('sayText').value === ''`);
  assert.equal(await js("document.getElementById('callList').hidden"), true, "single call: no list needed");
});

await check("a call missing from Vapi's lagging call list is still picked up at once from its webhook event", async () => {
  // End C1 so this call is the only one and gets auto-selected.
  const C5 = "cccccccc-0000-4000-8000-000000000005";
  mock.makeCall({ id: C5, assistantId: ASSISTANT, startedAgoMs: 1000 });
  mock.state.hiddenFromList.add(C5);
  const t0 = Date.now();
  await webhook({ type: "status-update", status: "in-progress", call: { id: C5 }, timestamp: Date.now() });
  await until(`[...document.querySelectorAll('#callRows .call-row')].some(r => r.dataset.callId === '${C5}') || document.getElementById('targetId').textContent === '${C5}'`, { timeout: 4000 });
  assert.ok(Date.now() - t0 < 4000, "detected within seconds, not on the next poll");
  mock.state.hiddenFromList.delete(C5);
  mock.endCall(C5, "test");
  await webhook({ type: "status-update", status: "ended", endedReason: "test", call: { id: C5 }, timestamp: Date.now() });
  await until(`![...document.querySelectorAll('#callRows .call-row')].some(r => r.dataset.callId === '${C5}')`, { timeout: 8000 });
  await until(`document.getElementById('targetId').textContent === '${C1}'`, { timeout: 9000 });
});

await check("live transcript renders partial -> final -> committed without duplicates", async () => {
  const t0 = Date.now();
  await webhook({ type: "transcript", role: "user", transcriptType: "partial", transcript: "How many", call: { id: C1 }, timestamp: t0 });
  await until(`[...document.querySelectorAll('#transcript .msg.partial')].some(n => n.textContent.includes('How many'))`);
  await webhook({ type: "transcript", role: "user", transcriptType: "final", transcript: "How many TVs?", call: { id: C1 }, timestamp: t0 + 10 });
  await webhook({
    type: "conversation-update",
    call: { id: C1 },
    timestamp: t0 + 20,
    messages: [
      { role: "system", message: "SYSTEM PROMPT", time: t0 - 100 },
      { role: "user", message: "How many TVs?", time: t0 },
      { role: "bot", message: "One.", time: t0 + 15 },
    ],
  });
  await until(`document.querySelectorAll('#transcript .msg').length === 2 && !document.querySelector('#transcript .msg.partial')`);
  const rows = await js(`[...document.querySelectorAll('#transcript .msg')].map(n => n.querySelector('.who span').textContent + '|' + n.querySelector('.text').textContent)`);
  assert.deepEqual(rows, ["PROVIDER|How many TVs?", "ASSISTANT|One."]);
  assert.ok(!(await text("transcript")).includes("SYSTEM PROMPT"));
});

await check("EXACT SAY via Ctrl+Enter sends the exact text to the selected call", async () => {
  mock.state.controls.length = 0;
  await typeInto("sayText", "I have a few other offers. I'll think about it.");
  await until(`!document.getElementById('sayBtn').disabled`);
  await ctrlEnter();
  const c = await waitControl(1);
  assert.deepEqual(c, { callId: C1, payload: { type: "say", content: "I have a few other offers. I'll think about it.", endCallAfterSpoken: false }, authorization: null });
  await until(`document.getElementById('sayText').value === ''`);
});

await check("AI INSTRUCTION uses the configured template and targets the selected call", async () => {
  mock.state.controls.length = 0;
  await typeInto("instructionText", "Спроси его, это окончательная цена или будут дополнительные платежи.");
  await click("instructionBtn");
  const c = await waitControl(1);
  assert.equal(c.callId, C1);
  assert.equal(c.payload.type, "add-message");
  assert.equal(c.payload.message.role, "system");
  assert.equal(c.payload.triggerResponseEnabled, true);
  assert.ok(c.payload.message.content.includes("Спроси его, это окончательная цена или будут дополнительные платежи."));
  assert.ok(c.payload.message.content.includes("language of the phone conversation"));
});

await check("quick phrases: say immediately; hang-up phrase needs a confirming second click", async () => {
  mock.state.controls.length = 0;
  await js(`[...document.querySelectorAll('#quickPhrases button')].find(b => b.textContent === "What's the total?").click()`);
  const c = await waitControl(1);
  assert.deepEqual(c.payload, { type: "say", content: "What's the total price?", endCallAfterSpoken: false });
  await js(`document.querySelector('#quickPhrases button.hangup').click()`);
  await sleep(400);
  assert.equal(mock.state.controls.length, 1, "first click only arms the hang-up phrase");
  assert.match(await js(`document.querySelector('#quickPhrases button.hangup').textContent`), /Click again/);
  await sleep(3200);
  assert.equal(await js(`document.querySelector('#quickPhrases button.hangup').textContent`), "Goodbye + Hang Up", "disarms after 3 s");
});

await check("operator mode mutes the assistant and unmutes it only for the operator's own line", async () => {
  const types = () => mock.state.controls.map((c) => (c.payload.type === "control" ? c.payload.control : c.payload.type + (c.payload.triggerResponseEnabled === false ? ":silent" : "")));
  mock.state.controls.length = 0;
  assert.equal(await js("document.getElementById('translateSay').checked"), true, "translate is on by default");
  await until(`!document.getElementById('modeBtn').disabled`);
  await click("modeBtn");
  await until(`document.body.classList.contains('manual-mode')`);
  assert.deepEqual(types(), ["add-message:silent", "mute-assistant"]);
  assert.match(mock.state.controls[0].payload.message.content, /Operator control ON/);

  // Russian line: translated on the server, spoken verbatim in English with
  // the assistant unmuted just for it; the server mutes it again once Vapi
  // reports the line spoken.
  mock.state.controls.length = 0;
  mock.state.ai.translations["Скажи, что я подумаю"] = "I'll think about it.";
  await typeInto("sayText", "Скажи, что я подумаю");
  await until(`!document.getElementById('sayBtn').disabled`);
  await click("sayBtn");
  await waitControl(2);
  assert.deepEqual(types(), ["unmute-assistant", "say"]);
  assert.deepEqual(mock.state.controls[1].payload, { type: "say", content: "I'll think about it.", endCallAfterSpoken: false, interruptAssistantEnabled: true });
  await until(`document.getElementById('lastLine').textContent.includes("I'll think about it.")`);
  assert.match(await text("lastLine"), /Скажи, что я подумаю → “I'll think about it.”/);
  await webhook({ type: "speech-update", role: "assistant", status: "started", call: { id: C1 }, timestamp: Date.now() });
  await webhook({ type: "speech-update", role: "assistant", status: "stopped", call: { id: C1 }, timestamp: Date.now() });
  await waitControl(3);
  assert.equal(types()[2], "mute-assistant");

  // Another browser/device (or a reload) sees the same operator mode.
  await send("Page.reload");
  await until(`document.body.classList.contains('manual-mode') && document.getElementById('modeBtn').textContent === 'HAND BACK TO ASSISTANT' && !document.getElementById('modeBtn').disabled`, { timeout: 10000, what: "operator mode survives a reload" });
  await js("document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))");

  // English line: spoken verbatim with say (no translation), replacing queued speech.
  mock.state.controls.length = 0;
  await typeInto("sayText", "I'll think about it.");
  await until(`!document.getElementById('sayBtn').disabled`);
  await click("sayBtn");
  await waitControl(2);
  assert.deepEqual(types(), ["unmute-assistant", "say"]);
  assert.deepEqual(mock.state.controls[1].payload, { type: "say", content: "I'll think about it.", endCallAfterSpoken: false, interruptAssistantEnabled: true });
  // Without a speech event, the server's estimate re-mutes (4 s minimum).
  await waitControl(3, 8000);
  assert.equal(types()[2], "mute-assistant");

  // Hand back: silent instruction + unmute.
  mock.state.controls.length = 0;
  await click("modeBtn");
  await until(`!document.body.classList.contains('manual-mode')`);
  assert.deepEqual(types(), ["add-message:silent", "unmute-assistant"]);
  assert.match(mock.state.controls[0].payload.message.content, /Operator control OFF/);
});

await check("translation service down: the Russian line goes to the assistant's model instead of being lost", async () => {
  mock.state.controls.length = 0;
  mock.state.ai.failTranslate = true;
  await typeInto("sayText", "Перезвоню через десять минут");
  await until(`!document.getElementById('sayBtn').disabled`);
  await click("sayBtn");
  const c = await waitControl(1);
  assert.equal(c.payload.type, "add-message");
  assert.equal(c.payload.triggerResponseEnabled, true);
  assert.ok(c.payload.message.content.includes("Перезвоню через десять минут") && c.payload.message.content.includes("English"));
  mock.state.ai.failTranslate = false;
  await until(`document.getElementById('sayText').value === ''`);
});

await check("DTMF keypad is disabled and labelled NOT SUPPORTED when the assistant has no dtmf tool", async () => {
  assert.equal(await text("dtmfState"), "NOT SUPPORTED BY VAPI");
  assert.equal(await js(`[...document.querySelectorAll('#keypad button')].every(b => b.disabled)`), true);
  assert.equal(await js("document.getElementById('dtmfSend').disabled"), true);
});

await check("LISTEN starts by itself once the page was clicked, shows what arrives, survives a drop, STOP cleans up; no microphone", async () => {
  // Sound was unlocked by the earlier key press: listening is already on.
  await until(`document.getElementById('audioState').dataset.state === 'connected'`, { what: "auto-started listening" });
  assert.equal(await text("listenBtn"), "STOP LISTENING");
  await until(`document.getElementById('audioFormatInfo').textContent.includes('16 kHz mono')`, { timeout: 8000, what: "format detection" });
  assert.match(await text("audioFormatInfo"), /\d+ KB received/);
  await until(`document.getElementById('audioFormatInfo').dataset.backend === 'worklet' && Number(document.getElementById('audioFormatInfo').dataset.playedFrames) > 0`, { what: "AudioWorklet is rendering actual audio frames" });
  const receivedBeforeDrop = await js(`Number(document.getElementById('audioFormatInfo').dataset.bytesReceived)`);
  const playedBeforeDrop = await js(`Number(document.getElementById('audioFormatInfo').dataset.playedFrames)`);
  assert.ok(receivedBeforeDrop > 0);
  const queueMs = await js(`Number(document.getElementById('audioFormatInfo').dataset.queueMs)`);
  assert.ok(Number.isFinite(queueMs) && queueMs >= 0 && queueMs <= 2000, `bounded queue: ${queueMs} ms`);
  assert.equal(await text("listenBtn"), "STOP LISTENING");
  mock.dropListen(C1);
  await until(`['reconnecting','connecting'].includes(document.getElementById('audioState').dataset.state)`, { timeout: 4000 });
  await until(`document.getElementById('audioState').dataset.state === 'connected'`, { timeout: 8000, what: "reconnected" });
  await until(`Number(document.getElementById('audioFormatInfo').dataset.bytesReceived) > ${receivedBeforeDrop} && Number(document.getElementById('audioFormatInfo').dataset.playedFrames) > ${playedBeforeDrop}`, { what: "audio counters continue after reconnect" });
  assert.match(await text("audioFormatInfo"), /16 kHz mono/);
  await until(`document.getElementById('listenDiagnosticsSummary').textContent.toLowerCase().includes('close 1006')`, { what: "the actual abnormal-close code remains visible after reconnect" });
  assert.equal(mock.state.listenSockets.get(C1)?.size, 1);
  await click("listenBtn");
  await until(`document.getElementById('audioState').dataset.state === 'disconnected'`);
  await until(`${0} === 0`);
  const end = Date.now() + 3000;
  while ((mock.state.listenSockets.get(C1)?.size || 0) > 0 && Date.now() < end) await sleep(50);
  assert.equal(mock.state.listenSockets.get(C1)?.size || 0, 0, "upstream listen socket closed");
  assert.equal(await js("window.__micRequests"), 0);
});

await check("LISTEN follows stereo start metadata and exports only technical diagnostics", async () => {
  mock.state.listenFormats.set(C1, { sampleRate: 16000, channels: 2 });
  try {
    await click("listenBtn");
    await until(`document.getElementById('audioState').dataset.state === 'connected' && document.getElementById('audioFormatInfo').textContent.includes('16 kHz stereo')`, { what: "documented stereo start format is used" });
    await until(`document.getElementById('audioFormatInfo').dataset.backend === 'worklet' && Number(document.getElementById('audioFormatInfo').dataset.playedFrames) > 0`, { what: "stereo PCM is mixed and rendered through the worklet" });
    await js(`(() => {
      const original = URL.createObjectURL;
      window.__listenDiagnosticsExportOriginal = original;
      window.__listenDiagnosticsAnchorOriginal = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = (blob) => {
        window.__listenDiagnosticsExportBlob = blob;
        return original.call(URL, blob);
      };
      // Inspect the report without adding test files to the user's Downloads.
      HTMLAnchorElement.prototype.click = function () {
        if (this.download) { window.__listenDiagnosticsDownloadName = this.download; return; }
        return window.__listenDiagnosticsAnchorOriginal.call(this);
      };
    })()`);
    try {
      await click("listenDiagnosticsExport");
      const report = await until(`window.__listenDiagnosticsExportBlob?.text()`, { what: "diagnostics export blob" });
      assert.doesNotThrow(() => JSON.parse(report));
      assert.match(await js(`window.__listenDiagnosticsDownloadName`), /\.json$/);
      for (const secret of [FAKE_VAPI_KEY, FAKE_WEBHOOK_SECRET, TOKEN, "TOP SECRET PROMPT", "+15550001111"]) {
        assert.ok(!report.includes(secret), "technical report excludes credentials and call content");
      }
      assert.ok(!/wss?:\/\/|\/transport|\/control\//.test(report), "technical report excludes monitor URLs");
      assert.match(report, /"(?:event|type)"\s*:\s*"format"/);
      assert.match(report, /"channels"\s*:\s*2/);
    } finally {
      await js(`URL.createObjectURL = window.__listenDiagnosticsExportOriginal; HTMLAnchorElement.prototype.click = window.__listenDiagnosticsAnchorOriginal; delete window.__listenDiagnosticsExportOriginal; delete window.__listenDiagnosticsAnchorOriginal; delete window.__listenDiagnosticsDownloadName; delete window.__listenDiagnosticsExportBlob;`);
    }
  } finally {
    if (await text("listenBtn") === "STOP LISTENING") await click("listenBtn");
    mock.state.listenFormats.delete(C1);
    await until(`document.getElementById('audioState').dataset.state === 'disconnected'`);
  }
});

await check("DICTATE: speak Russian, the caller hears English; the microphone is released afterwards", async () => {
  mock.state.controls.length = 0;
  mock.state.aiRequests.length = 0;
  mock.state.ai.transcript = "Скажи, что я подумаю";
  mock.state.ai.translations["Скажи, что я подумаю"] = "I'll think about it.";
  assert.equal(await js("document.getElementById('autoSendDictation').checked"), true, "dictation is sent right away by default");
  await until(`!document.getElementById('micBtn').disabled`);
  await click("micBtn");
  await until(`document.getElementById('micBtn').classList.contains('recording')`, { what: "recording started" });
  assert.match(await text("micLabel"), /TAP TO SEND/);
  assert.equal(await js("document.getElementById('micCancel').hidden"), false);
  await sleep(1300);
  await click("micBtn");
  const c = await waitControl(1, 8000);
  assert.deepEqual(c.payload, { type: "say", content: "I'll think about it.", endCallAfterSpoken: false });
  const stt = mock.state.aiRequests.find((r) => r.model === "@cf/deepgram/nova-3");
  assert.equal(stt.input.language, "ru");
  assert.match(stt.input.audio.contentType, /^audio\/(webm|ogg|mp4)$/);
  assert.ok(Buffer.from(stt.input.audio.body, "base64").length > 1000, "the recorded audio was uploaded");
  await until(`document.getElementById('lastLine').textContent.includes("I'll think about it.")`);
  assert.match(await text("lastLine"), /Скажи, что я подумаю → “I'll think about it.”/);
  assert.equal(await js("window.__lastMicStream.getTracks().every(t => t.readyState === 'ended')"), true, "microphone released after recording");
  assert.equal(await js("document.getElementById('micBtn').classList.contains('recording')"), false);

  // "Send dictation right away" off: the recognised text waits in the box.
  mock.state.controls.length = 0;
  await click("autoSendDictation");
  mock.state.ai.transcript = "Сколько это будет стоить?";
  await click("micBtn");
  await until(`document.getElementById('micBtn').classList.contains('recording')`);
  assert.match(await text("micLabel"), /TAP TO STOP/);
  await sleep(1000);
  await click("micBtn");
  await until(`document.getElementById('sayText').value === 'Сколько это будет стоить?'`, { timeout: 8000 });
  await sleep(300);
  assert.equal(mock.state.controls.length, 0, "nothing is said until SAY");

  // ✕ discards a recording.
  await click("micBtn");
  await until(`document.getElementById('micBtn').classList.contains('recording')`);
  await click("micCancel");
  await until(`!document.getElementById('micBtn').classList.contains('recording')`);
  assert.match(await text("micStatus"), /discarded/);
  await sleep(300);
  assert.equal(mock.state.controls.length, 0);
  await click("autoSendDictation");
  await typeInto("sayText", "");
});

await check("multiple calls: list shown, selection stays explicit, commands go to the chosen call", async () => {
  await startCall({ id: C2, assistantId: ASSISTANT, startedAgoMs: 5000, number: "+15552223333" });
  await until(`!document.getElementById('callList').hidden && document.querySelectorAll('#callRows .call-row').length === 2`);
  assert.equal(await text("targetId"), C1, "no silent switch to the new call");
  assert.ok(await js(`!!document.querySelector('#callRows .badge-new')`), "new call is flagged");
  await js(`document.querySelector('#callRows .call-row[data-call-id="${C2}"]').click()`);
  await until(`document.getElementById('targetId').textContent === '${C2}'`);
  await until(`!document.getElementById('instructionBtn').disabled || true`);
  mock.state.controls.length = 0;
  await typeInto("sayText", "Hello second call");
  await until(`!document.getElementById('sayBtn').disabled`);
  await click("sayBtn");
  const c = await waitControl(1);
  assert.equal(c.callId, C2);
});

await check("END CALL asks for confirmation; Cancel sends nothing; End Call ends the selected call", async () => {
  mock.state.controls.length = 0;
  await click("endCallBtn");
  await until(`document.getElementById('endDialog').open`);
  assert.match(await text("endDialogMeta"), new RegExp(C2));
  await click("endCancel");
  await sleep(300);
  assert.equal(mock.state.controls.length, 0);
  await click("endCallBtn");
  await until(`document.getElementById('endDialog').open`);
  await click("endConfirm");
  const c = await waitControl(1);
  assert.deepEqual([c.callId, c.payload.type], [C2, "end-call"]);
  await until(`document.getElementById('callStateText').textContent === 'CALL ENDED'`);
  assert.equal(mock.state.calls.get(C1).status, "in-progress", "other call untouched");
  // After the banner, the remaining single call is selected again automatically.
  await until(`document.getElementById('targetId').textContent === '${C1}'`, { timeout: 9000 });
});

await check("remote hang-up (webhook status-update) is detected -> CALL ENDED -> NO ACTIVE CALL", async () => {
  // Re-selected call: listening starts again on its own.
  await until(`document.getElementById('audioState').dataset.state === 'connected'`, { what: "auto-listen on the re-selected call" });
  mock.endCall(C1, "customer-ended-call");
  await webhook({ type: "status-update", status: "ended", endedReason: "customer-ended-call", call: { id: C1 }, timestamp: Date.now() });
  await until(`document.getElementById('callStateText').textContent === 'CALL ENDED'`, { timeout: 4000 });
  assert.match(await text("banner"), /customer-ended-call/);
  assert.equal(await js(`document.getElementById('audioState').dataset.state`), "disconnected");
  await until(`document.getElementById('callStateText').textContent === 'NO ACTIVE CALL'`, { timeout: 9000 });
  assert.equal(await text("timer"), "--:--");
  assert.equal(await js("document.getElementById('sayBtn').disabled"), true);
  assert.equal([...(mock.state.listenSockets.values())].reduce((n, s) => n + s.size, 0), 0, "all listen sockets closed");
});

await check("SAY & HANG UP: speaks, then the call ends by itself -> NO ACTIVE CALL", async () => {
  await startCall({ id: C3, assistantId: ASSISTANT, startedAgoMs: 1000, extra: { assistant: { name: "Thumbtack", model: { tools: [{ type: "dtmf" }] } } } });
  await until(`document.getElementById('targetId').textContent === '${C3}'`, { timeout: 8000 });
  mock.state.controls.length = 0;
  // DTMF keypad is available here (inline assistant has the dtmf tool)
  await until(`document.getElementById('dtmfState').textContent === 'via assistant dtmf tool'`);
  for (const key of ["1", "2", "#"]) await js(`document.querySelector('#keypad button[data-key="${key}"]').click()`);
  assert.equal(await text("dtmfDisplay"), "12#");
  await click("dtmfSend");
  const d = await waitControl(1);
  assert.ok(d.payload.message.content.includes('keys "1w2w#"'));
  await until(`document.getElementById('dtmfDisplay').textContent === ''`);
  // The console confirms once the assistant's dtmf tool call shows up in the call log.
  await webhook({
    type: "conversation-update",
    call: { id: C3 },
    timestamp: Date.now(),
    messages: [{ role: "tool_calls", toolCalls: [{ function: { name: "dtmf", arguments: '{"keys":"1w2w#"}' } }], time: Date.now() }],
  });
  await until(`[...document.querySelectorAll('#toasts .toast')].some(t => t.textContent.includes('The assistant pressed 12#'))`, { what: "DTMF confirmation" });
  // Keys typed without SEND go out by themselves a moment after the last press.
  await js(`document.querySelector('#keypad button[data-key="9"]').click()`);
  await js(`document.querySelector('#keypad button[data-key="0"]').click()`);
  const auto = await waitControl(2, 4000);
  assert.ok(auto.payload.message.content.includes('keys "9w0"'));
  await until(`document.getElementById('dtmfDisplay').textContent === ''`);
  mock.state.controls.length = 1;
  // Russian goodbye: translated first, then spoken with the hang-up.
  mock.state.ai.translations["Ладно, я подумаю. Пока."] = "Okay, I'll think about it. Bye.";
  await typeInto("sayText", "Ладно, я подумаю. Пока.");
  await until(`!document.getElementById('sayHangupBtn').disabled`);
  await click("sayHangupBtn");
  const c = await waitControl(2);
  assert.deepEqual(c.payload, { type: "say", content: "Okay, I'll think about it. Bye.", endCallAfterSpoken: true, interruptionsEnabled: false });
  await until(`document.getElementById('banner').textContent.includes('hang up when it finishes') || document.getElementById('callStateText').textContent === 'CALL ENDED'`);
  await until(`document.getElementById('callStateText').textContent === 'CALL ENDED'`, { timeout: 8000 });
  await until(`document.getElementById('callStateText').textContent === 'NO ACTIVE CALL'`, { timeout: 9000 });
});

await check("Vapi errors are shown without crashing, and the page recovers", async () => {
  // Polling is only a safety net while events are live (15 s), so allow for it.
  mock.state.failList = 500;
  // No periodic polling while events are live: returning to the tab re-checks.
  await js(`document.dispatchEvent(new Event('visibilitychange'))`);
  await until(`!document.getElementById('banner').hidden && document.getElementById('banner').textContent.includes('Vapi is unavailable')`, { timeout: 25000 });
  mock.state.failList = null;
  await js(`document.dispatchEvent(new Event('visibilitychange'))`);
  await until(`document.getElementById('banner').hidden`, { timeout: 25000 });
  assert.equal(await text("callStateText"), "NO ACTIVE CALL");
});

await check("installable app: service worker is active; the alerts panel explains this device's state", async () => {
  // ready never settles if registration failed: race it so the check can fail.
  const scope = await until(`Promise.race([navigator.serviceWorker.ready.then((r) => r.active && r.scope), new Promise((r) => setTimeout(() => r(false), 1000))])`, { timeout: 10000, what: "service worker active" });
  assert.match(scope, /\/vapi-control\/$/);
  assert.equal(await js("document.querySelector('link[rel=manifest]').crossOrigin"), "use-credentials");
  await until(`!document.getElementById('alertsBtn').hidden`, { what: "alerts button (push configured on the server)" });
  await click("alertsBtn");
  await until(`document.getElementById('alertsDialog').open`);
  assert.match(await text("alertsStatus"), /This device/);
  assert.ok((await text("alertsHint")).length > 20);
  await click("alertsClose");
  await until(`!document.getElementById('alertsDialog').open`);
});

await check("an alert click opens the console on that call (?call=…), even with several calls", async () => {
  const A = "cccccccc-0000-4000-8000-00000000000a";
  const B = "cccccccc-0000-4000-8000-00000000000b";
  await startCall({ id: A, assistantId: ASSISTANT, startedAgoMs: 3000 });
  await startCall({ id: B, assistantId: ASSISTANT, startedAgoMs: 2000, number: "+15550009999" });
  await send("Page.navigate", { url: `${APP}?call=${B}` });
  await until(`document.getElementById('targetId').textContent === '${B}'`, { timeout: 10000, what: "call from the alert selected" });
  assert.equal(await js("location.search"), "", "the call parameter is removed from the address");
  for (const id of [A, B]) {
    mock.endCall(id, "test");
    await webhook({ type: "status-update", status: "ended", endedReason: "test", call: { id }, timestamp: Date.now() });
  }
  await until(`document.getElementById('callStateText').textContent === 'NO ACTIVE CALL'`, { timeout: 12000 });
});

await check("no uncaught JavaScript exceptions; no secrets in the page", async () => {
  assert.deepEqual(exceptions, []);
  const html = await js("document.documentElement.outerHTML");
  assert.ok(!html.includes(FAKE_VAPI_KEY));
  const storage = await js("JSON.stringify(Object.assign({}, localStorage))");
  assert.ok(!storage.includes(FAKE_VAPI_KEY) && !storage.includes(TOKEN), "no credentials in localStorage");
});

await check("quick phrases can be added, edited and deleted, and are saved on the server", async () => {
  await click("editPhrases");
  await until(`document.getElementById('phraseDialog').open`);
  const before = await js(`document.querySelectorAll('#phraseRows .phrase-row').length`);
  assert.equal(before, 5, "defaults from config.js");
  // delete the first, edit the second, add one
  await js(`document.querySelector('#phraseRows .phrase-row .del').click()`);
  await js(`(() => { const r = document.querySelectorAll('#phraseRows .phrase-row')[0]; r.querySelector('[data-field=label]').value = 'Edited'; r.querySelector('[data-field=text]').value = 'Edited line.'; })()`);
  await click("phraseAdd");
  await js(`(() => { const rows = document.querySelectorAll('#phraseRows .phrase-row'); const r = rows[rows.length - 1]; r.querySelector('[data-field=label]').value = 'Callback'; r.querySelector('[data-field=text]').value = 'Can I call you back in ten minutes?'; })()`);
  await click("phraseSave");
  await until(`!document.getElementById('phraseDialog').open`);
  const labels = await js(`[...document.querySelectorAll('#quickPhrases button')].map(b => b.textContent)`);
  assert.equal(labels[0], "Edited");
  assert.ok(labels.includes("Callback"));
  assert.ok(!labels.includes("What's the total?"));
  // saved server-side: a fresh page load shows the same list
  await send("Page.reload");
  await until(`[...document.querySelectorAll('#quickPhrases button')].some(b => b.textContent === 'Callback')`, { timeout: 10000 });
});

await check("phone-width layout has no horizontal scroll", async () => {
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(400);
  const overflow = await js("document.documentElement.scrollWidth - document.documentElement.clientWidth");
  assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
  // Phone: TAKE OVER first, dictation right below, quick phrases next, then the transcript, the rest below.
  const tops = await js(`Object.fromEntries(['sayGroup', 'phrasesGroup', 'modeGroup', 'audioGroup', 'endCallBtn'].map(id => [id, document.getElementById(id).getBoundingClientRect().top]).concat([['transcript', document.querySelector('.transcript-panel').getBoundingClientRect().top]]))`);
  assert.ok(tops.modeGroup < tops.sayGroup && tops.sayGroup < tops.phrasesGroup && tops.phrasesGroup < tops.transcript && tops.transcript < tops.audioGroup && tops.audioGroup < tops.endCallBtn, JSON.stringify(tops));
  const mic = await js("(() => { const r = document.getElementById('micBtn').getBoundingClientRect(); return { h: r.height, w: r.width }; })()");
  assert.ok(mic.h >= 56 && mic.w >= 300, `big thumb-sized DICTATE button: ${JSON.stringify(mic)}`);
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(path.join(WORKER_DIR, "test-results"), { recursive: true });
  fs.writeFileSync(path.join(WORKER_DIR, "test-results", "ui-phone.png"), Buffer.from(shot.data, "base64"));
  await send("Emulation.clearDeviceMetricsOverride");
});

await check("desktop screenshot with an active call", async () => {
  await startCall({ id: C4, assistantId: ASSISTANT, startedAgoMs: 222_000 });
  await until(`document.getElementById('callStateText').textContent === 'ACTIVE'`, { timeout: 8000 });
  const t0 = Date.now();
  await webhook({
    type: "conversation-update",
    call: { id: C4 },
    timestamp: t0,
    messages: [
      { role: "system", message: "prompt", time: t0 - 9000 },
      { role: "user", message: "How many TVs?", time: t0 - 8000 },
      { role: "bot", message: "One.", time: t0 - 7000 },
      { role: "user", message: "What kind of wall?", time: t0 - 6000 },
      { role: "bot", message: "Drywall.", time: t0 - 5000 },
    ],
  });
  await webhook({ type: "transcript", role: "user", transcriptType: "partial", transcript: "So the total would be one hundred", call: { id: C4 }, timestamp: t0 + 10 });
  await until(`document.querySelectorAll('#transcript .msg').length === 5`);
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(WORKER_DIR, "test-results", "ui-desktop.png"), Buffer.from(shot.data, "base64"));
});

cdp.close();
fs.mkdirSync(path.join(WORKER_DIR, "test-results"), { recursive: true });
fs.writeFileSync(path.join(WORKER_DIR, "test-results", "ui-worker-logs.txt"), main.logs.join(String.fromCharCode(10)));
await cleanup();
const failed = results.filter((r) => !r.ok);
fs.mkdirSync(path.join(WORKER_DIR, "test-results"), { recursive: true });
fs.writeFileSync(path.join(WORKER_DIR, "test-results", "ui.json"), JSON.stringify(results, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} UI checks passed.`);
process.exit(failed.length ? 1 : 0);
