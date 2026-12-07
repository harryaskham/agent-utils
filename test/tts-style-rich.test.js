// Rich style=auto: each line's delivery from `ssml --tag` (tools ssml-cli 0.3+), passed through
// as an SSML fragment inside the agent's own voice; one style per line until ssml can tag, or
// when tagging fails. A fake `ssml` stands in for the binary throughout.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RichTagError, createRichTagger, ssmlSpeechArgs, summarizePlan, taggableText } from "../extensions/lib/tts-style-rich.js";
import { createStyleAutoResolver, formatStyleHistory, resolveStyleAutoSettings } from "../extensions/lib/tts-style-auto.js";
import { createAgentSpeechController } from "../extensions/lib/tts-narration.js";
import { assertSpeechFragment, buildAzureSpeechSsml } from "../extensions/lib/tts.js";
import { createDurableAgentAudio } from "../extensions/lib/durable-agent-audio.js";

const MAI = { provider: "azure", voice: "en-US-Harper:MAI-Voice-2.1-Flash", lang: "en-GB", speed: 1.4 };
const PLAN = { version: 1, segments: [{ text: "It works!", style: "excited", degree: 1.4, rate: 10, pause_ms: 250, emphasis: [{ text: "works", level: "moderate" }] }, { text: "Now the docs.", style: "calm" }], meta: { requests: 1 } };
const FRAGMENT = "<lang xml:lang='en-GB'><mstts:express-as style='excited' styledegree='1.4'><prosody rate='+54.00%' pitch='+0.00%' volume='100.00'>It <emphasis level='moderate'>works</emphasis>!</prosody></mstts:express-as><break time='250ms'/><mstts:express-as style='calm'><prosody rate='+40.00%' pitch='+0.00%' volume='100.00'>Now the docs.</prosody></mstts:express-as></lang>";
const HELP_03 = "Usage: ssml [OPTIONS] [TEXT]\n      --tag\n      --print-plan\n      --plan <FILE>\n      --fragment\n";
const HELP_04 = `${HELP_03}      --style-scope <SCOPE>\n`;
/** ssml 0.4: one style for the whole line, at plan level; a segment may opt out with "none". */
const PLAN_04 = { version: 1, style: "relieved", degree: 1.2, segments: [{ text: "It works!", pitch: 4, pause_ms: 250 }, { text: "Now the docs.", emphasis: [{ text: "docs", level: "moderate" }] }], meta: { style_scope: "text" } };
const HELP_02 = "Usage: ssml [OPTIONS] [TEXT]\n      --style <STYLE>\n      --print-style\n";

/** A fake `ssml`: `answer(args, stdin)` gives { code, stdout, stderr } (or throws, or never answers). */
function fakeSsml(answer) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; setImmediate(() => child.emit("close", null)); return true; };
    const input = [];
    child.stdin.on("data", (chunk) => input.push(chunk));
    child.stdin.on("end", async () => {
      const call = { command, args, stdin: Buffer.concat(input).toString("utf8"), env: options.env };
      calls.push(call);
      let reply;
      try { reply = await answer(args, call.stdin); } catch (error) { child.emit("error", error); return; }
      if (reply === undefined || child.killed) return;
      if (reply.stdout) child.stdout.write(reply.stdout);
      if (reply.stderr) child.stderr.write(reply.stderr);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", reply.code ?? 0));
    });
    return child;
  };
  return { calls, spawnImpl };
}

/** ssml 0.3: help, then a plan for --tag --print-plan, then the fragment for --plan - --fragment. */
const ssml03 = (overrides = {}) => async (args, stdin) => {
  if (args.includes("--help")) return { stdout: HELP_03 };
  if (args.includes("--tag")) return overrides.tag ? overrides.tag(stdin) : { stdout: JSON.stringify(PLAN) };
  if (args.includes("--plan")) return overrides.render ? overrides.render(stdin) : { stdout: `${FRAGMENT}\n` };
  return { code: 2, stderr: "unexpected" };
};

test("ssml's arguments name the agent's own voice, language, speed, pitch and volume", () => {
  assert.deepEqual(ssmlSpeechArgs(MAI), ["--voice", "en-US-Harper:MAI-Voice-2.1-Flash", "--model", "MAI-Voice-2.1-Flash", "--lang", "en-GB", "--speed", "1.4"]);
  assert.deepEqual(ssmlSpeechArgs({ voice: "en-US-Grant:MAI-Voice-2-Flash", pitch: -4, volume: 80 }), ["--voice", "en-US-Grant:MAI-Voice-2-Flash", "--model", "MAI-Voice-2-Flash", "--pitch", "-4", "--volume", "80"]);
  assert.deepEqual(ssmlSpeechArgs({ voice: "en-US-Harper:MAI-Voice-9" }).slice(2, 4), ["--model", "MAI-Voice-2.1-Flash"], "an unknown suffix still names the voice as is");
  assert.deepEqual(ssmlSpeechArgs({ voice: "MAI-Voice-2" }).slice(0, 4), ["--voice", "MAI-Voice-2", "--model", "MAI-Voice-2"]);
  assert.deepEqual(ssmlSpeechArgs({ voice: "en-GB-SoniaNeural" }).slice(0, 4), ["--voice", "en-GB-SoniaNeural", "--model", "azure"]);
  assert.equal(ssmlSpeechArgs({}), undefined);
  assert.deepEqual(summarizePlan(PLAN), { segments: 2, styles: ["excited", "calm"], pauses: 1, emphasis: 1, prosody: 1 });
});

test("the tagger: plan with --tag --print-plan, then the fragment rendered offline with --plan -; cached", async () => {
  const fake = fakeSsml(ssml03());
  const env = { PATH: "/bin", OPENAI_API_KEY: "k" };
  const tagger = createRichTagger({ env, spawnImpl: fake.spawnImpl, timeoutMs: 4000 });
  const tagged = await tagger.tag("  It works! Now the docs.  ", MAI);
  assert.equal(tagged.fragment, FRAGMENT);
  assert.deepEqual(tagged.summary, summarizePlan(PLAN));
  assert.deepEqual(fake.calls.map((call) => call.args.filter((arg) => arg.startsWith("--")).join(" ")), [
    "--help",
    "--voice --model --lang --speed --tag --print-plan --classifier-timeout",
    "--voice --model --lang --speed --plan --fragment",
  ]);
  assert.equal(fake.calls[1].stdin, "It works! Now the docs.", "the line goes on stdin, never as an argument");
  assert.equal(fake.calls[1].args.at(-1), "4");
  assert.deepEqual(JSON.parse(fake.calls[2].stdin), PLAN);
  assert.equal(fake.calls[2].args[fake.calls[2].args.indexOf("--plan") + 1], "-");
  assert.equal(fake.calls[1].env, env, "the session's environment: PATH and the classifier's keys");
  const again = await tagger.tag("It works! Now the docs.", MAI);
  assert.equal(again.cached, true);
  assert.equal(fake.calls.length, 3, "the same line in the same voice is not tagged twice");
  assert.equal(tagger.state(), "ok");
});

test("the tagger falls back while ssml cannot tag: an older ssml, none, a failed batch, a bad render; slow means plain", async () => {
  let clock = 0;
  const old = fakeSsml(async (args) => (args.includes("--help") ? { stdout: HELP_02 } : { code: 2, stderr: "error: unexpected argument '--tag' found" }));
  const tagger = createRichTagger({ spawnImpl: old.spawnImpl, now: () => clock });
  await assert.rejects(tagger.tag("Hello.", MAI), (error) => error instanceof RichTagError && error.code === "unavailable" && error.fallback && /has no --tag yet/.test(error.message));
  await assert.rejects(tagger.tag("Hello.", MAI), { code: "unavailable" });
  assert.equal(old.calls.length, 1, "probed once; not again for five minutes");
  clock += 5 * 60_000;
  await assert.rejects(tagger.tag("Hello.", MAI), { code: "unavailable" });
  assert.equal(old.calls.length, 2, "probed again: a cltv switch may have brought ssml 0.3");

  const missing = fakeSsml(async () => { throw Object.assign(new Error("spawn ssml ENOENT"), { code: "ENOENT" }); });
  await assert.rejects(createRichTagger({ spawnImpl: missing.spawnImpl }).tag("Hello.", MAI), (error) => error.code === "unavailable" && /ssml is not installed/.test(error.message));

  const failing = fakeSsml(ssml03({ tag: () => ({ code: 1, stderr: "ssml: segments 1–2: classifier HTTP 401\n" }) }));
  await assert.rejects(createRichTagger({ spawnImpl: failing.spawnImpl }).tag("Hello.", MAI), (error) => error.fallback === true && /ssml --tag failed \(segments 1–2: classifier HTTP 401\)/.test(error.message));
  const badRender = fakeSsml(ssml03({ render: () => ({ stdout: "<speak>nope</speak>" }) }));
  await assert.rejects(createRichTagger({ spawnImpl: badRender.spawnImpl }).tag("Hello.", MAI), /printed no <lang> elements/);

  const slow = fakeSsml(ssml03({ tag: () => new Promise(() => {}) }));
  await assert.rejects(createRichTagger({ spawnImpl: slow.spawnImpl, timeoutMs: 50 }).tag("Hello.", MAI), (error) => error.code === "timeout" && error.fallback === false);
  const controller = new AbortController();
  const pending = createRichTagger({ spawnImpl: slow.spawnImpl, timeoutMs: 5000 }).tag("Hello.", MAI, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, { code: "aborted" });
});

/** A one-style classifier that always answers `choice`. */
function oneStyle(choice = "relieved") {
  const classifier = { provider: "github-copilot", id: "microsoft-decision-1" };
  const calls = [];
  return {
    calls,
    getModelOfType: (type, provider, id) => (provider === classifier.provider && id === classifier.id ? classifier : undefined),
    async classify(_model, context) { calls.push(context.state.spoken_text); return { stopReason: "stop", answers: { style: { choice, confidence: 0.9 }, intensity: { score: 2 } } }; },
  };
}

test("the resolver: rich where the caller passes SSML; one style per line otherwise, while unavailable, or after a failure", async () => {
  const settings = resolveStyleAutoSettings({}, {});
  const issues = [];
  const reg = oneStyle();
  const tagger = createRichTagger({ spawnImpl: fakeSsml(ssml03()).spawnImpl });
  const auto = createStyleAutoResolver({ settings, getRegistry: () => reg, onIssue: (reason) => issues.push(reason), tagger });
  assert.match(auto.describe(), /^auto \(rich, ssml --tag; github-copilot\/microsoft-decision-1; nothing spoken yet\)$/);
  const rich = await auto.resolve("It works! Now the docs.", MAI, { rich: true });
  assert.equal(rich.fragment, FRAGMENT);
  assert.equal(rich.style, undefined);
  assert.match(auto.describe(), /^auto \(rich, last: 2 segments · excited, calm · 1 with prosody · 1 pause · 1 stressed · \d+ ms\)$/);
  assert.deepEqual(reg.calls, [], "no one-style classification for a rich line");
  // A caller that cannot pass SSML through (the speech daemon, OpenAI): one style.
  const one = await auto.resolve("Phew, fixed.", MAI, { rich: false });
  assert.deepEqual([one.style, one.fragment], ["relieved", undefined]);

  // ssml without --tag (rolling out): one style, no notice; status says why.
  const old = createStyleAutoResolver({ settings, getRegistry: () => reg, onIssue: (reason) => issues.push(reason), tagger: createRichTagger({ spawnImpl: fakeSsml(async () => ({ stdout: HELP_02 })).spawnImpl }) });
  assert.equal((await old.resolve("Phew, fixed.", MAI, { rich: true })).style, "relieved");
  assert.match(old.describe(), /^auto \(one style per line: ssml has no --tag yet \(tools ssml-cli 0\.3\+\) · last: relieved /);
  assert.deepEqual(issues, []);

  // A failing tagger: one notice, then one style per line.
  const failing = createStyleAutoResolver({ settings, getRegistry: () => reg, onIssue: (reason) => issues.push(reason), tagger: createRichTagger({ spawnImpl: fakeSsml(ssml03({ tag: () => ({ code: 1, stderr: "ssml: classifier HTTP 401" }) })).spawnImpl }) });
  assert.equal((await failing.resolve("One.", MAI, { rich: true })).style, "relieved");
  assert.equal((await failing.resolve("Two.", MAI, { rich: true })).style, "relieved");
  assert.deepEqual(issues, ["style=auto: rich delivery failed (ssml --tag failed (classifier HTTP 401))"]);

  // A slow tagger: that line in the voice's own manner, without waiting for a classifier too.
  const slow = createStyleAutoResolver({ settings, getRegistry: () => reg, tagger: createRichTagger({ spawnImpl: fakeSsml(ssml03({ tag: () => new Promise(() => {}) })).spawnImpl, timeoutMs: 30 }) });
  const before = reg.calls.length;
  assert.deepEqual(await slow.resolve("Slow.", MAI, { rich: true }), {});
  assert.equal(reg.calls.length, before);
  assert.match(slow.describe(), /none: rich: ssml --tag timed out after 30 ms/);

  // Settings' rich: false keeps one style per line, with no tagger at all.
  const off = createStyleAutoResolver({ settings: resolveStyleAutoSettings({ rich: false }, {}), getRegistry: () => reg });
  assert.equal((await off.resolve("Phew.", MAI, { rich: true })).style, "relieved");
  assert.doesNotMatch(off.describe(), /rich|one style per line/);
});

test("the speech controller passes a rich line through inside the agent's voice; a refused one is spoken plainly, then one style", async () => {
  const synthesized = [];
  let refuse = false;
  const synthesize = async (_body, options) => {
    synthesized.push({ fragment: options.ssmlFragment, style: options.style });
    if (refuse && options.ssmlFragment) throw new Error("azure-speech HTTP 400; response body omitted");
    return Buffer.alloc(4);
  };
  const player = { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false };
  const issues = [];
  const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => oneStyle(), onIssue: (reason) => issues.push(reason), tagger: createRichTagger({ spawnImpl: fakeSsml(ssml03()).spawnImpl }) });
  const resolveStyle = (text, config, options) => auto.resolve(text, config, options);
  const speech = createAgentSpeechController({ env: {}, initialConfig: { ...MAI, style: "auto", backend: "pulse" }, synthesize, player, resolveStyle });
  await speech.speak("It works! Now the docs.");
  assert.deepEqual(synthesized.at(-1), { fragment: FRAGMENT, style: undefined });
  assert.equal(speech.getConfig().ssmlFragment, undefined, "a line's fragment never sticks to the settings");

  refuse = true;
  await speech.speak("It works! Now the docs.");
  assert.deepEqual(synthesized.slice(-2), [{ fragment: FRAGMENT, style: undefined }, { fragment: undefined, style: undefined }]);
  await speech.speak("Phew, fixed.");
  assert.deepEqual(synthesized.at(-1), { fragment: undefined, style: "relieved" }, "Azure refused rich SSML: one style per line from then on");
  assert.match(issues.at(-1), /Azure refused a rich line \(HTTP 400; 2 segments, styles excited, calm\)/);

  // The speech daemon builds its own SSML: one style per line there.
  const daemonSeen = [];
  const daemon = createAgentSpeechController({
    env: {}, initialConfig: { ...MAI, provider: "daemon", style: "auto", backend: "pulse" }, synthesize, player,
    // Seen, then interrupted: no speech daemon is reached.
    resolveStyle: async (text, config, options) => { daemonSeen.push(options.rich); daemon.interrupt(); return {}; },
  });
  assert.deepEqual(await daemon.speak("Hello."), { interrupted: true });
  assert.deepEqual(daemonSeen, [false]);
});

test("Azure SSML: a fragment goes inside the configured voice and embedding, with nothing else around it; never a voice of its own", () => {
  const ssml = buildAzureSpeechSsml({ text: "It works! Now the docs.", voice: MAI.voice, lang: "en-GB", speed: 1.4, embedding: "0daec43c", style: "joyful", fragment: FRAGMENT });
  assert.equal(ssml, `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xmlns:mstts='http://www.w3.org/2001/mstts' xml:lang='en-GB'><voice name='en-US-Harper:MAI-Voice-2.1-Flash'><mstts:ttsembedding speakerProfileId='0daec43c'>${FRAGMENT}</mstts:ttsembedding></voice></speak>`);
  for (const bad of ["<voice name='en-US-Ava'>x</voice>", "<lang xml:lang='en-GB'><mstts:ttsembedding speakerProfileId='x'>y</mstts:ttsembedding></lang>", "<speak>x</speak>", "<audio src='https://x'/>", "<?xml version='1.0'?>", "<!ENTITY x 'y'>", ""]) {
    assert.throws(() => assertSpeechFragment(bad), /azure-speech: (SSML fragment|empty SSML fragment)/, bad);
  }
  assert.equal(assertSpeechFragment(FRAGMENT), FRAGMENT);
});

test("the tagger strips what ssml refuses (ANSI sequences, XML-illegal controls) and takes its environment per run", async () => {
  assert.equal(taggableText("\u001b[1;32mGreen\u001b[0m build\u0007 done.\u000c Next\ttab.\uffff"), "Green build  done.  Next\ttab.");
  const fake = fakeSsml(ssml03());
  let runs = 0;
  const tagger = createRichTagger({ spawnImpl: fake.spawnImpl, env: async () => ({ PATH: "/bin", OPENAI_API_KEY: `key-${++runs}` }) });
  await tagger.tag("\u001b[31mIt works!\u001b[0m Now the docs.", MAI);
  assert.equal(fake.calls[1].stdin, "It works! Now the docs.");
  assert.deepEqual(fake.calls.map((call) => call.env.OPENAI_API_KEY), ["key-1", "key-2", "key-2"], "the probe, then both runs of one line, each with the environment of its time");
  // An environment that fails is the process's own.
  const failing = fakeSsml(ssml03());
  await createRichTagger({ spawnImpl: failing.spawnImpl, env: async () => { throw new Error("closed"); } }).tag("Hi.", MAI);
  assert.equal(failing.calls[1].env, process.env);
});

test("/tts styles: what the latest lines got, each rich line by segment, fallbacks and refusals said", async () => {
  let clock = Date.parse("2026-12-06T22:41:05Z");
  const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => oneStyle(), now: () => clock, tagger: createRichTagger({ spawnImpl: fakeSsml(ssml03()).spawnImpl, now: () => clock }) });
  const rich = await auto.resolve("It works! Now the docs.", MAI, { rich: true });
  clock += 1000;
  await auto.resolve("Phew, fixed.", MAI, { rich: false });
  clock += 1000;
  await auto.resolve("Hello there.", { voice: "en-US-Iris:MAI-Voice-2.1-Flash" }, { rich: false });
  rich.reject();
  const history = auto.history();
  assert.equal(history.length, 3);
  assert.equal(history[0].refused, true);
  const text = formatStyleHistory(history, { clock: (at) => new Date(at).toISOString().slice(11, 19) });
  assert.equal(text, [
    "style=auto, the last 3 lines (newest last):",
    "22:41:05 rich, 2 segments · 0 ms · refused by Azure (HTTP 400), spoken plainly",
    '   1. excited 1.4 · rate +10% · pause 250 ms · stress "works": "It works!"',
    '   2. calm: "Now the docs."',
    '22:41:06 one style: relieved 1.2 · 90%: "Phew, fixed."',
    '22:41:07 plain: voice en-US-Iris:MAI-Voice-2.1-Flash takes no styles: "Hello there."',
  ].join("\n"));
  assert.equal(formatStyleHistory([]), "style=auto: nothing spoken with it yet in this session.");

  // A line after a failed tagging says why it got one style; history keeps the latest 12.
  const failing = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => oneStyle(), tagger: createRichTagger({ spawnImpl: fakeSsml(ssml03({ tag: () => ({ code: 1, stderr: "ssml: classifier HTTP 500" }) })).spawnImpl }) });
  for (let i = 0; i < 14; i += 1) await failing.resolve(`Line ${i}.`, MAI, { rich: true });
  assert.equal(failing.history().length, 12);
  assert.match(formatStyleHistory(failing.history()).split("\n").at(-1), /one style \(rich: ssml --tag failed \(classifier HTTP 500\)\): relieved 1\.2 · 90%: "Line 13\."$/);
});

test("Durable: ssml runs with the session's variables (ctx.env.all()), and /tts styles shows the line", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "style-rich-"));
  try {
    // A fake ssml 0.3 that notes the key it was given.
    const seen = join(tmp, "seen.txt");
    const ssml = join(tmp, "ssml");
    writeFileSync(ssml, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(seen)}, (process.env.OPENAI_API_KEY || "-") + "\\n");
if (args.includes("--help")) { process.stdout.write(${JSON.stringify(HELP_03)}); process.exit(0); }
if (args.includes("--tag")) { process.stdout.write(${JSON.stringify(JSON.stringify(PLAN))}); process.exit(0); }
process.stdout.write(${JSON.stringify(FRAGMENT)} + "\\n");
`);
    chmodSync(ssml, 0o755);
    const env = {
      PATH: process.env.PATH,
      PI_TTS_MUTE_PATH: join(tmp, "mute.json"),
      PI_TTS_FEED_PATH: join(tmp, "feed.jsonl"),
      PI_TTS_QUEUE_DIR: join(tmp, "queue"),
      PI_TTS_PROVIDER: "azure",
      AZURE_SPEECH_API_KEY: "fixture-key",
      AZURE_SPEECH_ENDPOINT: "https://example.invalid",
      OPENAI_BASE_URL: "http://litellm.invalid/v1",
    };
    const synthesized = [];
    const audio = createDurableAgentAudio({
      env,
      persistedSettings: { tts: { provider: "azure", voice: MAI.voice, styleAuto: { ssmlCommand: ssml } } },
      createSpeech: ({ config, resolveStyle }) => createAgentSpeechController({
        env,
        initialConfig: config,
        resolveStyle,
        synthesize: async (_body, options) => { synthesized.push(options.ssmlFragment); return Buffer.alloc(4); },
        player: { async play() { return { interrupted: false }; }, interrupt() {}, isPlaying: () => false },
      }),
      createChoiceSpeech: () => ({ async speak() { return {}; }, interrupt() {}, dispose() {} }),
      which: () => "/bin/true",
      log: () => {},
    });
    const data = new Map();
    const state = { async get(key) { return data.get(key); }, async set(key, value) { data.set(key, value); } };
    // pi-daemon's env access: the profile's env files and the session's own variables.
    const sessionEnv = { get: () => ({}), set: () => {}, all: async () => ({ OPENAI_API_KEY: "session-key", OPENAI_BASE_URL: "http://litellm.invalid/v1" }) };
    const ctx = { sessionId: "s1", conversationId: "c1", state, env: sessionEnv };
    const notes = [];
    await audio.commands.tts.run("on", { ...ctx, notify: (t) => notes.push(t) });
    await audio.commands.tts.run("style=auto", { ...ctx, notify: (t) => notes.push(t) });
    const end = (text, id) => Object.freeze({ type: "message_end", entry: { id, conversationId: "c1", kind: "message", model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() }] } });
    await audio.observe(end("It works! Now the docs.", "m1"), Object.freeze(ctx));
    await audio.idle();
    assert.deepEqual(synthesized, [FRAGMENT]);
    assert.deepEqual(readFileSync(seen, "utf8").trim().split("\n"), ["session-key", "session-key", "session-key"], "the worker has no key; the session's variables do");
    await audio.commands.tts.run("styles", { ...ctx, notify: (t) => notes.push(t) });
    assert.match(notes.at(-1), /^style=auto, the last line \(newest last\):\n\d\d:\d\d:\d\d rich, 2 segments · \d+ ms\n {3}1\. excited 1\.4 · rate \+10% · pause 250 ms · stress "works": "It works!"\n {3}2\. calm: "Now the docs\."$/);
    await audio.dispose?.();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ssml 0.4: a line-wide style at plan level counts for every segment; --style-scope only where ssml takes it", async () => {
  assert.deepEqual(summarizePlan(PLAN_04), { segments: 2, styles: ["relieved"], pauses: 1, emphasis: 1, prosody: 1 });
  const optOut = { ...PLAN_04, segments: [PLAN_04.segments[0], { ...PLAN_04.segments[1], style: "none" }, { text: "Oh no!", style: "sad", degree: 1.6 }] };
  assert.deepEqual(summarizePlan(optOut).styles, ["relieved", "sad"]);

  const clock = Date.parse("2026-12-07T00:50:00Z");
  const history = (plan) => {
    const auto = createStyleAutoResolver({ settings: resolveStyleAutoSettings({}, {}), getRegistry: () => oneStyle(), now: () => clock, tagger: createRichTagger({ spawnImpl: fakeSsml(ssml03({ tag: () => ({ stdout: JSON.stringify(plan) }) })).spawnImpl, now: () => clock }) });
    return auto.resolve("It works! Now the docs.", MAI, { rich: true }).then(() => formatStyleHistory(auto.history(), { clock: (at) => new Date(at).toISOString().slice(11, 19) }));
  };
  assert.equal(await history(PLAN_04), [
    "style=auto, the last line (newest last):",
    "00:50:00 rich, 2 segments, relieved 1.2 throughout · 0 ms",
    "   1. pitch +4% · pause 250 ms: \"It works!\"",
    "   2. stress \"docs\": \"Now the docs.\"",
  ].join("\n"));
  assert.equal((await history(optOut)).split("\n").slice(2).join("\n"), [
    "   1. relieved 1.2 · pitch +4% · pause 250 ms: \"It works!\"",
    "   2. plain · stress \"docs\": \"Now the docs.\"",
    "   3. sad 1.6: \"Oh no!\"",
  ].join("\n"));
  const flat = { ...PLAN_04, style: undefined, degree: undefined, segments: [{ text: "Plain." }] };
  assert.match(await history(flat), /rich, 1 segment, no style · 0 ms\n {3}1\. as the line: "Plain\."/);

  // --style-scope: settings or PI_TTS_STYLE_SCOPE; passed only to an ssml whose help lists it.
  assert.equal(resolveStyleAutoSettings({ styleScope: "Sentence" }, {}).styleScope, "sentence");
  assert.equal(resolveStyleAutoSettings({ styleScope: "paragraph" }, { PI_TTS_STYLE_SCOPE: "text" }).styleScope, "text");
  assert.equal(Object.hasOwn(resolveStyleAutoSettings({ styleScope: "word" }, {}), "styleScope"), false);
  const tagArgs = async (help, styleScope) => {
    const fake = fakeSsml(async (args) => (args.includes("--help") ? { stdout: help } : ssml03()(args)));
    await createRichTagger({ spawnImpl: fake.spawnImpl, styleScope }).tag("Hi there.", MAI);
    return fake.calls.find((call) => call.args.includes("--tag")).args;
  };
  const scoped = await tagArgs(HELP_04, "sentence");
  assert.deepEqual(scoped.slice(scoped.indexOf("--tag"), scoped.indexOf("--tag") + 3), ["--tag", "--style-scope", "sentence"]);
  assert.equal((await tagArgs(HELP_03, "sentence")).includes("--style-scope"), false, "ssml 0.3 would refuse it");
  assert.equal((await tagArgs(HELP_04, undefined)).includes("--style-scope"), false, "unset: ssml's own default");
});
