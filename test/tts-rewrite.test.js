// Rewrite profiles: each spoken line rewritten by the session's profile (a shell pipe from
// agentUtils.tts.rewrite: tools' `speech`, a model's summary, …) after narration's model wrote it
// and before its style is decided; the line as it came whenever the pipe cannot rewrite it.

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_REWRITE_PROFILES, createSpeechRewriter, previewText, resolveRewriteSettings } from "../extensions/lib/tts-rewrite.js";
import { createAgentSpeechController } from "../extensions/lib/tts-narration.js";
import { createDurableAgentAudio } from "../extensions/lib/durable-agent-audio.js";

const MAI = { provider: "azure", voice: "en-US-Harper:MAI-Voice-2.1-Flash", lang: "en-GB", speed: 1.4 };
const player = { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false };
const PATH = process.env.PATH;

/** A stand-in for tools' `speech`: strip only the web scheme. */
function fakeSpeech(dir) {
  const path = join(dir, "speech");
  writeFileSync(path, `#!/bin/sh\nsed -E 's#https?://##g'\n`);
  chmodSync(path, 0o755);
  return path;
}

test("settings: built-in off and tts-friendly, settings' profiles over them, the default and PI_TTS_REWRITE", () => {
  const none = resolveRewriteSettings(undefined, {});
  assert.equal(none.profile, "off");
  assert.deepEqual(Object.keys(none.profiles), ["off", "tts-friendly"]);
  assert.equal(none.profiles["tts-friendly"].command, BUILTIN_REWRITE_PROFILES["tts-friendly"].command);
  assert.equal(none.profiles.off.timeoutMs, 1500);

  const settings = resolveRewriteSettings({
    profile: "tts-friendly",
    timeoutMs: 900,
    profiles: {
      summary: { command: "pi -p … | speech", timeoutMs: 15000, description: "a model's summary" },
      prefix: "{ printf '%s: ' \"$PI_TTS_SESSION_NAME\"; speech; }",
      "tts-friendly": "speech --skip numbers",
      "bad name!": "x",
      default: "x",
      broken: { command: 3 },
      slow: { command: "sleep 1", timeoutMs: 999_999 },
    },
  }, {});
  assert.equal(settings.profile, "tts-friendly");
  assert.deepEqual(Object.keys(settings.profiles), ["off", "tts-friendly", "summary", "prefix", "slow"]);
  assert.deepEqual(settings.profiles.summary, { command: "pi -p … | speech", timeoutMs: 15000, description: "a model's summary" });
  assert.equal(settings.profiles.prefix.timeoutMs, 900, "the rewrite's own timeout for profiles without one");
  assert.equal(settings.profiles["tts-friendly"].command, "speech --skip numbers");
  assert.equal(settings.profiles["tts-friendly"].description, BUILTIN_REWRITE_PROFILES["tts-friendly"].description);
  assert.equal(settings.profiles.slow.timeoutMs, 900, "out of range: the rewrite's own");
  assert.deepEqual(settings.problems, ["profile name 'bad name!' left out", "profile name 'default' left out", "profile broken has no command"]);

  assert.equal(resolveRewriteSettings({ profile: "summary", profiles: { summary: "x" } }, { PI_TTS_REWRITE: "off" }).profile, "off");
  const unknown = resolveRewriteSettings({ profile: "poetry" }, {});
  assert.equal(unknown.profile, "off");
  assert.deepEqual(unknown.problems, ["default profile 'poetry' is not defined; using off"]);
});

test("a session picks its own profile; unknown names are refused; default follows settings again", () => {
  const rewriter = createSpeechRewriter({ settings: resolveRewriteSettings({ profile: "tts-friendly", profiles: { summary: "cat" } }, {}) });
  assert.deepEqual([rewriter.current().name, rewriter.current().source, rewriter.own()], ["tts-friendly", "settings", undefined]);
  assert.equal(rewriter.choose("summary").source, "session");
  assert.equal(rewriter.own(), "summary");
  assert.throws(() => rewriter.choose("poetry"), /unknown rewrite profile 'poetry' \(one of off, tts-friendly, summary, or default\)/);
  assert.equal(rewriter.own(), "summary", "a refused name changes nothing");
  for (const name of ["default", "settings", "", null]) {
    rewriter.choose("off");
    assert.equal(rewriter.choose(name).name, "tts-friendly");
    assert.equal(rewriter.own(), undefined);
  }
  assert.match(rewriter.list(), /^rewrite: tts-friendly \(settings\)\n○ off: lines said as written\n● tts-friendly \(settings\): URLs without HTTP/);
  // A saved choice whose profile left settings: settings' profile, and status says so.
  const stale = createSpeechRewriter({ settings: resolveRewriteSettings({}, {}), initial: "poetry" });
  assert.equal(stale.current().name, "off");
  assert.equal(stale.describe(), "off (settings; poetry is no longer defined)");
});

test("the profile's pipe rewrites through stdin and stdout, with the session's variables; failures say the line as it came", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tts-rewrite-"));
  try {
    const speech = fakeSpeech(tmp);
    const issues = [];
    const make = (command, extra = {}) => {
      const rewriter = createSpeechRewriter({
        settings: resolveRewriteSettings({ profile: "p", profiles: { p: { command, ...extra } } }, {}),
        env: { PATH },
        vars: () => ({ PI_TTS_SESSION_NAME: "ag-tts" }),
        cwd: () => tmp,
        onIssue: (reason) => issues.push(reason),
      });
      return rewriter;
    };
    const line = "blah https://www.github.com/a/b/pull/1";
    const ok = make(speech);
    assert.equal(await ok.rewrite(line), "blah www.github.com/a/b/pull/1");
    assert.match(ok.describe(), /^p \(settings; rewrote the last line, \d+ ms\)$/);
    assert.equal(await ok.rewrite("Nothing to change."), "Nothing to change.");
    assert.match(ok.describe(), /kept the last line/);
    // Pipes through sh -c, the session's name, the profile, the kind and the directory.
    assert.equal(await make(`${speech} | tr a-z A-Z`).rewrite(line), "BLAH WWW.GITHUB.COM/A/B/PULL/1");
    assert.equal(await make(`{ printf '%s: ' "$PI_TTS_SESSION_NAME"; cat; }`).rewrite("done"), "ag-tts: done");
    assert.equal(await make(`printf '%s %s %s' "$PI_TTS_REWRITE" "$PI_TTS_KIND" "$(basename "$PWD")"`).rewrite("x", { kind: "narrate" }), `p narrate ${tmp.split("/").at(-1)}`);

    // Not on PATH yet (rolling out): the line as it came, quietly; status says why.
    const missing = make("speech-not-installed-yet");
    assert.equal(await missing.rewrite(line), line);
    assert.match(missing.describe(), /failing: speech-not-installed-yet is not on PATH; lines said as they came/);
    assert.deepEqual(issues, []);

    // A failure, nothing printed, or too slow: the line as it came, one warning each.
    const broken = make("echo broken >&2; exit 3");
    assert.equal(await broken.rewrite(line), line);
    assert.equal(await broken.rewrite(line), line, "the same failure warns once");
    assert.equal(await make("cat >/dev/null").rewrite(line), line);
    assert.equal(await make("sleep 5", { timeoutMs: 150 }).rewrite(line), line);
    assert.deepEqual(issues, [
      "rewrite p failed (exit 3: broken); speaking lines as they came",
      "rewrite p failed (it printed nothing); speaking lines as they came",
      "rewrite p failed (timed out after 150 ms); speaking lines as they came",
    ]);

    // An abort mid-run: the line as it came, no warning.
    const controller = new AbortController();
    const pending = make("sleep 5", { timeoutMs: 5000 }).rewrite(line, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    assert.equal(await pending, line);
    assert.equal(issues.length, 3);

    // off: the line untouched.
    const off = createSpeechRewriter({ settings: resolveRewriteSettings({}, {}) });
    assert.equal(await off.rewrite(line), line);
    assert.equal(previewText(off, line, line), `rewrite: off (settings); said as typed:\n${line}`);
    assert.match(previewText(ok, line, "blah www.github.com/a/b/pull/1"), /^rewrite: p \(settings; .*\); said as:\nblah www\.github\.com\/a\/b\/pull\/1$/);

    // The environment may be a function (a pi-daemon session's variables), read for each line.
    let reads = 0;
    const envFn = createSpeechRewriter({
      settings: resolveRewriteSettings({ profile: "g", profiles: { g: "printf '%s' \"$GREETING\"" } }, {}),
      env: async () => ({ PATH, GREETING: `hi ${++reads}` }),
    });
    assert.equal(await envFn.rewrite("x"), "hi 1");
    assert.equal(await envFn.rewrite("x"), "hi 2");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the speech controller rewrites before style=auto and synthesis, in order, then adds the prefix", async () => {
  const seen = [];
  const speech = createAgentSpeechController({
    env: {},
    initialConfig: { ...MAI, style: "auto", backend: "pulse" },
    player,
    rewrite: async (text) => { seen.push(["rewrite", text]); return text.replace("https://github.com/a/b/pull/1", "github.com/a/b/pull/1"); },
    resolveStyle: async (text) => { seen.push(["style", text]); return {}; },
    synthesize: async (text) => { seen.push(["synthesize", text]); return Buffer.alloc(4); },
  });
  await speech.speak("See https://github.com/a/b/pull/1 now.", { affix: { prefix: "ag-tts: ", suffix: "" } });
  assert.deepEqual(seen, [["rewrite", "See https://github.com/a/b/pull/1 now."], ["style", "ag-tts: See github.com/a/b/pull/1 now."], ["synthesize", "ag-tts: See github.com/a/b/pull/1 now."]]);

  // Queued speech (pi-daemon's TTS daemon plays every line): a slow rewrite (a model's summary)
  // keeps a later, quicker line behind it.
  const order = [];
  const queued = createAgentSpeechController({
    env: {}, initialConfig: { provider: "daemon", daemonUrl: "http://127.0.0.1:9", style: "auto", backend: "pulse" }, player,
    rewrite: (text) => new Promise((resolve) => setTimeout(() => resolve(text), text === "first" ? 120 : 1)),
    resolveStyle: async (text) => { order.push(text); return {}; },
  });
  await Promise.allSettled([queued.speak("first"), queued.speak("second")]);
  assert.deepEqual(order, ["first", "second"]);
  // Direct speech: the newest line wins, as without a rewrite; a slow rewrite is superseded.
  const said = [];
  const direct = createAgentSpeechController({
    env: {}, initialConfig: { ...MAI, backend: "pulse" }, player,
    rewrite: (text) => new Promise((resolve) => setTimeout(() => resolve(text), text === "first" ? 120 : 1)),
    synthesize: async (text) => { said.push(text); return Buffer.alloc(4); },
  });
  const results = await Promise.all([direct.speak("first"), direct.speak("second")]);
  assert.deepEqual([said, results[0]], [["second"], { interrupted: true }]);

  const blank = createAgentSpeechController({ env: {}, initialConfig: { ...MAI, backend: "pulse" }, player, rewrite: async () => "  ", synthesize: async () => { throw new Error("not reached"); } });
  assert.deepEqual(await blank.speak("Hello.", { affix: { prefix: "x: " } }), { skipped: true });
  const throwing = createAgentSpeechController({ env: {}, initialConfig: { ...MAI, backend: "pulse" }, player, rewrite: async () => { throw new Error("boom"); }, synthesize: async (text) => { seen.push(["after a throw", text]); return Buffer.alloc(4); } });
  await throwing.speak("As it came.");
  assert.deepEqual(seen.at(-1), ["after a throw", "As it came."]);
});

test("Durable: /tts rewrite picks the session's profile, kept in its state; status, preview and the session's variables", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tts-rewrite-durable-"));
  try {
    fakeSpeech(tmp);
    const env = {
      PATH,
      PI_TTS_MUTE_PATH: join(tmp, "mute.json"),
      PI_TTS_FEED_PATH: join(tmp, "feed.jsonl"),
      PI_TTS_QUEUE_DIR: join(tmp, "queue"),
      PI_TTS_PROVIDER: "azure",
      AZURE_SPEECH_API_KEY: "fixture-key",
      AZURE_SPEECH_ENDPOINT: "https://example.invalid",
    };
    const synthesized = [];
    const rewrite = {
      profile: "tts-friendly",
      profiles: { shout: "speech | tr a-z A-Z", named: "{ printf '%s says ' \"$PI_TTS_SESSION_NAME\"; speech; }" },
    };
    const make = () => createDurableAgentAudio({
      env,
      persistedSettings: { tts: { provider: "azure", voice: MAI.voice, prefix: ">> ", rewrite } },
      createSpeech: ({ config, resolveStyle, rewrite: rewriteLine }) => createAgentSpeechController({
        env, initialConfig: config, resolveStyle, rewrite: rewriteLine, player,
        synthesize: async (body) => { synthesized.push(body); return Buffer.alloc(4); },
      }),
      createChoiceSpeech: () => ({ async speak() { return {}; }, interrupt() {}, dispose() {} }),
      which: () => "/bin/true",
      log: () => {},
    });
    const data = new Map();
    const state = { async get(key) { return data.get(key); }, async set(key, value) { data.set(key, structuredClone(value)); } };
    // `speech` is on the session's PATH (its env files), not the worker's.
    const sessionEnv = { get: () => ({}), set: () => {}, all: async () => ({ PATH: `${tmp}:${PATH}` }) };
    const ctx = { sessionId: "s1", conversationId: "c1", state, env: sessionEnv, cwd: tmp, getSessionName: async () => "ag-tts" };
    const notes = [];
    let audio = make();
    const run = (args) => audio.commands.tts.run(args, { ...ctx, notify: (t) => notes.push(t) });
    let n = 0;
    const say = async (text) => {
      await audio.observe(Object.freeze({ type: "message_end", entry: { id: `m${++n}`, conversationId: "c1", kind: "message", model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() }] } }), Object.freeze(ctx));
      await audio.idle();
      return synthesized.at(-1);
    };
    await run("on");
    assert.equal(await say("Merged https://github.com/harryaskham/merlin/pull/25."), ">> Merged github.com/harryaskham/merlin/pull/25.", "settings' profile; the prefix after the rewrite");

    await run("rewrite");
    assert.match(notes.at(-1), /^rewrite: tts-friendly \(settings; rewrote the last line, \d+ ms\)\n○ off: lines said as written\n● tts-friendly \(settings\): .*\n○ shout: speech \| tr a-z A-Z\n○ named: .*\nSet: \/tts rewrite NAME/);
    await run("off");
    await run("rewrite shout");
    assert.match(notes.at(-1), /^rewrite:shout \(session\) · scope:session/);
    assert.equal(data.get("settings").tts.rewrite, "shout");
    assert.equal(data.get("settings").tts.enabled, false, "/tts rewrite NAME leaves whether it speaks alone");
    await run("rewrite=named");
    assert.equal(data.get("settings").tts.enabled, true, "rewrite= is a /tts setting: it turns /tts on, as the others do");
    assert.equal(await say("See https://github.com/a/b/pull/1."), ">> ag-tts says See github.com/a/b/pull/1.");
    await run("rewrite poetry");
    assert.match(notes.at(-1), /^\/tts: unknown rewrite profile 'poetry' \(one of off, tts-friendly, shout, named, or default\)$/);

    // The choice outlives the worker: a new module reads it from the session's state.
    await audio.dispose?.();
    audio = make();
    await run("status");
    assert.match(notes.at(-1), /rewrite:named \(session\)/);
    assert.equal(await say("Merged https://github.com/a/b/pull/2."), ">> ag-tts says Merged github.com/a/b/pull/2.");
    await run("preview blah https://www.github.com/a/b/pull/1");
    assert.match(notes.at(-1), /^rewrite: named \(session; rewrote the last line, \d+ ms\); said as:\nag-tts says blah www\.github\.com\/a\/b\/pull\/1$/);
    await run("rewrite default");
    assert.equal(Object.hasOwn(data.get("settings").tts, "rewrite"), false);
    assert.equal(await say("See https://github.com/a/b/pull/3."), ">> See github.com/a/b/pull/3.");
    await run("preview");
    assert.match(notes.at(-1), /Usage: \/tts preview TEXT/);
    await audio.dispose?.();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
