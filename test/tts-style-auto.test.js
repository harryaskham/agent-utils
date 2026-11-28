// style=auto for /tts and /narrate: a classifier picks each line's express-as style, in TUI Pi and
// Durable sessions alike; speech never fails or waits long because of it.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAI_VOICE_STYLES,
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

test("the styles a voice takes: MAI-Voice-2.1 (Flash) on Azure or the daemon, OpenAI as instructions, settings' own list", () => {
  assert.equal(autoStyleCriteria(MAI), MAI_VOICE_STYLES);
  assert.equal(autoStyleCriteria({ provider: "azure", voice: "en-US-Iris:MAI-Voice-2.1" }), MAI_VOICE_STYLES);
  assert.equal(autoStyleCriteria({ provider: "daemon", voice: "en-US-Harper:MAI-Voice-2.1-Flash" }), MAI_VOICE_STYLES);
  assert.equal(autoStyleCriteria({ provider: "openai", voice: "alloy" }), MAI_VOICE_STYLES);
  // MAI-Voice-2 takes only neutral; other voices' styles are unknown.
  assert.equal(autoStyleCriteria({ provider: "azure", voice: "en-US-Jasper:MAI-Voice-2" }), null);
  assert.equal(autoStyleCriteria({ provider: "azure", voice: "en-GB-SoniaNeural" }), null);
  assert.equal(autoStyleCriteria({ provider: "daemon" }), null);
  const own = resolveStyleAutoSettings({ styles: ["cheerful", "sad"] }, {});
  assert.deepEqual(Object.keys(autoStyleCriteria({ provider: "azure", voice: "en-GB-SoniaNeural" }, own)), ["neutral", "cheerful", "sad"]);
  assert.deepEqual(Object.keys(MAI_VOICE_STYLES).sort(), ["angry", "confused", "determined", "embarrassed", "excited", "happy", "hopeful", "joyful", "neutral", "relieved", "sad", "shouting", "whispering"]);
});

test("settings: model, timeout and confidence with environment overrides; bad values keep the defaults", () => {
  assert.deepEqual(resolveStyleAutoSettings({}, {}), { model: "github-copilot/microsoft-decision-1", timeoutMs: 2500, minConfidence: 0.35 });
  assert.deepEqual(resolveStyleAutoSettings({ model: "typesafe/jev-latest", timeoutMs: 900, minConfidence: 0.6 }, { PI_TTS_STYLE_AUTO_MODEL: "openai/gpt-6-luna" }),
    { model: "openai/gpt-6-luna", timeoutMs: 900, minConfidence: 0.6 });
  assert.deepEqual(resolveStyleAutoSettings({ timeoutMs: -1, minConfidence: 3 }, {}), { model: "github-copilot/microsoft-decision-1", timeoutMs: 2500, minConfidence: 0.35 });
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
  const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => reg });
  assert.deepEqual(await auto.resolve("Phew, it works.", { ...MAI, styleDegree: 2 }), { style: "relieved", styleDegree: 2 });
  assert.match(auto.describe(), /^auto \(last: relieved 2 · 90% · \d+ ms\)$/);
  assert.deepEqual(await auto.resolve("Running tests.", MAI), {});
  assert.deepEqual(await auto.resolve("Hmm.", MAI), {}, "below minConfidence");
  assert.match(auto.describe(), /neutral, confused below 0.35/);
  assert.deepEqual(await auto.resolve("Phew, it works.", { ...MAI, styleDegree: 1 }), { style: "relieved", styleDegree: 1 });
  assert.equal(reg.calls.length, 3, "the repeated line was not classified again");
  assert.deepEqual(reg.calls[0].labels, Object.keys(MAI_VOICE_STYLES));
  assert.equal(reg.calls[0].model, "microsoft-decision-1");
});

test("no classifier, an unknown model, a failure or a timeout: the voice's own manner, one notice per reason", async () => {
  const issues = [];
  const onIssue = (reason) => issues.push(reason);
  const none = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => ({ find() {} }), onIssue });
  assert.deepEqual(await none.resolve("Hello.", MAI), {});
  assert.deepEqual(await none.resolve("Hello again.", MAI), {});
  assert.equal(issues.length, 1);
  assert.match(issues[0], /no classifier models/);

  const unknown = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ model: "nope/x" }, {}), getRegistry: () => registry(), onIssue });
  assert.deepEqual(await unknown.resolve("Hello.", MAI), {});
  assert.match(issues.at(-1), /nope\/x is not known/);

  const failing = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => registry(() => ({ stopReason: "error", errorMessage: "HTTP 429" })), onIssue });
  assert.deepEqual(await failing.resolve("Hello.", MAI), {});
  assert.match(issues.at(-1), /failed \(HTTP 429\)/);

  let aborted = false;
  const slow = createStyleAutoResolver({
    settings: resolveStyleAutoSettings({ timeoutMs: 100 }, {}),
    getRegistry: () => registry((_text, options) => new Promise(() => options.signal.addEventListener("abort", () => { aborted = true; }))),
    onIssue,
  });
  const started = Date.now();
  assert.deepEqual(await slow.resolve("Hello.", MAI), {});
  assert.ok(Date.now() - started < 1000, "speech waits at most the timeout");
  assert.ok(aborted, "the classification is aborted");
  assert.match(issues.at(-1), /timed out after 100 ms/);

  const plain = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => registry(), onIssue });
  assert.deepEqual(await plain.resolve("Hello.", { provider: "azure", voice: "en-GB-SoniaNeural" }), {});
  assert.match(issues.at(-1), /no styles known for voice en-GB-SoniaNeural/);
});

test("the speech controller resolves style=auto before synthesis, and drops it without a resolver", async () => {
  const synthesized = [];
  const player = { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false };
  const synthesize = async (_body, options) => { synthesized.push({ style: options.style, styleDegree: options.styleDegree }); return Buffer.alloc(4); };
  const config = { ...MAI, style: "auto", styleDegree: 2, backend: "pulse", speed: 1 };
  const reg = registry(() => ({ choice: "excited", confidence: 0.8, score: 2 }));
  const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => reg });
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
      persistedSettings: { tts: { provider: "azure", voice: MAI.voice, styleDegree: 2 } },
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
