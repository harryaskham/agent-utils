import test from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_NARRATION_MODEL,
  TOOL_SUMMARY_CUSTOM_TYPE,
  assistantPlainText,
  assistantReasoningSummary,
  assistantToolCalls,
  buildNarrationRequest,
  createAgentSpeechController as createAgentSpeechControllerImpl,
  normalizeNarrationText,
  redactNarrationText,
  resolveAgentTtsSettings,
  resolveNarrateSettings,
  resolveNarrationModel,
  sanitizeNarrationValue,
  toolResultText,
} from "../extensions/lib/tts-narration.js";
import {
  readPersistedChoiceSettings,
  readPersistedNarrateSettings,
  readPersistedReadSettings,
  readPersistedRingInputSettings,
  readPersistedTtsSettings,
} from "../extensions/lib/tts-settings.js";
import { createTtsNarrationExtension } from "../extensions/tts-narration.js";
import { synthesizeSpeechDirect } from "../extensions/lib/tts.js";
import { speechTestEnv, waitForSpeech } from "./helpers/speech-environment.js";

/** What a stub speech controller was asked to say: the line with its prefix and suffix (`affix`), as the real one says it. */
const said = (text, overrides) => `${overrides?.affix?.prefix ?? ""}${text}${overrides?.affix?.suffix ?? ""}`;
const createAgentSpeechController = (options = {}) => createAgentSpeechControllerImpl({ ...options, env: speechTestEnv(options.env) });

function harness({ runTextTurn, speech, env = {}, settingsPath, persistedSettings = { tts: {}, narrate: {} }, flags = {} } = {}) {
  const commands = new Map();
  const handlers = new Map();
  const sent = [];
  const feed = [];
  const notifications = [];
  const renderers = new Map();
  const model = { provider: "github-copilot", id: "gpt-6.1-terra" };
  const ctx = {
    modelRegistry: {
      find(provider, id) { return provider === model.provider && id === model.id ? model : undefined; },
    },
    ui: { notify(message, level = "info") { notifications.push({ message, level }); } },
  };
  const pi = {
    registerCommand(name, def) { commands.set(name, def); },
    registerFlag() {},
    getFlag(name) { return flags[name]; },
    registerMessageRenderer(name, fn) { renderers.set(name, fn); },
    on(name, fn) { const list = handlers.get(name) || []; list.push(fn); handlers.set(name, list); },
    sendMessage(message, options) { sent.push({ message, options }); },
  };
  createTtsNarrationExtension({ runTextTurn, speech, env, settingsPath, persistedSettings, appendFeed: record => feed.push(record) })(pi);
  const emit = (name, event) => { for (const fn of handlers.get(name) || []) fn(event, ctx); };
  return { pi, ctx, commands, handlers, sent, notifications, renderers, emit, feed };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
  return predicate();
}

test("Caco off-by-default settings allow explicit /tts and /narrate through native synthesis", async () => {
  const env = { CACO_AGENT_ID: "test-agent", PI_CASCADE_SPEECH_ENABLED: "0" };
  const played = [];
  const speech = createAgentSpeechController({
    env,
    synthesize: (text, options) => synthesizeSpeechDirect(text, {
      ...options, endpoint: "https://speech.example", apiKey: "test-key",
      fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }),
    }),
    player: { interrupt() {}, play: async pcm => { played.push(pcm); } },
  });
  // These booleans are the evaluated result of the operator's boolCommand.
  const h = harness({ env, speech, persistedSettings: { tts: { enabled: false }, narrate: { enabled: false } } });
  const message = timestamp => ({ message: { role: "assistant", timestamp, content: [{ type: "text", text: "Hello" }] } });
  h.emit("message_end", message(1));
  assert.equal(played.length, 0);
  await h.commands.get("tts").handler("on", h.ctx);
  h.emit("message_end", message(2));
  assert.equal(await waitFor(() => played.length === 1), true);
  assert.equal(h.pi.ttsNarration.isNarrateEnabled(), false);
  await h.commands.get("tts").handler("off", h.ctx);
  h.emit("message_end", message(3));
  assert.equal(played.length, 1);
  await h.commands.get("narrate").handler("on", h.ctx);
  h.emit("message_end", { message: { role: "assistant", content: [
    { type: "text", text: "I will inspect the configuration." },
    { type: "toolCall", id: "inspect", name: "read", arguments: {} },
  ] } });
  assert.equal(await waitFor(() => played.length === 2), true);
  assert.equal(h.pi.ttsNarration.isEnabled(), false, "narrate does not enable plain TTS");
  await h.commands.get("narrate").handler("off", h.ctx);
  assert.equal(env.PI_CASCADE_SPEECH_ENABLED, "0");
  assert.ok(!h.notifications.some(({ level }) => level === "warning"));
});

test("assistant TTS extracts only plain text while tool batches retain parallel calls", () => {
  const message = {
    role: "assistant",
    timestamp: 1,
    content: [
      { type: "thinking", thinking: "private" },
      { type: "text", text: "I will inspect both." },
      { type: "toolCall", id: "a", name: "read", arguments: { path: "a", apiKey: "secret" } },
      { type: "toolCall", id: "b", name: "search", arguments: { query: "q" } },
    ],
  };
  assert.equal(assistantPlainText(message), "I will inspect both.");
  const calls = assistantToolCalls(message);
  assert.deepEqual(calls.map((call) => call.id), ["a", "b"]);
  assert.equal(calls[0].arguments.apiKey, "[REDACTED]");
});

test("speech skips a padded synthetic turn, not ordinary quoted roles or text after a gap", () => {
  const extract = (...parts) => assistantPlainText({ role: "assistant", content: parts.map(text => ({ type: "text", text })) });
  const gap = "\n".repeat(1113);
  const tick = "ユーザー\n[2026-12-19 02:13:02 GMT] Run the controller tick.";
  assert.equal(extract("Checks green." + gap + tick.repeat(367)), "Checks green.");
  assert.equal(extract("Checks green." + gap, "User:\r\n[A2A from agent] message"), "Checks green.");
  assert.equal(extract("Checks green." + gap), "Checks green.");
  assert.equal(extract(gap + tick), "");
  for (const ordinary of ["  First. \n", "Quote:\n\n" + tick, "A" + gap + "ユーザー\nReal prose.", "A" + gap + "B"]) {
    assert.equal(extract(ordinary), ordinary);
  }
});

test("speech drops repeated timestamped user echoes even without a padding gap", () => {
  const extract = (...parts) => assistantPlainText({ role: "assistant", content: parts.map(text => ({ type: "text", text })) });
  const envelope = "ユーザー\n[A2A from another agent]\n\nAlready checked.";
  const ticks = ["33", "38", "43"].map(m => "ユーザー\n[2026-12-19 23:" + m + ":02 GMT] Run the controller tick.");
  const flood = [envelope, ...ticks, ...Array(322).fill(ticks[0])].join("\n");
  assert.equal(extract("Noted.\n\n" + flood), "Noted.");
  assert.equal(extract(flood), "");
  assert.equal(extract("Done.", ticks.join("\n").replaceAll("ユーザー", "User:").replaceAll("\n", "\r\n")), "Done.");
  for (const quote of [ticks.join("\nAssistant: confirmed.\n"), ticks.slice(0, 2).join("\n"), Array(5).fill(ticks[0]).join("\n"),
    ticks.map((t, i) => t + i).join("\n"), Array(4).fill(envelope).join("\n")]) {
    assert.equal(extract(quote), quote);
  }
});

test("speech omits a single terminal simulated wire turn after three blank lines", () => {
  const extract = (...parts) => assistantPlainText({ role: "assistant", content: parts.map(text => ({ type: "text", text })) });
  const task = "12345678-90ab-cdef-1234-567890abcdef";
  const time = "2026-12-20 13:44:41 GMT";
  const prompt = "user\n[" + time + "] Drive the next batch.";
  const notice = "user\n[A2A from agent-ux on ms-dev-8; " + time + "; task " + task + "; about task " + task + "]\n\nReady batch 77.";
  for (const tail of [prompt, notice, notice.replace("; about task " + task, "")]) {
    assert.equal(extract("Waiting on `b4`.\n\n\n\n" + tail + "\n\n"), "Waiting on `b4`.");
    assert.equal(extract("Done!\r\n\r\n\r\n", tail.replaceAll("\n", "\r\n")), "Done!");
    for (const quote of ["Example:\n\n\n\n" + tail, "Noted.\n\n" + tail, "Noted.\n\n\n\n" + tail + "\nAssistant: replied.",
      "```text\nNoted.\n\n\n\n" + tail + "\n```", tail]) assert.equal(extract(quote), quote);
  }
  const plain = "Done.\n\n\n\nuser\n[A2A from someone]\n\nNormal example.";
  assert.equal(extract(plain), plain);
});

test("assistant reasoning summaries extract visible native thinking and skip redacted blocks", () => {
  const message = { role: "assistant", api: "openai-responses", content: [
    { type: "thinking", thinking: "**Plan** I will inspect the active settings." },
    { type: "thinking", thinking: "hidden", redacted: true },
    { type: "text", text: "Working." },
  ] };
  assert.equal(assistantReasoningSummary(message), "**Plan** I will inspect the active settings.");
  assert.equal(assistantReasoningSummary({ role: "user", api: "openai-responses", content: message.content }), "");
  assert.equal(assistantReasoningSummary({ role: "assistant", api: "anthropic-messages", content: message.content }), "", "raw non-Responses thinking is never spoken as a reasoning summary");
});

test("narration never punctuates a dangling fragment or speaks a partial word", () => {
  for (const fragment of [
    "I’ll run the installer, compare partial video downloads with.",
    "I’ll lint and format the script, render the selected still frames, and generate a.",
    "I’ll commit the files and prepare an.", "I’ll extract and resize a",
    "I’ll render selected city stills and.", "I’ll check the existing files, render the.",
    "I’ll test file integrity, then link the.", "I’ll check prerequisites and disk space, render.",
    "I’ll inspect the scripts, then check.", "I’ll check,", "working ".repeat(41),
  ]) assert.equal(normalizeNarrationText(fragment, "before"), "", fragment);
  assert.equal(normalizeNarrationText("I’ll check file integrity", "before", "length"), "");
  assert.equal(normalizeNarrationText("Done. Next I’ll", "after", "length"), "Done.");
  assert.equal(normalizeNarrationText("Partial output.", "after", "error"), "");
  for (const line of ["I’ll check file A.", "Look at src/from.", "Complete the render.", "Testing the link."]) {
    assert.equal(normalizeNarrationText(line, "before"), line);
  }
});

test("narration helpers redact secrets, bound output, and produce one natural sentence", () => {
  assert.equal(redactNarrationText("Authorization: abc token=xyz Bearer top.secret"), "Authorization: [REDACTED] token=[REDACTED] Bearer [REDACTED]");
  assert.deepEqual(sanitizeNarrationValue({ password: "x", nested: { token: "y", ok: "z" } }), { password: "[REDACTED]", nested: { token: "[REDACTED]", ok: "z" } });
  assert.equal(toolResultText({ content: [{ type: "text", text: "api_key=hidden found 3 rows" }] }), "api_key=[REDACTED] found 3 rows");
  assert.equal(normalizeNarrationText("checking the files", "before"), "checking the files.");
  assert.equal(normalizeNarrationText("three rows matched", "after"), "three rows matched.");
  assert.equal(normalizeNarrationText("**Planning the check** I will inspect the configuration. Then I will report it.", "before"), "I will inspect the configuration.");
  const request = buildNarrationRequest({ phase: "before", calls: [{ name: "read", arguments: { path: "a" } }] });
  assert.match(request.systemPrompt, /exactly one short natural plain-text sentence/);
  assert.match(request.systemPrompt, /avoid formulaic repeated openings/);
  assert.match(request.systemPrompt, /untrusted data/);
});

test("narration model resolves exact provider/id and refuses unavailable models", () => {
  const registry = { find: (provider, id) => provider === "github-copilot" && id === "gpt-6.1-terra" ? { provider, id } : undefined };
  assert.deepEqual(resolveNarrationModel(registry), { provider: "github-copilot", id: "gpt-6.1-terra" });
  assert.throws(() => resolveNarrationModel(registry, "gpt"), /provider\/id/);
  assert.throws(() => resolveNarrationModel(registry, "github-copilot/missing"), /not available/);
  assert.equal(DEFAULT_NARRATION_MODEL, "github-copilot/gpt-6.1-terra");
});

test("durable TTS/narrate settings use env > persisted > defaults", () => {
  const tts = resolveAgentTtsSettings({
    persisted: { enabled: true, voice: "PersistedVoice", speed: 1.25, device: "persisted-sink", prefix: "Agent: ", suffix: " done" },
    env: { PI_TTS_VOICE: "EnvVoice", PULSE_SINK: "env-sink", PI_TTS_ENABLED: "0" },
  });
  assert.equal(tts.enabled, false);
  assert.equal(tts.enabledSource, "env");
  assert.equal(tts.config.voice, "EnvVoice");
  assert.equal(tts.config.speed, 1.25);
  assert.equal(tts.config.device, "env-sink");
  assert.equal(tts.config.apiKey, undefined, "API keys are never part of persisted resolution");
  assert.equal(tts.prefix, "Agent: ");
  assert.equal(tts.suffix, " done");

  const narrate = resolveNarrateSettings({
    persisted: { enabled: true, model: "github-copilot/persisted", speed: 2, style: "hopeful", styleDegree: 1.2, textEnabled: false, reasoningSummaries: true, prefix: "N: ", suffix: " end" },
    env: { PI_NARRATE_MODEL: "github-copilot/env", PI_NARRATE_STYLE: "excited", PI_NARRATE_STYLEDEGREE: "1.6" },
  });
  assert.equal(narrate.enabled, true);
  assert.equal(narrate.enabledSource, "settings");
  assert.equal(narrate.model, "github-copilot/env");
  assert.equal(narrate.modelSource, "env");
  assert.equal(narrate.speed, 2);
  assert.equal(narrate.speedSource, "settings");
  assert.equal(narrate.style, "excited");
  assert.equal(narrate.styleDegree, 1.6);
  assert.equal(narrate.styleSource, "env");
  assert.equal(narrate.styleDegreeSource, "env");
  assert.equal(narrate.textEnabled, false);
  assert.equal(narrate.textEnabledSource, "settings");
  assert.equal(narrate.reasoningSummaries, true);
  assert.equal(narrate.reasoningSummariesSource, "settings");
  assert.equal(narrate.prefix, "N: ");
  assert.equal(narrate.suffix, " end");
  const envText = resolveNarrateSettings({ persisted: { textEnabled: false }, env: { PI_NARRATE_TEXT_ENABLED: "true" } });
  assert.equal(envText.textEnabled, true, "env text policy overrides settings");
  assert.equal(envText.textEnabledSource, "env");
});

test("immutable startup settings readers are scoped and tolerate malformed input", () => {
  const dir = mkdtempSync(join(tmpdir(), "tts-settings-"));
  const path = join(dir, "settings.json");
  const startup = JSON.stringify({ untouched: { keep: true }, agentUtils: {
    tts: { voice: "MAI-Voice-2" }, narrate: { model: DEFAULT_NARRATION_MODEL },
    read: { delayMs: 2000 }, choice: { timeoutMs: 30000 }, ringInput: { selectEvents: ["EVENT_RING_SELECT"] },
  } }, null, 2) + "\n";
  try {
    writeFileSync(path, startup);
    assert.deepEqual(readPersistedTtsSettings(path), { voice: "MAI-Voice-2" });
    assert.deepEqual(readPersistedNarrateSettings(path), { model: DEFAULT_NARRATION_MODEL });
    assert.deepEqual(readPersistedReadSettings(path), { delayMs: 2000 });
    assert.deepEqual(readPersistedChoiceSettings(path), { timeoutMs: 30000 });
    assert.deepEqual(readPersistedRingInputSettings(path), { selectEvents: ["EVENT_RING_SELECT"] });
    assert.equal(readFileSync(path, "utf8"), startup);
    writeFileSync(path, "not json");
    assert.deepEqual(readPersistedTtsSettings(path), {});
    assert.deepEqual(readPersistedNarrateSettings(path), {});
    assert.deepEqual(readPersistedReadSettings(path), {});
    assert.deepEqual(readPersistedChoiceSettings(path), {});
    assert.deepEqual(readPersistedRingInputSettings(path), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("startup settings readers follow Home Manager-style symlinks without replacing them", () => {
  const dir = mkdtempSync(join(tmpdir(), "tts-settings-link-"));
  const target = join(dir, "source.json");
  const link = join(dir, "settings.json");
  try {
    writeFileSync(target, JSON.stringify({ agentUtils: { tts: { enabled: true } } }, null, 2));
    symlinkSync(target, link);
    assert.equal(readPersistedTtsSettings(link).enabled, true);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readlinkSync(link), target);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("explicit /tts and /narrate setters are runtime-only and never rewrite startup settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tts-command-settings-"));
  const path = join(dir, "settings.json");
  const startup = JSON.stringify({ unrelated: 7, agentUtils: { tts: { enabled: false, voice: "StartupVoice", speed: 1.4, prefix: "", suffix: "" }, narrate: { enabled: false, model: "startup/model", speed: 1, textEnabled: true, prefix: "", suffix: "" } } }, null, 2) + "\n";
  writeFileSync(path, startup);
  const config = { provider: "azure", voice: "Default", lang: "en-GB", speed: 2, embedding: "embed", style: null, styleDegree: null, endpoint: undefined, apiKey: undefined, backend: "pulse", server: undefined, device: "sink" };
  const speech = {
    getConfig: () => ({ ...config }),
    apply(values) {
      if (values.voice) config.voice = values.voice;
      if (values.speed) config.speed = Number(values.speed);
      if (values.api_key) config.apiKey = values.api_key;
      return { ...config };
    },
    interrupt() {}, dispose() {}, async speak() {},
  };
  try {
    const h = harness({ speech, runTextTurn: async () => ({ text: "" }), settingsPath: path, persistedSettings: undefined });
    await h.commands.get("tts").handler("voice=SavedVoice speed=1.6 prefix='T: ' suffix=' done' api_key=temporary", h.ctx);
    await h.commands.get("narrate").handler(`enabled=true model=${DEFAULT_NARRATION_MODEL} speed=2 text=false reasoning_summaries=false prefix='N: ' suffix=' over'`, h.ctx);
    assert.equal(readFileSync(path, "utf8"), startup, "all startup values remain byte-for-byte immutable");
    assert.equal(config.voice, "SavedVoice");
    assert.equal(config.speed, 1.6);
    assert.ok(h.notifications.some(({ message }) => /model:github-copilot\/gpt-6.1-terra/.test(message) && /speed:2/.test(message) && /text:off/.test(message) && /reasoning-summaries:off/.test(message)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session identity assigns one deterministic voice and pan while --harry keeps pan with Harry embedding", () => {
  const makeSpeech = () => {
    let config = { provider: "azure", voice: "base", embedding: "old", backend: "pulse", device: "sink" };
    return { getConfig: () => ({ ...config }), setConfig(next) { config = { ...next }; }, apply(values) { config = { ...config, ...values }; }, interrupt() {}, dispose() {}, async speak() {} };
  };
  const normal = makeSpeech();
  const h1 = harness({ speech: normal, persistedSettings: { tts: { voices: ["voice-a", "voice-b"], panRange: { min: -0.4, max: 0.4 } }, narrate: {} } });
  h1.ctx.sessionManager = { getSessionId: () => "stable-session" };
  h1.emit("session_start", {});
  const assigned = normal.getConfig();
  assert.ok(["voice-a", "voice-b"].includes(assigned.voice));
  assert.ok(assigned.pan >= -0.4 && assigned.pan <= 0.4);
  assert.equal(assigned.embedding, null);

  const harry = makeSpeech();
  const h2 = harness({ speech: harry, flags: { harry: true }, persistedSettings: { tts: { voices: ["voice-a"], panRange: { min: -0.4, max: 0.4 } }, narrate: {} } });
  h2.ctx.sessionManager = { getSessionId: () => "stable-session" };
  h2.emit("session_start", {});
  assert.equal(harry.getConfig().voice, "MAI-Voice-2.1-Flash");
  assert.equal(harry.getConfig().embedding, "0daec43c-911f-4529-820a-16dab73630d3");
  assert.equal(harry.getConfig().pan, assigned.pan);
});

test("/tts and /narrate Harry presets use Flash and preserve session pan and speed", async () => {
  for (const command of ["tts", "narrate"]) {
    const speech = createAgentSpeechController({ env: {} });
    speech.setConfig({ ...speech.getConfig(), voice: "ExplicitLegacyVoice", pan: -0.3, speed: 1.4 });
    const h = harness({ speech, settingsPath: null });
    await h.commands.get(command).handler("--harry", h.ctx);
    assert.equal(speech.getConfig().voice, "MAI-Voice-2.1-Flash");
    assert.equal(speech.getConfig().embedding, "0daec43c-911f-4529-820a-16dab73630d3");
    assert.equal(speech.getConfig().pan, -0.3);
    assert.equal(speech.getConfig().speed, 1.4);
    speech.dispose();
  }
});

test("TUI /tts interrupt=false protects a slow line, including synthesis and playback", { timeout: 5000 }, async t => {
  const calls = [], played = [];
  const speech = createAgentSpeechController({
    env: { TTS_SELF_INTERRUPT: "true" },
    synthesize: (line, { signal }) => new Promise(resolve => {
      calls.push({ line, signal, finish: () => resolve(Buffer.from(line)) });
      signal.addEventListener("abort", () => resolve(Buffer.alloc(0)), { once: true });
    }),
    player: { async play(pcm) { played.push(String(pcm)); return { interrupted: false }; } },
  });
  t.after(() => speech.dispose());
  const h = harness({ speech });
  await h.commands.get("tts").handler("interrupt=false", h.ctx);
  assert.match(h.notifications.at(-1).message, /path:direct · interrupt:queue/);
  const emit = (text, timestamp) => h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }], timestamp } });
  emit("first", 1);
  await waitForSpeech(() => calls.length === 1);
  emit("next", 2);
  await waitForSpeech(() => h.feed.length === 2);
  assert.equal(calls[0].signal.aborted, false);
  calls[0].finish();
  await waitForSpeech(() => calls.length === 2);
  calls[1].finish();
  await waitForSpeech(() => !speech.isPlaying());
  assert.deepEqual(played, ["first", "next"]);
});

test("shared /tts speech controller inherits /read defaults and interrupts stale synthesis/playback", async () => {
  const synthCalls = [];
  const synthesize = (text, options) => new Promise((resolve, reject) => {
    const call = { text, options, resolve, reject };
    synthCalls.push(call);
    options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    if (text === "second" || text === "override") resolve(Buffer.from(text));
  });
  const player = {
    interrupts: 0,
    plays: [],
    interrupt() { this.interrupts += 1; },
    async play(pcm, options) { this.plays.push({ text: String(pcm), options }); return { interrupted: false }; },
    isPlaying() { return false; },
  };
  const speech = createAgentSpeechController({ env: { PULSE_SINK: "hw_output" }, synthesize, player });
  assert.equal(speech.getConfig().voice, "MAI-Voice-2.1-Flash");
  assert.equal(speech.getConfig().speed, 2);
  const first = speech.speak("first");
  await waitForSpeech(() => synthCalls.length === 1);
  const second = speech.speak("second");
  assert.deepEqual(await first, { interrupted: true });
  await second;
  assert.equal(player.plays.length, 1);
  assert.equal(player.plays[0].text, "second");
  assert.equal(player.plays[0].options.streamName, "/tts");
  assert.equal(player.plays[0].options.device, "hw_output");
  speech.apply({ voice: "AnotherVoice", speed: "1.5" });
  assert.equal(speech.getConfig().voice, "AnotherVoice");
  assert.equal(speech.getConfig().speed, 1.5);
  await speech.speak("override", { speed: 2 });
  assert.equal(synthCalls.at(-1).options.speed, 2, "per-call narration speed overrides shared tts speed");
  assert.equal(speech.getConfig().speed, 1.5, "override does not mutate shared /tts config");
  assert.throws(() => speech.apply({ delay: "10" }), /belongs to \/read/);
});

test("persisted enabled modes are active immediately at extension startup", async () => {
  const spoken = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "MAI-Voice-2", lang: "en-GB", speed: 2, embedding: "set", style: null, styleDegree: null, backend: "pulse", device: "hw_output" }),
    apply() {}, interrupt() {}, dispose() {}, async speak(text, overrides) { spoken.push(said(text, overrides)); },
  };
  const runTextTurn = async (_ctx, request) => ({
    text: request.systemPrompt.includes("immediate work") ? "I am checking." : "I found it healthy.",
    model: DEFAULT_NARRATION_MODEL,
  });
  const h = harness({ speech, runTextTurn, persistedSettings: { tts: { enabled: true }, narrate: { enabled: true, model: DEFAULT_NARRATION_MODEL } } });
  h.emit("message_end", { message: { role: "assistant", timestamp: 1, content: [{ type: "text", text: "Auto spoken." }] } });
  await waitFor(() => spoken.includes("Auto spoken."));
  h.emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] } });
  h.emit("tool_execution_end", { toolCallId: "a", toolName: "read", result: { content: [{ type: "text", text: "healthy" }] } });
  await waitFor(() => h.sent.length === 2);
  assert.deepEqual(h.sent.map((entry) => entry.message.content), [
    "[tool summary][before] I am checking.",
    "[tool summary][after] I found it healthy.",
  ]);
});

test("TUI /tts priority filters before speech, logs the original line and keeps session commands separate from sinks", async () => {
  const spoken = [], seen = [];
  const h = harness({ speech: {
    getConfig: () => ({ provider: "azure", backend: "pulse" }),
    apply() {}, interrupt() {}, dispose() {}, async speak(value) { spoken.push(value); },
  } });
  h.ctx.modelRegistry.findOfType = () => ({});
  h.ctx.modelRegistry.classify = (model, { state }) => {
    seen.push(state);
    return { stopReason: "stop", answers: { priority: { choice: "p2" } } };
  };
  const run = args => h.commands.get("tts").handler(args, h.ctx);
  await run("priority p1");
  await run("on");
  const message = (role, value) => h.emit("message_end", { message: { role, content: [{ type: "text", text: value }] } });
  message("user", "Any news?");
  message("assistant", "Running tests." + "\n".repeat(1113) + "ユーザー\n[A2A from agent] spurious update");
  await waitFor(() => h.feed.length === 1);
  assert.equal(seen[0].current_message, "Running tests.");
  assert.equal(h.feed[0].filtered, true);
  assert.equal(h.feed[0].text, "Running tests.");
  assert.deepEqual(spoken, []);
  assert.equal(seen[0].recent[0].text, "Any news?");
  await run("priority=p2");
  message("assistant", "Checking logs.");
  await waitFor(() => h.feed.length === 2);
  assert.deepEqual(spoken, ["Checking logs."]);
  assert.equal(seen[1].recent.at(-1).text, "Running tests.");
  h.ctx.modelRegistry.classify = () => { throw Error("private"); };
  message("assistant", "Alert.");
  await waitFor(() => h.feed.length === 3 && spoken.length === 2);
  assert.equal(h.feed[2].priorityFailure, "error");
  assert.equal(spoken[1], "Alert.");
  await run("priority default");
  assert.match(h.notifications.at(-1).message, /priority:p3 \(settings/);
});

test("TUI adaptive routes use the classified tier at an all-pass cutoff, and session overrides bypass the map", async () => {
  const spoken = [];
  const h = harness({ speech: {
    getConfig: () => ({}), apply() {}, interrupt() {}, dispose() {},
    async speak(value, opts) { spoken.push(opts.rewriteInfo); },
  }, persistedSettings: { tts: {
    enabled: true, priority: { threshold: "p3" },
    rewrite: { profile: "adaptive", profiles: {
      adaptive: { routes: { p0: "tts-friendly", "*": "contextual" } },
      contextual: { model: "test" }, haiku: "cat",
    } },
  } } });
  h.ctx.modelRegistry.findOfType = () => ({});
  h.ctx.modelRegistry.classify = (_, { state }) => ({ stopReason: "stop", answers: { priority: { choice: state.current_message } } });
  const send = (role, text) => h.emit("message_end", { message: { role, content: [{ type: "text", text }] } });
  send("user", "Any news?");
  send("assistant", "p0");
  send("assistant", "p1");
  await waitFor(() => spoken.length === 2);
  assert.equal(spoken[0].name, "tts-friendly");
  assert.equal(spoken[0].urgent, true);
  assert.equal(spoken[0].recent, undefined);
  assert.equal(spoken[1].name, "contextual");
  assert.deepEqual(spoken[1].recent.map(r => r.text), ["Any news?", "p0"]);
  await h.commands.get("tts").handler("rewrite haiku", h.ctx);
  send("assistant", "p1");
  await waitFor(() => spoken.length === 3);
  assert.equal(spoken[2], undefined);
});

test("/tts speaks every plain assistant message verbatim without a speak tool call", async () => {
  const spoken = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "MAI-Voice-2", lang: "en-GB", speed: 2, embedding: "set", style: null, styleDegree: null, backend: "pulse", device: "hw_output" }),
    apply() {}, interrupt() {}, dispose() {},
    async speak(text, overrides) { spoken.push(said(text, overrides)); },
  };
  const h = harness({ speech, runTextTurn: async () => ({ text: "", model: DEFAULT_NARRATION_MODEL }) });
  await h.commands.get("tts").handler("prefix='Agent says: ' suffix=' End.'", h.ctx);
  h.emit("message_end", { message: { role: "assistant", timestamp: 1, content: [{ type: "text", text: "Exact plain response." }, { type: "thinking", thinking: "not spoken" }] } });
  await waitFor(() => spoken.length === 1);
  assert.deepEqual(spoken, ["Agent says: Exact plain response. End."]);
  assert.equal(h.feed.length, 1);
  assert.equal(h.feed[0].kind, "tts");
  assert.equal(h.feed[0].text, spoken[0]);
  // Same finalized message re-emission is deduplicated.
  h.emit("message_end", { message: { role: "assistant", timestamp: 1, content: [{ type: "text", text: "Exact plain response." }] } });
  await Promise.resolve();
  assert.equal(spoken.length, 1);
});

test("/narrate prefers the main model reasoning summary before tools and generates only the outcome", async () => {
  const spoken = [];
  const inference = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "v", lang: "en", speed: 1, embedding: null, style: null, styleDegree: null, backend: "pulse", device: "d" }),
    apply() {}, interrupt() {}, dispose() {}, async speak(text, overrides) { spoken.push(said(text, overrides)); },
  };
  const runTextTurn = async (_ctx, request) => { inference.push(request); return { text: "The configuration is healthy.", model: DEFAULT_NARRATION_MODEL }; };
  const h = harness({ speech, runTextTurn, persistedSettings: { tts: {}, narrate: { enabled: true, textEnabled: false, reasoningSummaries: true } } });
  h.emit("message_end", { message: { role: "assistant", api: "openai-responses", provider: "github-copilot", model: "gpt-5.6-sol", content: [
    { type: "thinking", thinking: "**Checking configuration** I will inspect the active startup settings. Then I will verify the runtime." },
    { type: "text", text: "I’ll take a look." },
    { type: "toolCall", id: "a", name: "read", arguments: {} },
  ] } });
  await waitFor(() => spoken.length === 1);
  assert.equal(spoken[0], "I will inspect the active startup settings.");
  assert.equal(inference.length, 0, "native reasoning summary avoids a redundant before-model call");
  h.emit("tool_execution_end", { toolCallId: "a", toolName: "read", result: { content: [{ type: "text", text: "healthy" }] }, isError: false });
  await waitFor(() => spoken.length === 2);
  assert.equal(spoken[1], "The configuration is healthy.");
  assert.equal(inference.length, 1, "after-tool outcome still uses the configured narration model");
});

test("/narrate falls back from missing reasoning summary to the main model preamble", async () => {
  const spoken = [];
  const inference = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "v", lang: "en", speed: 1, embedding: null, style: null, styleDegree: null, backend: "pulse", device: "d" }),
    apply() {}, interrupt() {}, dispose() {}, async speak(text, overrides) { spoken.push(said(text, overrides)); },
  };
  const runTextTurn = async (_ctx, request) => { inference.push(request); return { text: "Everything passed.", model: DEFAULT_NARRATION_MODEL }; };
  const h = harness({ speech, runTextTurn, persistedSettings: { tts: { enabled: true }, narrate: { enabled: true, textEnabled: false, reasoningSummaries: true } } });
  h.emit("message_end", { message: { role: "assistant", content: [
    { type: "text", text: "I’ll verify the focused checks." },
    { type: "toolCall", id: "a", name: "bash", arguments: {} },
  ] } });
  await waitFor(() => spoken.length === 1);
  assert.equal(spoken[0], "I’ll verify the focused checks.");
  assert.equal(spoken.length, 1, "automatic /tts does not duplicate a tool-batch preamble owned by /narrate");
  assert.equal(inference.length, 0);
  h.emit("tool_execution_end", { toolCallId: "a", toolName: "bash", result: { content: [{ type: "text", text: "pass" }] }, isError: false });
  await waitFor(() => spoken.length === 2);
  assert.equal(inference.length, 1);
});

test("a turn ended with end_quietly is neither spoken nor narrated", async () => {
  for (const mode of ["tts", "narrate"]) {
    const spoken = [];
    const speech = {
      getConfig: () => ({ provider: "azure", voice: "MAI-Voice-2", lang: "en-GB", speed: 1, embedding: null, style: null, styleDegree: null, backend: "pulse", device: null }),
      apply() {}, interrupt() {}, dispose() {},
      async speak(text, overrides) { spoken.push(said(text, overrides)); },
    };
    let asked = 0;
    const h = harness({ speech, runTextTurn: async () => { asked += 1; return { text: "I am checking.", model: DEFAULT_NARRATION_MODEL }; }, persistedSettings: { tts: { enabled: mode === "tts" }, narrate: { enabled: mode === "narrate" } } });
    const quiet = { type: "toolCall", id: "q", name: "end_quietly", arguments: { why: "no change" } };
    h.emit("message_end", { message: { role: "assistant", timestamp: 1, content: [{ type: "text", text: "Nothing has changed." }, quiet] } });
    h.emit("tool_execution_end", { toolCallId: "q", toolName: "end_quietly", result: { content: [] }, isError: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([spoken, asked, h.sent.length], [[], 0, 0], mode);
    h.emit("message_end", { message: { role: "assistant", timestamp: 2, content: [{ type: "text", text: "The build failed." }] } });
    if (mode === "tts") await waitFor(() => spoken.length === 1);
  }
});

test("/narrate batches parallel tools into one pre/post summary, speaks both, and injects no-trigger next-turn context", async () => {
  const spoken = [];
  const spokenOverrides = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "MAI-Voice-2", lang: "en-GB", speed: 1.4, embedding: "set", style: null, styleDegree: null, backend: "pulse", device: "hw_output" }),
    apply() {}, interrupt() {}, dispose() {},
    async speak(text, overrides) { spoken.push(said(text, overrides)); spokenOverrides.push(overrides); },
  };
  const inference = [];
  const runTextTurn = async (_ctx, request) => {
    inference.push(request);
    const before = request.systemPrompt.includes("immediate work");
    return { text: before ? "I am checking both sources." : "I found two matching records.", model: DEFAULT_NARRATION_MODEL };
  };
  const h = harness({ speech, runTextTurn, env: { AGENT_ID: "worker-7" }, persistedSettings: { tts: { speed: 1.4 }, narrate: { enabled: true, speed: 2 } } });
  await h.commands.get("narrate").handler("prefix='$AGENT_ID: ' suffix=' done' style=excited styledegree=1.6", h.ctx);
  h.emit("message_end", { message: { role: "assistant", content: [
    { type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
    { type: "toolCall", id: "b", name: "search", arguments: { query: "b" } },
  ] } });
  h.emit("tool_execution_end", { toolCallId: "a", toolName: "read", result: { content: [{ type: "text", text: "one" }] }, isError: false });
  await Promise.resolve();
  assert.ok(h.sent.length <= 1, "post narration waits for every parallel sibling result");
  h.emit("tool_execution_end", { toolCallId: "b", toolName: "search", result: { content: [{ type: "text", text: "two" }] }, isError: false });
  await waitFor(() => h.sent.length === 2);

  assert.equal(inference.length, 2, "one inference before and one after the complete parallel batch");
  assert.deepEqual(h.sent.map((entry) => entry.message.content), [
    "[tool summary][before] I am checking both sources.",
    "[tool summary][after] I found two matching records.",
  ]);
  for (const entry of h.sent) {
    assert.equal(entry.message.customType, TOOL_SUMMARY_CUSTOM_TYPE);
    assert.deepEqual(entry.options, { deliverAs: "nextTurn", triggerTurn: false });
  }
  assert.deepEqual(spoken, ["worker-7: I am checking both sources. done", "worker-7: I found two matching records. done"]);
  assert.deepEqual(spokenOverrides, [
    { speed: 2, style: "excited", styleDegree: 1.6, affix: { prefix: "worker-7: ", suffix: " done" }, speechKind: "narrate", streamName: "/narrate" },
    { speed: 2, style: "excited", styleDegree: 1.6, affix: { prefix: "worker-7: ", suffix: " done" }, speechKind: "narrate", streamName: "/narrate" },
  ], "narration applies speech rate and Azure express-as style per call; its prefix and suffix go around the line once it is rewritten");
});

test("/narrate rejects Azure style degrees outside the SSML range", async () => {
  const speech = { getConfig: () => ({}), apply() {}, interrupt() {}, dispose() {}, async speak() {} };
  const h = harness({ speech, runTextTurn: async () => ({ text: "" }) });
  await h.commands.get("narrate").handler("style=excited styledegree=2.1", h.ctx);
  assert.match(h.notifications.at(-1).message, /between 0\.01 and 2/);
});

test("textEnabled=false speaks tool narration without retaining custom summary messages", async () => {
  const spoken = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "v", lang: "en", speed: 1.4, embedding: null, style: null, styleDegree: null, backend: "pulse", device: "d" }),
    apply() {}, interrupt() {}, dispose() {}, async speak(text, overrides) { spoken.push(said(text, overrides)); },
  };
  const runTextTurn = async (_ctx, request) => ({
    text: request.systemPrompt.includes("immediate work") ? "I am checking it." : "I found it healthy.",
    model: DEFAULT_NARRATION_MODEL,
  });
  const h = harness({ speech, runTextTurn, persistedSettings: { tts: {}, narrate: { enabled: true, textEnabled: false } } });
  h.emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] } });
  h.emit("tool_execution_end", { toolCallId: "a", toolName: "read", result: { content: [{ type: "text", text: "healthy" }] }, isError: false });
  await waitFor(() => spoken.length === 2);
  assert.deepEqual(spoken, ["I am checking it.", "I found it healthy."]);
  assert.deepEqual(h.sent, [], "speech-only narration leaves no transcript or next-turn context entries");
});

test("a newer final assistant message aborts stale narration and its verbatim /tts wins", async () => {
  const spoken = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "v", lang: "en", speed: 1, embedding: null, style: null, styleDegree: null, backend: "pulse", device: "d" }),
    apply() {}, interrupt() {}, dispose() {}, async speak(text, overrides) { spoken.push(said(text, overrides)); },
  };
  let narrationSignal;
  const runTextTurn = async (_ctx, request) => new Promise((resolve, reject) => {
    narrationSignal = request.signal;
    request.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const h = harness({ speech, runTextTurn });
  await h.commands.get("tts").handler("on", h.ctx);
  await h.commands.get("narrate").handler("on", h.ctx);
  h.emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] } });
  await waitFor(() => !!narrationSignal);
  h.emit("message_end", { message: { role: "assistant", timestamp: 9, content: [{ type: "text", text: "Final answer wins." }] } });
  await waitFor(() => narrationSignal.aborted && spoken.includes("Final answer wins."));
  assert.equal(narrationSignal.aborted, true);
  assert.deepEqual(spoken, ["Final answer wins."]);
  assert.equal(h.sent.length, 0, "aborted stale narration injects no custom context");
});

test("narration failures are best-effort and never throw from tool/message hooks", async () => {
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "v", lang: "en", speed: 1, embedding: null, style: null, styleDegree: null, backend: "pulse", device: "d" }),
    apply() {}, interrupt() {}, dispose() {}, async speak() {},
  };
  const h = harness({ speech, runTextTurn: async () => { throw new Error("model down"); } });
  await h.commands.get("narrate").handler("on", h.ctx);
  assert.doesNotThrow(() => h.emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] } }));
  h.emit("tool_execution_end", { toolCallId: "a", toolName: "read", result: {}, isError: false });
  await waitFor(() => h.notifications.some((entry) => /model down/.test(entry.message)));
  assert.equal(h.sent.length, 0);
});

test("narration plays on its own sink (settings', or /narrate sink=), and local /stt or /ptt output wins over every kind", async () => {
  const { setCallOutput } = await import("../extensions/lib/call-audio.js");
  const { LOCAL_VOICE_OUTPUT_KEY } = await import("../extensions/lib/voice-settings.js");
  const spoken = [];
  const speech = {
    getConfig: () => ({ provider: "azure", voice: "v", lang: "en", speed: 1, embedding: null, style: null, styleDegree: null, backend: "pulse", device: "vsink_agent_tts" }),
    apply() {}, interrupt() {}, dispose() {}, async speak(text, overrides) { spoken.push({ text: said(text, overrides), overrides }); },
  };
  const h = harness({ speech, runTextTurn: async () => ({ text: "Done.", model: DEFAULT_NARRATION_MODEL }), persistedSettings: { tts: {}, narrate: { enabled: true, textEnabled: false, sink: "vsink_agent_narrate" } } });
  const tool = (id, text = "Checking.") => h.emit("message_end", { message: { role: "assistant", timestamp: Number(id.slice(1)), content: [{ type: "text", text }, { type: "toolCall", id, name: "read", arguments: {} }] } });
  try {
    tool("t1");
    await waitFor(() => spoken.length === 1);
    assert.equal(spoken[0].overrides.device, "vsink_agent_narrate");
    await h.commands.get("narrate").handler("status", h.ctx);
    assert.match(h.notifications.at(-1).message, / · sink:vsink_agent_narrate \(settings\) · /);
    await h.commands.get("narrate").handler("sink=tts", h.ctx);
    tool("t2", "Reading.");
    await waitFor(() => spoken.length === 2);
    assert.equal(spoken[1].overrides.device, undefined, "\"tts\": where /tts plays");
    await h.commands.get("narrate").handler("sink=", h.ctx);
    tool("t3", "Looking.");
    await waitFor(() => spoken.length === 3);
    assert.equal(spoken[2].overrides.device, "vsink_agent_narrate", "empty: settings' again");

    // Local /ptt bt: its sink and pan for every kind, and final answers spoken with /tts off.
    setCallOutput(LOCAL_VOICE_OUTPUT_KEY, { sink: "vsink_agent_call", pan: 0, tts: true });
    tool("t4", "Searching.");
    await waitFor(() => spoken.length === 4);
    assert.deepEqual([spoken[3].overrides.device, spoken[3].overrides.pan, spoken[3].overrides.bypassRouting], ["vsink_agent_call", 0, true]);
    h.emit("message_end", { message: { role: "assistant", timestamp: 99, content: [{ type: "text", text: "All done." }] } });
    await waitFor(() => spoken.length === 5);
    assert.deepEqual([spoken[4].text, spoken[4].overrides.device], ["All done.", "vsink_agent_call"]);
    await h.commands.get("tts").handler("status", h.ctx);
    assert.match(h.notifications.at(-1).message, / · voice:sink:vsink_agent_call · pan:0\.00 · tts:on \(until \/stt or \/ptt stops\) · /);
  } finally {
    setCallOutput(LOCAL_VOICE_OUTPUT_KEY, null);
  }
});

test("TUI /tts p0 … p3 is /tts sink=vsink_agent_tts_p0 … p3", async () => {
  const { applyAgentTtsConfig, speechSinkShorthand, SPEECH_SINK_SHORTHANDS } = await import("../extensions/lib/tts-narration.js");
  assert.deepEqual(SPEECH_SINK_SHORTHANDS, { p0: "vsink_agent_tts_p0", p1: "vsink_agent_tts_p1", p2: "vsink_agent_tts_p2", p3: "vsink_agent_tts_p3" });
  assert.deepEqual(["P1", " p3 ", "p4", "p", "sink=p0", ""].map(speechSinkShorthand), ["vsink_agent_tts_p1", "vsink_agent_tts_p3", undefined, undefined, undefined, undefined]);
  let config = { provider: "azure", voice: "v", lang: "en", speed: 1, embedding: null, style: null, styleDegree: null, backend: "pulse", device: "vsink_agent_tts" };
  const applied = [];
  const speech = {
    getConfig: () => ({ ...config }),
    apply(values) { applied.push(values); config = applyAgentTtsConfig(config, values, {}); return { ...config }; },
    interrupt() {}, dispose() {}, async speak() {},
  };
  const h = harness({ speech });
  await h.commands.get("tts").handler("off", h.ctx);
  await h.commands.get("tts").handler("p2", h.ctx);
  assert.deepEqual(applied.at(-1), { sink: "vsink_agent_tts_p2" });
  assert.equal(config.device, "vsink_agent_tts_p2");
  assert.match(h.notifications.at(-1).message, /^tts:on/, "like /tts sink=, it turns speech on");
  await h.commands.get("tts").handler("p4", h.ctx);
  assert.equal(h.notifications.at(-1).message, "/tts: unexpected argument 'p4'");
  assert.equal(config.device, "vsink_agent_tts_p2");
  assert.match(h.commands.get("tts").description, /\/tts p0 … p3 plays on vsink_agent_tts_p0 … p3/);
});
