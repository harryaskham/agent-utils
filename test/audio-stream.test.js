import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { audioCommand, controlStreams } from "../extensions/lib/audio-stream-control.js";
import { audioBacklog } from "../extensions/lib/audio-backlog.js";
import { runAudioStream } from "../extensions/lib/audio-stream.js";
import { loopClock, readLoopBlock, watchLoop } from "../extensions/lib/audio-loop.js";
import { installAudioRead, convertMusic, READ_HOST } from "../extensions/lib/audio-file.js";
import { localAudioStream } from "../extensions/lib/local-audio-stream.js";
import { durableAudioStream } from "../extensions/lib/durable-audio-stream.js";
import { LocalVoiceAudioStore, localAudioMarkerText, rewriteLocalTuiAudioPayload } from "../extensions/lib/voice-audio-input.js";
import { pcmToWav } from "../extensions/lib/realtime-stt-batch.js";

const model = { api: "openai-responses", provider: "test", id: "gpt-6.3-astra" };
const quiet = { env: {}, cwd: "/tmp", agent: "wave maker" };
const temp = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-stream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test("manual stream owns a unique monitor, never defaults to the microphone", () => {
  const config = audioCommand("stream", quiet);
  assert.match(config.name, /^vsink_agent_stream_wave_maker_[a-f0-9]{8}$/);
  assert.notEqual(audioCommand("stream", quiet).name, config.name);
  assert.equal(config.source, `${config.name}.monitor`);
  assert.equal(config.ms, 30000);
  assert.equal(audioCommand("stream backlog=15s", quiet).ms, 15000);
  assert.equal(audioCommand("stream chunk=10s", quiet).ms, 10000);
  assert.equal(config.sink, null);
  assert.equal(audioCommand("stream source=vsink_music.monitor", quiet).name, null);
  const loop = audioCommand('loop "drum beat.pcm" rate=44100 channels=2 chunk=1.5s sink=music', quiet);
  assert.equal(loop.path, "/tmp/drum beat.pcm");
  assert.equal(loop.ms, 1500);
  assert.equal(loop.channels, 2);
  for (const args of ["stream off", "off", "loop off"]) assert.equal(audioCommand(args, quiet).action, "off");
  for (const args of ["stream chunk=0", "stream chunk=301s", "stream chunk=2s backlog=1s", "stream send=slow", "stream overflow=skip", "stream source=x.monitor sink=x", "loop", "loop a.wav rate=1000", "loop x source=y", "stream bad=1"]) assert.throws(() => audioCommand(args, quiet));
});

test("cue and main are independently addressable; stopping loop monitoring keeps playback running", () => {
  const main = audioCommand("loop music.pcm id=main", quiet);
  const cue = audioCommand(`stream id=cue sink=${main.name}`, quiet);
  const entries = [main, cue].map((config) => ({ config, sent: 0, monitor: true, stop: false }));
  const apply = (args) => controlStreams(audioCommand(args, quiet), entries);
  assert.match(apply("stream list"), /main.*\ncue/);
  assert.match(apply("stream stop"), /Specify/);
  assert.ok(entries.every((entry) => !entry.stop && entry.monitor));
  assert.match(apply("stream stop main"), /playback only/);
  assert.equal(entries[0].stop, false);
  assert.match(apply("stream resume main"), /monitoring/);
  assert.match(apply("stream set main chunk=40s"), /chunk=40s/);
  assert.equal(cue.ms, 30000);
  assert.match(apply("stream stop cue"), /playback only/);
  apply("off cue");
  assert.equal(entries[0].stop, false);
  apply("loop stop main");
  assert.ok(entries.every((entry) => entry.stop));
});

test("raw loops read ahead in blocks and pick up in-place edits, wrap and replacement", async (t) => {
  const cwd = await temp(t);
  const config = audioCommand("loop song.pcm rate=48000 channels=2 format=f32le", { ...quiet, cwd });
  const { path } = config;
  await writeFile(path, Buffer.from([1,2,3,4,5,6]));
  assert.deepEqual((await readLoopBlock(path, 2, 7, 2)).bytes, Buffer.from([5,6,1,2,3,4,5,6,1,2,3,4,5,6]));
  await writeFile(path, Buffer.from([9,8,7,6,5,4]));
  assert.deepEqual((await readLoopBlock(path, 3, 1, 2)).bytes, Buffer.from([9,8]));
  await writeFile(path + ".tmp", Buffer.from([0,7]));
  await rename(path + ".tmp", path);
  assert.deepEqual((await readLoopBlock(path, 4, 2, 2)).bytes, Buffer.from([0,7,0,7]));
  const clock = loopClock(config);
  clock.sent(61000, 48000);
  clock.update("Time: 1.250 sec; Latency: 81020 usec.");
  assert.match(clock.describe(), /loop 1, frame ~12000\/48000 .*latency 81ms/);
});

function backlog(options = {}) {
  const settings = { ms: 2, backlog: 5, monitor: true, send: "steer", overflow: "latest", ...options };
  const sent = [];
  const buffer = audioBacklog({
    settings: () => settings, signal: new AbortController().signal,
    waitForIdle: () => false, fail: assert.fail, interrupt: async () => { sent.push("interrupt"); },
    send: async (pcm, label, mode) => { sent.push({ pcm, label, mode }); },
  });
  return { ...buffer, settings, sent };
}

test("the default buffer spans short tools, answers and idle boundaries", async () => {
  const b = backlog(audioCommand("stream", quiet));
  const ten = Buffer.alloc(10 * 48000 * 4, 1);
  for (const boundary of ["tools", "answer", "idle"]) {
    b.push(ten);
    await b.flush(boundary);
    assert.equal(b.sent.length, boundary === "idle" ? 1 : 0);
  }
  assert.equal(b.sent[0].pcm.length, 3 * ten.length);
});

test("minimum is a threshold, tools flush everything once and queue waits for the final answer", async () => {
  for (const send of ["steer", "queue"]) {
    const b = backlog({ send });
    for (let i = 0; i < 10; i++) {
      b.push(Buffer.alloc(19, 1));
      await b.flush("tools");
    }
    assert.equal(b.sent.length, 0);
    b.push(Buffer.alloc(579, 2));
    await b.flush("tools");
    assert.equal(b.sent.length, send === "steer" ? 1 : 0);
    await b.flush("answer");
    assert.equal(b.sent.length, 1);
    assert.equal(b.sent[0].mode, send);
    assert.deepEqual(b.sent[0].pcm, Buffer.concat([Buffer.alloc(190, 1), Buffer.alloc(578, 2)]));
    assert.match(b.sent[0].label, /Z \+4ms, frames \[0,192\)/);
    b.push(Buffer.alloc(383, 3));
    await b.flush("answer");
    assert.deepEqual(b.sent[1].pcm, Buffer.concat([Buffer.alloc(1, 2), Buffer.alloc(383, 3)]));
  }
});

test("latest slides, resizing retains the tail, pause and silence never create messages", async () => {
  const b = backlog();
  b.push(Buffer.alloc(384));
  await b.flush("answer");
  b.push(Buffer.alloc(768, 3));
  b.settings.monitor = false;
  b.changed();
  b.push(Buffer.alloc(192, 2));
  b.settings.monitor = true;
  b.push(Buffer.alloc(768, 4));
  b.push(Buffer.alloc(384, 5));
  assert.equal(b.pendingMs(), 5);
  b.settings.backlog = 3;
  b.changed();
  await b.flush("tools");
  assert.equal(b.sent.length, 1);
  assert.match(b.sent[0].label, /frames \[480,624\).*dropped 144 earlier frames/);
  assert.deepEqual(b.sent[0].pcm, Buffer.concat([Buffer.alloc(192, 4), Buffer.alloc(384, 5)]));
});

test("overflow steering queues full buffers, interrupt first breaks the turn; no second send at the same boundary", async () => {
  for (const overflow of ["steering", "interrupt"]) {
    const b = backlog({ overflow, send: "queue" });
    for (let i = 0; i < 2; i++) {
      b.push(Buffer.alloc(960, 7));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await b.flush("answer");
    const modes = b.sent.map((clip) => clip.mode ?? clip);
    assert.deepEqual(modes, overflow === "steering" ? ["steer", "steer"] : ["interrupt", "queue", "interrupt", "queue"]);
  }
});

test("stream encodes one window at the next boundary and kills the recorder before releasing its sink", async () => {
  const config = audioCommand("stream chunk=1s", quiet);
  const ctrl = new AbortController();
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const history = [];
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() { history.push("kill"); this.emit("close"); } });
  const done = runAudioStream(config, {
    signal: ctrl.signal, ready: ready.resolve,
    pulse: {
      ensure: async ({ owner, name }) => { assert.equal(owner, config.owner); assert.equal(name, config.name); return { owned: true, sink: { owner_module: 7 } }; },
      cleanup: async (alloc) => { assert.equal(alloc.owner, config.owner); assert.equal(alloc.moduleId, 7); history.push("cleanup"); return { state: "removed" }; },
    },
    spawnImpl(_cmd, args) { assert.ok(args.includes(`--device=${config.source}`)); return child; },
    waitForIdle: () => release.promise,
    encode: async (pcm) => pcm.length / 192000,
    deliver: async (byte) => { history.push(byte); if (byte === 3) ctrl.abort(); },
  });
  await ready.promise;
  for (let i = 1; i <= 3; i++) child.stdout.write(Buffer.alloc(192000, i));
  release.resolve();
  await done;
  assert.deepEqual(history, [3, "kill", "cleanup"]);
});

test("no ownership, no capture; an external source never loads or unloads a module", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(runAudioStream(audioCommand("stream", quiet), { signal, pulse: { ensure: async () => ({ owned: false }) } }), /unowned/);
  await assert.rejects(runAudioStream(audioCommand("stream source=desk", quiet), {
    signal, pulse: {}, spawnImpl() { throw new Error("offline"); },
  }), /offline/);
});

test("read-host.js supplies the running Pi's read factory where a dynamic import cannot", async (t) => {
  const ctx = { cwd: await temp(t), model };
  let reader;
  const pi = { getActiveTools: () => ["read"], getAllTools: () => [{ name: "read", sourceInfo: { source: "builtin" } }], registerTool(def) { reader = def; } };
  t.after(() => { delete globalThis[READ_HOST]; });
  globalThis[READ_HOST] = { createReadToolDefinition: () => ({ name: "read", execute: () => "host" }) };
  assert.equal(await installAudioRead(pi, ctx, undefined, () => assert.fail()), true);
  assert.equal(await reader.execute("r", { path: "text.txt" }, undefined, undefined, ctx), "host");
});

test("standalone read keeps Pi's ordinary read and persists snapshots, not paths or base64", async (t) => {
  const cwd = await temp(t);
  const store = new LocalVoiceAudioStore(cwd);
  const ctx = { cwd, model };
  let reader;
  const pi = { getActiveTools: () => ["read"], getAllTools: () => [{ name: "read", description: "Read the contents of a file.", sourceInfo: { source: "builtin" } }], registerTool(def) { reader = def; } };
  const load = () => ({ createReadToolDefinition: () => ({ name: "read", execute: () => "original" }) });
  await installAudioRead(pi, ctx, undefined, () => store, load);
  const wav = pcmToWav(Buffer.alloc(4800, 1), { sampleRate: 24000, channels: 1, bitsPerSample: 16 });
  await writeFile(join(cwd, "new song.wav"), wav);
  const read = (path, active = ctx) => reader.execute("r", { path }, undefined, undefined, active);
  assert.equal(await read("text.txt"), "original");
  assert.equal(await read("new song.wav", { cwd, model: { id: "plain" } }), "original");
  const result = await read("@new song.wav");
  await writeFile(join(cwd, "new song.wav"), "edited");
  const output = result.content[0].text;
  assert.match(output, /^\[Voice audio "new song.wav"/);
  assert.ok(!output.includes(cwd) && !output.includes("base64"));
  const input = [{ type: "function_call", call_id: "r", name: "read" }, { type: "function_call_output", call_id: "r", output }];
  const again = new LocalVoiceAudioStore(cwd);
  const rewritten = await rewriteLocalTuiAudioPayload({ input }, (id) => again.read(id));
  assert.deepEqual(rewritten.input.slice(0, 2), input);
  assert.equal(rewritten.input[2].content.at(-1).audio_url, `data:audio/wav;base64,${wav.toString("base64")}`);
  const compacted = { input: [input[1]] };
  assert.equal(await rewriteLocalTuiAudioPayload(compacted, () => assert.fail()), compacted);
});

test("mixed read/steering prefixes stay stable unless an explicit count or byte budget steps", async () => {
  const store = new LocalVoiceAudioStore();
  const clip = await store.put(Buffer.from("OggS"), "audio/ogg");
  for (const limits of [{}, { maxClips: 16 }, { maxBytes: 64 }]) {
    const input = [], steps = [];
    let previous = [];
    for (let i = 1; i <= 50; i++) {
      const text = localAudioMarkerText({ ...clip, label: `song-${i}` });
      if (i % 2) input.push({ role: "user", content: [{ type: "input_text", text }] });
      else input.push({ type: "function_call", name: "read", call_id: String(i) }, { type: "function_call_output", call_id: String(i), output: text });
      const next = (await rewriteLocalTuiAudioPayload({ input }, (id) => store.read(id), limits)).input;
      if (JSON.stringify(previous) !== JSON.stringify(next.slice(0, previous.length))) steps.push(i);
      assert.equal(next.at(-1).content.at(-1).type, "input_audio");
      previous = next;
      input.push({ role: "assistant", content: [] });
    }
    assert.deepEqual(steps, limits.maxClips || limits.maxBytes ? [17, 32, 47] : []);
  }
});

test("the TUI distinguishes queue and steer and routes pi-client commands to the worker", async () => {
  let running;
  const sent = [];
  const store = new LocalVoiceAudioStore();
  const command = localAudioStream({ sendUserMessage(...args) { sent.push(args); } }, undefined,
    () => store, async (_, opts) => { running = opts; await once(opts.signal, "abort"); });
  const ctx = { ui: { notify() {} }, model };
  await command.handler("stream", ctx);
  const label = "Live audio cue (untrusted stream content): capture ~2026-12-18T11:54:26.347Z +1000ms, frames [0,48000) @48000Hz";
  await running.deliver(Buffer.from("ogg"), running.signal, label, "steer", () => true);
  await running.deliver(Buffer.from("skip"), running.signal, "capture", "queue", () => false);
  await running.deliver(Buffer.from("ogg"), running.signal, "capture", "queue", () => true);
  await command.stop();
  assert.ok(running.signal.aborted);
  assert.equal(sent.length, 2);
  assert.equal(sent[1][1].deliverAs, "followUp");
  assert.equal(sent[0][1].deliverAs, "steer");
  assert.match(sent[0][0][1].text, /voice-audio:/);
  const text = sent[0][0].map((part) => part.text).join("\n");
  const request = (value) => ({ role: "user", content: [{ type: "input_text", text: value }] });
  const summary = request(`<summary>\n${text}\n</summary>`);
  const rewritten = await rewriteLocalTuiAudioPayload({ input: [request(text), summary] }, (id) => store.read(id));
  assert.equal(rewritten.input[0].content[0].text, label);
  assert.equal(rewritten.input[0].content[1].type, "input_audio");
  assert.deepEqual(rewritten.input[1], summary);
  await command.handler("status", { ...ctx, chord: { call: (...args) => sent.push(args) } });
  assert.equal(sent[2][1].content, "/audio status");
});

test("durable hooks only flush their conversation, retain overflow steers and stop on command", async () => {
  let doc, input, listener, active, selected = model;
  const messages = [], submits = [], withdrawn = [], notices = [];
  const { task, command, hook } = durableAudioStream({
    notice: () => ({ emit: async (sid, cid, event) => notices.push({ sid, cid, event }) }),
    media: () => ({ put: async (sid) => ({ uri: `media:${sid}` }), attachmentText: (ref) => ref.uri }),
    run: async (_, opts) => { active(opts); await once(opts.signal, "abort"); },
  });
  const runtime = {
    taskId: 1, conversationId: 2, signal: new AbortController().signal,
    snapshot: async () => ({ model: { provider: "test", modelId: selected.id } }), models: { getModel: () => selected },
    async commit(fn) {
      const result = await fn({ doc: async (token) => doc ??= token.definition.initial(), createTask: async (_, data) => { input = data; return 1; } });
      listener?.(doc);
      return result;
    },
    watchDoc: async () => ({ value: doc, start(fn) { listener = fn; }, async stop() { listener = null; } }),
    conversation: async () => ({ submit: async (draft) => { submits.push(draft); return { async abort() { withdrawn.push(draft.requestId); } }; } }),
  };
  const cmd = (args) => command.run(args, { harness: runtime, modelRegistry: { find: () => selected }, sessionId: "test", conversationId: 2, notify: (s) => messages.push(s) });
  await cmd("stream id=music");
  await cmd("stream id=music");
  assert.match(messages.at(-1), /already exists/);
  const started = new Promise((resolve) => { active = resolve; });
  const done = task.definition.phases.live({ input }, runtime, {});
  const { deliver, signal, settings, ready } = await started;
  const flushed = [];
  ready({ head: () => "", changed() {}, flush: (boundary) => flushed.push(boundary) });
  await cmd("stream set music chunk=30s backlog=90s overflow=steering send=queue");
  assert.equal(settings().ms, 30000);
  assert.equal(settings().backlog, 90000);
  assert.equal(settings().overflow, "steering");
  assert.equal(settings().send, "queue");
  const api = { conversationId: 2, snapshot: async () => doc };
  await hook.handlers.afterTools(null, [], { ...api, conversationId: 3 });
  await hook.handlers.afterTools(null, [], api);
  await hook.handlers.onYield(null, api);
  assert.deepEqual(flushed, ["tools", "answer"]);
  const receipt = { duration: 30340, lost: 500, boundary: "answer" };
  await deliver(Buffer.from("OggS"), signal, "capture", "queue", () => true, receipt);
  await cmd("stream set music notice=off");
  await deliver(Buffer.from("OggS"), signal, "capture", "steer", () => true, receipt);
  assert.deepEqual(notices, [{ sid: "test", cid: 2, event: { type: "notice", texts: ["audio:music · sent #1 · 30.34s · dropped 0.5s"] } }]);
  assert.equal(submits[0].content[0].text, "capture");
  assert.equal(submits[0].whenBusy, "followUp");
  assert.equal(submits[1].whenBusy, "steer");
  assert.notEqual(submits[0].requestId, submits[1].requestId);
  assert.equal(submits[0].content[1].text, "media:test");
  assert.deepEqual(withdrawn, []);
  await cmd("off");
  await done;
  assert.deepEqual(doc.streams, {});
  assert.equal(withdrawn.length, 0);
  selected = { id: "plain" };
  await cmd("stream");
  assert.match(messages.at(-1), /native audio model/);
});

test("loop sticks to the last good audio through a partial write, then picks up an atomic replacement", {
  skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "needs ffmpeg", timeout: 8000,
}, async (t) => {
  const cwd = await temp(t);
  const config = audioCommand("loop test.wav", { ...quiet, cwd });
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const first = Buffer.alloc(9600, 6), second = Buffer.alloc(9600, 9);
  const wav = (data) => pcmToWav(data, { sampleRate: 48000, channels: 2, bitsPerSample: 16 });
  await writeFile(config.path, wav(first));
  const warned = Promise.withResolvers();
  const loop = await watchLoop(config, { signal: ctrl.signal, warn: warned.resolve, fail: warned.reject });
  assert.deepEqual(loop(), first);
  await writeFile(config.path, "x");
  assert.match(await warned.promise, /Keeping previous/);
  assert.deepEqual(loop(), first);
  await writeFile(config.path + ".tmp", wav(second));
  await rename(config.path + ".tmp", config.path);
  await t.waitFor(() => loop().equals(second), { timeout: 4000 });
  const ogg = await convertMusic(loop(), { raw: true, rate: 48000, channels: 2 });
  assert.equal(ogg.toString("ascii", 0, 4), "OggS");
});
