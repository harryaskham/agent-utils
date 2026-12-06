// style=auto for /tts and /narrate: a classifier picks each line's express-as style, in TUI Pi and
// Durable sessions alike; speech never fails or waits long because of it.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  INSTRUCTION_STYLES,
  azureVoiceStyles,
  autoStyleCriteria,
  createStyleAutoResolver,
  degreeForIntensity,
  resolveStyleAutoSettings,
  withoutAutoStyle,
} from "../extensions/lib/tts-style-auto.js";
import { createAgentSpeechController } from "../extensions/lib/tts-narration.js";
import { buildAzureSpeechSsml } from "../extensions/lib/tts.js";
import { daemonTtsRequest } from "../extensions/lib/speech-daemon.js";
import { createDurableAgentAudio } from "../extensions/lib/durable-agent-audio.js";

const MAI = { provider: "azure", voice: "en-US-Harper:MAI-Voice-2.1-Flash" };
/** A pick without its reject callback. */
const pick = ({ reject: _reject, ...rest }) => rest;
const classifier = { provider: "github-copilot", id: "microsoft-decision-1" };

/** A classifier registry answering `choice` with `confidence` and intensity `score` (0–3). */
function registry(answers = () => ({ choice: "relieved", confidence: 0.9, score: 3 }), calls = []) {
  return {
    calls,
    getModelOfType: (type, provider, id) => (type === "classifier" && provider === classifier.provider && id === classifier.id ? classifier : undefined),
    async classify(model, context, options) {
      calls.push({ model: model.id, text: context.state.spoken_text, labels: Object.keys(context.questions.style.criteria), signal: options?.signal });
      const answer = await answers(context.state.spoken_text, options);
      if (answer.stopReason) return answer;
      return {
        stopReason: "stop",
        answers: {
          style: { type: "choice", choice: answer.choice, confidence: answer.confidence, probabilities: {} },
          intensity: { type: "score", score: answer.score, confidence: 1 },
        },
      };
    },
  };
}

test("the styles a voice takes: its own from Azure's voice list; settings narrow them; OpenAI as instructions", () => {
  const labels = (config, settings, rejected) => Object.keys(autoStyleCriteria(config, settings, rejected) ?? {});
  const HARPER = ["agent", "angry", "audiobook", "confused", "customer_call_center", "determined", "educational", "embarrassed", "excited", "happy", "hopeful", "joyful", "narrator", "regretful", "relieved", "sad", "shouting", "softvoice", "whispering"];
  // Measured 28 Nov 2026 against Azure: these synthesize, and any other style is HTTP 400.
  assert.deepEqual(azureVoiceStyles()["en-US-Harper:MAI-Voice-2.1-Flash"], HARPER);
  assert.deepEqual(labels(MAI), ["neutral", ...HARPER]);
  assert.deepEqual(labels({ provider: "daemon", voice: MAI.voice }), ["neutral", ...HARPER]);
  // Pool voices differ: German Klaus takes emotions only, Grant scenarios only, Iris and Jasper none.
  assert.ok(labels({ provider: "azure", voice: "de-DE-Klaus:MAI-Voice-2.1-Flash" }).includes("excited"));
  assert.ok(!labels({ provider: "azure", voice: "de-DE-Klaus:MAI-Voice-2.1-Flash" }).includes("agent"));
  assert.deepEqual(labels({ provider: "azure", voice: "en-US-Grant:MAI-Voice-2.1-Flash" }), ["neutral", "agent", "audiobook", "customer_call_center", "educational", "narrator"]);
  assert.equal(autoStyleCriteria({ provider: "azure", voice: "en-US-Iris:MAI-Voice-2.1-Flash" }), null);
  assert.equal(autoStyleCriteria({ provider: "azure", voice: "en-US-Jasper:MAI-Voice-2.1-Flash" }), null);
  assert.deepEqual(labels({ provider: "azure", voice: "en-GB-SoniaNeural" }), ["neutral", "cheerful", "sad"]);
  assert.equal(autoStyleCriteria({ provider: "azure", voice: "xx-XX-Nobody:MAI-Voice-9" }), null, "a voice the list does not know: none");
  assert.equal(autoStyleCriteria({ provider: "daemon" }), null, "the daemon's own default voice is not known here");
  assert.deepEqual(labels({ provider: "openai", voice: "alloy" }), ["neutral", ...INSTRUCTION_STYLES]);
  // Settings narrow a known voice's styles, or name an unknown voice's.
  const own = resolveStyleAutoSettings({ styles: ["happy", "sad", "cheerful"] }, {});
  assert.deepEqual(labels(MAI, own), ["neutral", "happy", "sad"]);
  assert.deepEqual(labels({ provider: "azure", voice: "xx-XX-Nobody:MAI-Voice-9" }, own), ["neutral", "happy", "sad", "cheerful"]);
  // A refused pair is not offered again.
  assert.ok(!labels(MAI, {}, new Set([`${MAI.voice}\0sad`])).includes("sad"));
});

test("settings: model, timeout and confidence with environment overrides; bad values keep the defaults", () => {
  const rich = { rich: true, ssmlCommand: "ssml", richTimeoutMs: 6000 };
  assert.deepEqual(resolveStyleAutoSettings({}, {}), { ...rich, model: "github-copilot/microsoft-decision-1", timeoutMs: 2500, minConfidence: 0.35 });
  assert.deepEqual(resolveStyleAutoSettings({ model: "typesafe/jev-latest", timeoutMs: 900, minConfidence: 0.6 }, { PI_TTS_STYLE_AUTO_MODEL: "openai/gpt-6-luna" }),
    { ...rich, model: "openai/gpt-6-luna", timeoutMs: 900, minConfidence: 0.6 });
  assert.deepEqual(resolveStyleAutoSettings({ timeoutMs: -1, minConfidence: 3, richTimeoutMs: 1 }, {}), { ...rich, model: "github-copilot/microsoft-decision-1", timeoutMs: 2500, minConfidence: 0.35 });
  // Rich delivery: on unless settings or the environment say otherwise; its ssml and wait.
  assert.deepEqual(resolveStyleAutoSettings({ rich: false, ssmlCommand: "/opt/ssml", richTimeoutMs: 4000 }, {}), { rich: false, ssmlCommand: "/opt/ssml", richTimeoutMs: 4000, model: "github-copilot/microsoft-decision-1", timeoutMs: 2500, minConfidence: 0.35 });
  assert.equal(resolveStyleAutoSettings({ rich: true }, { PI_TTS_STYLE_AUTO_RICH: "off" }).rich, false);
  assert.equal(resolveStyleAutoSettings({ rich: false }, { PI_TTS_STYLE_AUTO_RICH: "1", PI_TTS_SSML_COMMAND: "ssml-next" }).ssmlCommand, "ssml-next");
});

test("intensity sets styledegree up to settings' styleDegree (1.5 without one)", () => {
  assert.equal(degreeForIntensity(3, 2), 2);
  assert.equal(degreeForIntensity(0, 2), 0.8);
  assert.equal(degreeForIntensity(1.5, 2), 1.4);
  assert.equal(degreeForIntensity(3), 1.5);
  assert.equal(degreeForIntensity(3, 7), 1.5, "an out-of-range maximum falls back");
});

test("a line gets the classifier's style and degree; neutral and unsure picks speak plainly; repeats are cached", async () => {
  const picks = { "Phew, it works.": { choice: "relieved", confidence: 0.9, score: 3 }, "Running tests.": { choice: "neutral", confidence: 0.95, score: 1 }, "Hmm.": { choice: "confused", confidence: 0.2, score: 2 } };
  const reg = registry((text) => picks[text]);
  const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ rich: false }, {}), getRegistry: () => reg });
  assert.deepEqual(pick(await auto.resolve("Phew, it works.", { ...MAI, styleDegree: 2 })), { style: "relieved", styleDegree: 2 });
  assert.match(auto.describe(), /^auto \(last: relieved 2 · 90% · \d+ ms\)$/);
  assert.deepEqual(pick(await auto.resolve("Running tests.", MAI)), {});
  assert.deepEqual(pick(await auto.resolve("Hmm.", MAI)), {}, "below minConfidence");
  assert.match(auto.describe(), /neutral, confused below 0.35/);
  assert.deepEqual(pick(await auto.resolve("Phew, it works.", { ...MAI, styleDegree: 1 })), { style: "relieved", styleDegree: 1 });
  assert.equal(reg.calls.length, 3, "the repeated line was not classified again");
  assert.deepEqual(reg.calls[0].labels, Object.keys(autoStyleCriteria(MAI)));
  assert.equal(reg.calls[0].model, "microsoft-decision-1");
});

test("no classifier, an unknown model, a failure or a timeout: the voice's own manner, one notice per reason", async () => {
  const issues = [];
  const onIssue = (reason) => issues.push(reason);
  const none = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ rich: false }, {}), getRegistry: () => ({ find() {} }), onIssue });
  assert.deepEqual(pick(await none.resolve("Hello.", MAI)), {});
  assert.deepEqual(pick(await none.resolve("Hello again.", MAI)), {});
  assert.equal(issues.length, 1);
  assert.match(issues[0], /no classifier models/);

  const unknown = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ model: "nope/x", rich: false }, {}), getRegistry: () => registry(), onIssue });
  assert.deepEqual(pick(await unknown.resolve("Hello.", MAI)), {});
  assert.match(issues.at(-1), /nope\/x is not known/);

  const failing = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ rich: false }, {}), getRegistry: () => registry(() => ({ stopReason: "error", errorMessage: "HTTP 429" })), onIssue });
  assert.deepEqual(pick(await failing.resolve("Hello.", MAI)), {});
  assert.match(issues.at(-1), /failed \(HTTP 429\)/);

  let aborted = false;
  const slow = createStyleAutoResolver({
    settings: resolveStyleAutoSettings({ timeoutMs: 100, rich: false }, {}),
    getRegistry: () => registry((_text, options) => new Promise(() => options.signal.addEventListener("abort", () => { aborted = true; }))),
    onIssue,
  });
  const started = Date.now();
  assert.deepEqual(pick(await slow.resolve("Hello.", MAI)), {});
  assert.ok(Date.now() - started < 1000, "speech waits at most the timeout");
  assert.ok(aborted, "the classification is aborted");
  assert.match(issues.at(-1), /timed out after 100 ms/);

  // A voice with no styles is not classified, and that is no fault.
  const count = issues.length;
  const reg = registry();
  const plain = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ rich: false }, {}), getRegistry: () => reg, onIssue });
  assert.deepEqual(pick(await plain.resolve("Hello.", { provider: "azure", voice: "en-US-Iris:MAI-Voice-2.1-Flash" })), {});
  assert.equal(reg.calls.length, 0);
  assert.equal(issues.length, count);
  assert.match(plain.describe(), /en-US-Iris:MAI-Voice-2.1-Flash takes no styles/);
});

test("the speech controller resolves style=auto before synthesis, and drops it without a resolver", async () => {
  const synthesized = [];
  const player = { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false };
  const synthesize = async (_body, options) => { synthesized.push({ style: options.style, styleDegree: options.styleDegree }); return Buffer.alloc(4); };
  const config = { ...MAI, style: "auto", styleDegree: 2, backend: "pulse", speed: 1 };
  const reg = registry(() => ({ choice: "excited", confidence: 0.8, score: 2 }));
  const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ rich: false }, {}), getRegistry: () => reg });
  const speech = createAgentSpeechController({ env: {}, initialConfig: config, synthesize, player, resolveStyle: (text, c, o) => auto.resolve(text, c, o) });
  await speech.speak("All tests pass!");
  // A line's own style (narration's style=…) is not classified.
  await speech.speak("Running.", { style: "sad" });
  // Narration's own style=auto over a plain /tts.
  const narration = createAgentSpeechController({ env: {}, initialConfig: { ...config, style: null }, synthesize, player, resolveStyle: (text, c, o) => auto.resolve(text, c, o) });
  await narration.speak("Narrated.", { style: "auto" });
  const plain = createAgentSpeechController({ env: {}, initialConfig: config, synthesize, player });
  await plain.speak("All tests pass!");
  assert.deepEqual(synthesized, [{ style: "excited", styleDegree: 1.6 }, { style: "sad", styleDegree: 2 }, { style: "excited", styleDegree: 1.6 }, { style: undefined, styleDegree: undefined }]);
  assert.equal(speech.getConfig().style, "auto", "the setting stays auto");
});

test("a style the provider refuses (HTTP 400) is dropped: the line is spoken plainly, and the pair never offered again", async () => {
  const synthesized = [];
  const player = { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false };
  const synthesize = async (_body, options) => {
    synthesized.push(options.style);
    if (options.style === "excited") throw new Error("azure-speech HTTP 400; response body omitted");
    return Buffer.alloc(4);
  };
  const issues = [];
  const reg = registry(() => ({ choice: "excited", confidence: 0.9, score: 2 }));
  const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ rich: false }, {}), getRegistry: () => reg, onIssue: (reason) => issues.push(reason) });
  const speech = createAgentSpeechController({ env: {}, initialConfig: { ...MAI, style: "auto", backend: "pulse", speed: 1 }, synthesize, player, resolveStyle: (text, c, o) => auto.resolve(text, c, o) });
  await speech.speak("Big news!");
  await speech.speak("More big news!");
  assert.deepEqual(synthesized, ["excited", undefined, undefined]);
  assert.ok(!reg.calls[1].labels.includes("excited"), "excited is no longer offered to this voice");
  assert.equal(issues.length, 1);
  assert.match(issues[0], /refused style excited \(HTTP 400\)/);
  // Other errors are not retried.
  const failing = createAgentSpeechController({ env: {}, initialConfig: { ...MAI, style: "auto", backend: "pulse", speed: 1 }, synthesize: async () => { throw new Error("azure-speech HTTP 401"); }, player, resolveStyle: (text, c, o) => auto.resolve(text, c, o) });
  await assert.rejects(failing.speak("Hello there."), /HTTP 401/);
});

test("an unresolved auto never reaches a provider", () => {
  const ssml = buildAzureSpeechSsml({ text: "Hi", voice: MAI.voice, style: "auto", styleDegree: 2 });
  assert.doesNotMatch(ssml, /express-as|auto/);
  const request = daemonTtsRequest("Hi", { style: "auto", styleDegree: 2, voice: MAI.voice });
  assert.equal(request.style, undefined);
  assert.equal(request.styledegree, undefined);
  assert.deepEqual(withoutAutoStyle({ style: "Auto", styleDegree: 1, voice: "v" }), { voice: "v" });
  assert.deepEqual(withoutAutoStyle({ style: "sad", voice: "v" }), { style: "sad", voice: "v" });
});

test("Durable /tts and /narrate: style=auto classifies with the event's modelRegistry", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "style-auto-"));
  try {
    const env = {
      PATH: process.env.PATH,
      PI_TTS_MUTE_PATH: join(tmp, "mute.json"),
      PI_TTS_FEED_PATH: join(tmp, "feed.jsonl"),
      PI_TTS_QUEUE_DIR: join(tmp, "queue"),
      PI_TTS_PROVIDER: "azure",
      AZURE_SPEECH_API_KEY: "fixture-key",
      AZURE_SPEECH_ENDPOINT: "https://example.invalid",
    };
    const synthesized = [];
    const reg = registry((text) => (/sorry/i.test(text) ? { choice: "embarrassed", confidence: 0.9, score: 1 } : { choice: "neutral", confidence: 0.9, score: 1 }));
    const audio = createDurableAgentAudio({
      env,
      persistedSettings: { tts: { provider: "azure", voice: MAI.voice, styleDegree: 2, styleAuto: { rich: false } } },
      createSpeech: ({ config, resolveStyle }) => createAgentSpeechController({
        env,
        initialConfig: config,
        resolveStyle,
        synthesize: async (body, options) => { synthesized.push({ body, style: options.style, styleDegree: options.styleDegree }); return Buffer.alloc(4); },
        player: { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false },
      }),
      createChoiceSpeech: () => ({ async speak() { return {}; }, interrupt() {}, dispose() {} }),
      which: () => "/bin/true",
      log: () => {},
    });
    const data = new Map();
    const state = { async get(key) { return data.get(key); }, async set(key, value) { data.set(key, value); } };
    const ctx = { sessionId: "s1", conversationId: "c1", state, modelRegistry: reg };
    const notes = [];
    await audio.commands.tts.run("on", { ...ctx, notify: (t) => notes.push(t) });
    await audio.commands.tts.run("style=auto", { ...ctx, notify: (t) => notes.push(t) });
    const end = (text, id) => Object.freeze({ type: "message_end", entry: { id, conversationId: "c1", kind: "message", model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() }] } });
    await audio.observe(end("Sorry, I deleted the wrong file.", "m1"), Object.freeze(ctx));
    await audio.idle();
    await audio.observe(end("Done.", "m2"), Object.freeze(ctx));
    await audio.idle();
    assert.deepEqual(synthesized.map(({ style, styleDegree }) => ({ style, styleDegree })), [{ style: "embarrassed", styleDegree: 1.2 }, { style: undefined, styleDegree: undefined }]);
    await audio.commands.tts.run("status", { ...ctx, notify: (t) => notes.push(t) });
    assert.match(notes.at(-1), /style:auto \(last: neutral · 90% · \d+ ms\)/);
    await audio.dispose?.();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
