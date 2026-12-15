// preprocessor.command: each spoken line rewritten by a command (tools' `speech`) after
// narration's model wrote it and before its style is decided; the line as it came whenever the
// command cannot rewrite it.

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSpeechPreprocessor, previewText, resolvePreprocessorSettings } from "../extensions/lib/tts-preprocess.js";
import { createAgentSpeechController } from "../extensions/lib/tts-narration.js";
import { createDurableAgentAudio } from "../extensions/lib/durable-agent-audio.js";

const MAI = { provider: "azure", voice: "en-US-Harper:MAI-Voice-2.1-Flash", lang: "en-GB", speed: 1.4 };
const player = { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false };

/** A stand-in for tools' `speech`: the GitHub PR URL said as words. */
function fakeSpeech(dir) {
  const path = join(dir, "speech");
  writeFileSync(path, `#!/bin/sh\nsed -E 's#https?://(www\\.)?github\\.com/[^/ ]+/([^/ ]+)/pull/([0-9]+)#\\2 PR \\3#g'\n`);
  chmodSync(path, 0o755);
  return path;
}

test("settings: preprocessor.command (or a string), its timeout, and environment overrides", () => {
  assert.deepEqual(resolvePreprocessorSettings(undefined, {}), { command: "", timeoutMs: 1500 });
  assert.deepEqual(resolvePreprocessorSettings({ command: " speech ", timeoutMs: 800 }, {}), { command: "speech", timeoutMs: 800 });
  assert.deepEqual(resolvePreprocessorSettings("speech | sed s/a/b/", {}), { command: "speech | sed s/a/b/", timeoutMs: 1500 });
  assert.equal(resolvePreprocessorSettings({ command: "speech", enabled: false }, {}).command, "");
  assert.equal(resolvePreprocessorSettings({ command: "speech", timeoutMs: 5 }, {}).timeoutMs, 1500, "out of range: the default");
  assert.deepEqual(resolvePreprocessorSettings({ command: "speech" }, { PI_TTS_PREPROCESSOR_COMMAND: "speech --skip numbers", PI_TTS_PREPROCESSOR_TIMEOUT_MS: "900" }), { command: "speech --skip numbers", timeoutMs: 900 });
  assert.equal(resolvePreprocessorSettings({ command: "speech" }, { PI_TTS_PREPROCESSOR_COMMAND: "" }).command, "", "an empty override turns it off");
});

test("the command rewrites the line through stdin and stdout; any failure says the line as it came", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tts-preprocess-"));
  try {
    const speech = fakeSpeech(tmp);
    const issues = [];
    const make = (command, extra = {}) => createSpeechPreprocessor({ settings: resolvePreprocessorSettings({ command, ...extra }, {}), env: { PATH: process.env.PATH }, onIssue: (reason) => issues.push(reason) });
    const line = "blah https://www.github.com/a/b/pull/1";
    const ok = make(speech);
    assert.equal(await ok.preprocess(line), "blah b PR 1");
    assert.match(ok.describe(), /speech \(rewrote the last line, \d+ ms\)$/);
    assert.equal(await ok.preprocess("Nothing to change."), "Nothing to change.");
    assert.match(ok.describe(), /kept the last line/);
    // Pipes, through sh -c.
    assert.equal(await make(`${speech} | tr a-z A-Z`).preprocess(line), "BLAH B PR 1");

    // Not on PATH yet (rolling out): the line as it came, quietly; status says why.
    const missing = make("speech-not-installed-yet");
    assert.equal(await missing.preprocess(line), line);
    assert.match(missing.describe(), /failing: speech-not-installed-yet is not on PATH; lines said as they came/);
    assert.deepEqual(issues, []);

    // A failure, nothing printed, or too slow: the line as it came, one warning each.
    const broken = make("echo broken >&2; exit 3");
    assert.equal(await broken.preprocess(line), line);
    assert.equal(await broken.preprocess(line), line, "the same failure warns once");
    assert.equal(await make("cat >/dev/null").preprocess(line), line);
    assert.equal(await make("sleep 5", { timeoutMs: 150 }).preprocess(line), line);
    assert.deepEqual(issues, [
      "preprocessor echo failed (exit 3: broken); speaking lines as they came",
      "preprocessor cat failed (it printed nothing); speaking lines as they came",
      "preprocessor sleep failed (timed out after 150 ms); speaking lines as they came",
    ]);

    // An abort mid-run: the line as it came, no warning.
    const controller = new AbortController();
    const pending = make("sleep 5", { timeoutMs: 5000 }).preprocess(line, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    assert.equal(await pending, line);
    assert.equal(issues.length, 3);

    // No command: off, and the line untouched.
    const off = make("");
    assert.equal(await off.preprocess(line), line);
    assert.equal(off.describe(), "off");
    assert.equal(previewText(off, line, line), `preprocessor: off (agentUtils.tts.preprocessor.command); said as typed:\n${line}`);
    assert.match(previewText(ok, line, "blah b PR 1"), /^preprocessor: \S*speech \(.*\); said as:\nblah b PR 1$/);

    // The environment may be a function (a pi-daemon session's variables), read for each line.
    let reads = 0;
    const envFn = createSpeechPreprocessor({ settings: resolvePreprocessorSettings({ command: "printf '%s' \"$GREETING\"" }, {}), env: async () => ({ PATH: process.env.PATH, GREETING: `hi ${++reads}` }) });
    assert.equal(await envFn.preprocess("x"), "hi 1");
    assert.equal(await envFn.preprocess("x"), "hi 2");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the speech controller preprocesses before style=auto and synthesis; an empty result is skipped", async () => {
  const seen = [];
  const speech = createAgentSpeechController({
    env: {},
    initialConfig: { ...MAI, style: "auto", backend: "pulse" },
    player,
    preprocess: async (text) => { seen.push(["preprocess", text]); return text.replace("https://github.com/a/b/pull/1", "b PR 1"); },
    resolveStyle: async (text) => { seen.push(["style", text]); return {}; },
    synthesize: async (text) => { seen.push(["synthesize", text]); return Buffer.alloc(4); },
  });
  await speech.speak("See https://github.com/a/b/pull/1 now.");
  assert.deepEqual(seen, [["preprocess", "See https://github.com/a/b/pull/1 now."], ["style", "See b PR 1 now."], ["synthesize", "See b PR 1 now."]]);
  const blank = createAgentSpeechController({ env: {}, initialConfig: { ...MAI, backend: "pulse" }, player, preprocess: async () => "  ", synthesize: async () => { throw new Error("not reached"); } });
  assert.deepEqual(await blank.speak("Hello."), { skipped: true });
  const throwing = createAgentSpeechController({ env: {}, initialConfig: { ...MAI, backend: "pulse" }, player, preprocess: async () => { throw new Error("boom"); }, synthesize: async (text) => { seen.push(["after a throw", text]); return Buffer.alloc(4); } });
  await throwing.speak("As it came.");
  assert.deepEqual(seen.at(-1), ["after a throw", "As it came."]);
});

test("Durable: preprocessor.command runs with the session's variables; /tts preview and status show it", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tts-preprocess-durable-"));
  try {
    fakeSpeech(tmp);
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
    const audio = createDurableAgentAudio({
      env,
      persistedSettings: { tts: { provider: "azure", voice: MAI.voice, preprocessor: { command: "speech" } } },
      createSpeech: ({ config, resolveStyle, preprocess }) => createAgentSpeechController({
        env, initialConfig: config, resolveStyle, preprocess, player,
        synthesize: async (body) => { synthesized.push(body); return Buffer.alloc(4); },
      }),
      createChoiceSpeech: () => ({ async speak() { return {}; }, interrupt() {}, dispose() {} }),
      which: () => "/bin/true",
      log: () => {},
    });
    const data = new Map();
    const state = { async get(key) { return data.get(key); }, async set(key, value) { data.set(key, value); } };
    // `speech` is on the session's PATH (its env files), not the worker's.
    const sessionEnv = { get: () => ({}), set: () => {}, all: async () => ({ PATH: `${tmp}:${process.env.PATH}` }) };
    const ctx = { sessionId: "s1", conversationId: "c1", state, env: sessionEnv };
    const notes = [];
    const run = (args) => audio.commands.tts.run(args, { ...ctx, notify: (t) => notes.push(t) });
    await run("on");
    const end = (text, id) => Object.freeze({ type: "message_end", entry: { id, conversationId: "c1", kind: "message", model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() }] } });
    await audio.observe(end("Merged https://github.com/harryaskham/merlin/pull/25.", "m1"), Object.freeze(ctx));
    await audio.idle();
    assert.deepEqual(synthesized, ["Merged merlin PR 25."]);
    await run("preview blah https://www.github.com/a/b/pull/1");
    assert.match(notes.at(-1), /^preprocessor: speech \(rewrote the last line, \d+ ms\); said as:\nblah b PR 1$/);
    await run("status");
    assert.match(notes.at(-1), /preprocessor:speech \(rewrote the last line, \d+ ms\)/);
    await run("preview");
    assert.match(notes.at(-1), /Usage: \/tts preview TEXT/);
    await audio.dispose?.();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
