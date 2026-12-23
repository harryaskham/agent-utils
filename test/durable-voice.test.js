// Voice input run by pi-daemon (extensions/durable/voice.mjs, bd-6ffaf9): /call, /stt and /ptt
// record each session's microphone with its own device= and server=, find speech with TUI /stt's
// VAD, transcribe it and submit each turn as the user's message. A call hangs up on silence or
// end_call; the call's state and settings are one session document every client follows.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  DEFAULT_HANGUP_AFTER_MS,
  VOICE_DOC,
  VOICE_TASK,
  createVoiceCommands,
  createVoiceTask,
  createVoiceTools,
  defaultCapture,
  parseDurationMs,
  voiceSettings,
} from "../extensions/lib/durable-voice.js";
import { sttEnvUpdates } from "../extensions/lib/stt-session-values.js";
import { setCallOutput, isCallConversation } from "../extensions/lib/call-audio.js";
import { createDurableAgentAudio } from "../extensions/lib/durable-agent-audio.js";

const clone = (value) => JSON.parse(JSON.stringify(value ?? null));

/**
 * A transaction's view of a stored value, as Durable's drafts are: proxies, nested objects too,
 * that refuse every use once their commit settles (Durable: "Cannot use a settled overlay").
 */
function draftOf(target, revokers) {
  const { proxy, revoke } = Proxy.revocable(target, {
    get(object, key) {
      const value = Reflect.get(object, key);
      return value !== null && typeof value === "object" ? draftOf(value, revokers) : value;
    },
  });
  revokers.push(revoke);
  return proxy;
}

/** A Durable session as far as voice input uses it: its document, tasks, watches and conversation. */
function durable(sessionId) {
  const docs = new Map();
  const tasks = [];
  const watchers = new Set();
  const submitted = [];
  const aborted = [];
  let next = 0;
  let revokers = [];
  const tx = {
    async doc(token) {
      if (!docs.has(token.definition.kind)) docs.set(token.definition.kind, token.definition.initial());
      return draftOf(docs.get(token.definition.kind), revokers);
    },
    async createTask(task, input, options) {
      const id = `${sessionId}-t${++next}`;
      tasks.push({ record: { id, kind: task.definition.name, conversationId: options.conversationId, input, background: options.background, state: { status: "running", checkpoint: task.definition.initial(input) } } });
      return id;
    },
  };
  const doc = (kind = VOICE_DOC.definition.kind) => clone(docs.get(kind));
  const notify = () => { const value = doc(); for (const watcher of [...watchers]) watcher(value); };
  // What a commit returns is the change's own value: drafts in it are settled afterwards.
  const settle = async (run) => {
    const mine = (revokers = []);
    try {
      return await run();
    } finally {
      for (const revoke of mine) revoke();
    }
  };
  const commit = async (change) => {
    const result = await settle(() => change(tx));
    notify();
    return result;
  };
  /** A task invocation's runtime over this session. */
  const runtime = (record) => ({
    taskId: record.id,
    conversationId: record.conversationId,
    signal: new AbortController().signal,
    async commit(change) {
      const state = await settle(() => change(tx, record));
      if (state) record.state = clone(state);
      notify();
    },
    async watchDoc() {
      let listener;
      const entry = (value) => listener?.(value);
      return { value: doc(), start(fn) { listener = fn; watchers.add(entry); }, async stop() { watchers.delete(entry); } };
    },
    async conversation() {
      return {
        async submit(input) { submitted.push(input); },
        async abort() { aborted.push(submitted.length); },
      };
    },
  });
  return { tasks, commit, doc, runtime, submitted, aborted };
}

function commandContext(store, sessionId, name) {
  const notices = [];
  const kept = [];
  return {
    notices,
    kept,
    ctx: {
      keep: (value) => kept.push(value),
      sessionId,
      getSessionName: async () => name,
      conversationId: `${sessionId}-c1`,
      context: {},
      notify: (text) => notices.push(text),
      harness: { commit: (change) => store.commit(change), inspect: async () => ({ tasks: store.tasks }) },
    },
  };
}

/** Fake microphones: each capture is a process whose stdout the test feeds PCM. */
function microphones() {
  const opened = [];
  const capture = ({ env, streamName, sessionId }) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    Object.assign(proc, { env, streamName, sessionId, killed: false, kill() { proc.killed = true; } });
    opened.push(proc);
    return proc;
  };
  return { opened, capture };
}

/** 100 ms of PCM16 at 24 kHz: loud (speech) or silent. */
const frame = (amplitude) => {
  const buffer = Buffer.alloc(4800);
  for (let i = 0; i < 2400; i++) buffer.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2);
  return buffer;
};
const say = (proc, { speech = 5, silence = 0 } = {}) => {
  for (let i = 0; i < speech; i++) proc.stdout.emit("data", frame(8000));
  for (let i = 0; i < silence; i++) proc.stdout.emit("data", frame(0));
};

async function until(check, label) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function setup({ env = {}, persisted = {}, speaking = () => false, listSources, aliases = {}, send, lastSpeech = () => 0, options = {} } = {}) {
  let clock = 1_000_000;
  const mics = microphones();
  const heard = [];
  const timers = new Set();
  const outputs = [];
  const task = createVoiceTask({
    aliases,
    ...(send ? { send } : {}),
    setCallOutput: (sessionId, output) => outputs.push([sessionId, output]),
    lastSpeech,
    env: { PATH: "/bin", ...env },
    persisted,
    capture: mics.capture,
    ...options,
    transcribe: async (pcm, options) => {
      heard.push({ bytes: pcm.length, source: options.env.PULSE_SOURCE, server: options.env.PULSE_SERVER, model: options.model, provider: options.provider });
      return "hello agent";
    },
    speaking,
    now: () => clock,
    setInterval: (fn) => { const timer = { fn }; timers.add(timer); return timer; },
    clearInterval: (timer) => timers.delete(timer),
    log: () => {},
    listSources: listSources ?? (async ({ env: sessionEnv }) => ({ ok: false, server: sessionEnv.PULSE_SERVER ?? null, error: "no pactl in tests" })),
  });
  const commands = createVoiceCommands({ task, now: () => clock });
  const tools = createVoiceTools({ task, now: () => clock });
  return {
    task, commands, tools, mics, heard, timers, outputs,
    now: () => clock,
    advance(ms) { clock += ms; for (const timer of [...timers]) timer.fn(); },
    /** Run a session's voice task, as the worker does: until the call ends. */
    run(store) {
      const { record } = store.tasks.at(-1);
      assert.equal(record.kind, VOICE_TASK);
      return task.definition.phases.live(record, store.runtime(record), {});
    },
  };
}

test("only live /call replies pass immediately at P3; hang-up restores shared P1", { timeout: 8000 }, async t => {
  const id = "call-priority", store = durable(id);
  const { ctx, notices } = commandContext(store, id);
  const voice = setup({ options: { setCallOutput } });
  const played = [], feed = [];
  let release;
  const result = { stopReason: "stop", answers: { priority: { choice: "p3" } } };
  ctx.modelRegistry = {
    getModelOfType: () => ({}),
    classify: (_, { state }) => state.current_message === "Yes."
      ? new Promise(resolve => { release = () => resolve(result); }) : result,
  };
  const audio = createDurableAgentAudio({
    env: {}, persistedSettings: { tts: { enabled: true, priority: { threshold: "p1", timeoutMs: 10000 } } },
    appendFeed: row => feed.push([row.text, row.threshold, row.filtered]),
    createSpeech: ({ config }) => ({
      getConfig: () => config, speak: async text => { played.push(text); }, dispose() {},
    }),
    which: () => "/bin/true",
  });
  t.after(async () => { release?.(); await audio.dispose(); });
  const say = (text, context = ctx) => audio.observe({ type: "message_end", entry: {
    id: text, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text }] }],
  } }, context);
  await voice.commands.call.run("vad", ctx); // No explicit speech overlay.
  const ended = voice.run(store);
  await until(() => voice.mics.opened.length, "call open");
  assert.ok(isCallConversation(id, ctx.conversationId));
  await say("Yes.");
  await until(() => played.length && release, "play before the classifier answers");
  release();
  await audio.idle();
  await audio.commands.tts.run("status", ctx);
  assert.match(notices.at(-1), /priority:p1 .*call replies:all/);
  await say("Another conversation", { ...ctx, conversationId: "other" });
  await voice.commands.call.run("hangup", ctx);
  await ended;
  await say("After hangup");
  await voice.commands.stt.run("sink=vsink_agent_call", ctx);
  const dictating = voice.run(store);
  await until(() => voice.mics.opened.length === 2, "dictation open");
  await say("Dictation");
  await voice.commands.stt.run("off", ctx);
  await dictating;
  await audio.idle();
  assert.deepEqual(played, ["Yes."]);
  assert.deepEqual(feed, [["Yes.", "p3", false], ["Another conversation", "p1", true],
    ["After hangup", "p1", true], ["Dictation", "p1", true]]);
});

const callBridge = (t) => {
  const key = Symbol.for("pi-daemon.call");
  const changes = [];
  globalThis[key] = {
    async set(tx, change) {
      const doc = await tx.doc(VOICE_DOC);
      changes.push({ ...change, tokenInTransaction: doc.call.taskId });
    },
  };
  t.after(() => { delete globalThis[key]; });
  return changes;
};

test("call settings are transactional next-entry preferences, not microphone commands or baseline thinking changes", async t => {
  const changes = callBridge(t);
  const { commands } = setup({ options: { callDefaults: { thinkingLevel: "low", muteSinks: ["music"] } } });
  const store = durable("settings");
  const { ctx, notices } = commandContext(store, "settings");
  ctx.conversationId = 7;
  const run = args => commands.call.run(args, ctx);
  await run("settings");
  assert.match(notices.at(-1), /thinking=low · mute_sinks=music/);
  await run("settings thinking=inherit mute_sinks=music,video,music");
  assert.deepEqual(store.doc().callPreferences, { thinkingLevel: "inherit", muteSinks: ["music", "video"] });
  for (const bad of ["mute_sinks=13", "mute_sinks=@DEFAULT_SINK@", "thinking=maximal", "mute_sinks=-a", "sink=mic"]) {
    await run(`settings thinking=high ${bad}`);
    assert.match(notices.at(-1), /^\/call:/);
    assert.equal(store.doc().callPreferences.thinkingLevel, "inherit");
  }
  assert.equal(store.tasks.length, 0);
  await commands.stt.run("on", ctx);
  assert.deepEqual(changes, []);
  await run("ptt");
  assert.equal(changes[0].thinkingLevel, undefined);
  await run("settings thinking=default mute_sinks=off");
  await run("mute");
  await run("cancel");
  assert.equal(changes.length, 1, "muting or cancelling a PTT utterance is not hang-up");
  assert.deepEqual(store.doc().call.muteSinks, ["music", "video"]);
  await commands.stt.run("on", ctx);
  await run("vad");
  assert.deepEqual(store.doc().call.muteSinks, []);
  await run("hangup");
  await run("hangup");
  assert.deepEqual(changes.map(c => c.active), [true, false, true, false]);
  assert.equal(changes[2].thinkingLevel, "low");
  assert.ok(changes.every(c => c.conversationId === 7 && c.taskId === c.tokenInTransaction && c.taskId === "settings-t1"));
  assert.deepEqual(store.doc().settings, {});
});

test("an old voice task cannot clear a new call; a gone task releases its own scope", async t => {
  const changes = callBridge(t);
  const voice = setup();
  const store = durable("replace");
  const { ctx } = commandContext(store, "replace");
  await voice.commands.call.run("ptt", ctx);
  const old = store.tasks[0].record;
  await voice.commands.call.run("hangup", ctx);
  await voice.commands.call.run("vad", ctx);
  await voice.task.definition.abort(old, store.runtime(old), {});
  assert.equal(store.doc().call.taskId, "replace-t2");
  store.tasks.length = 0;
  await voice.commands.call.run("status", ctx);
  assert.equal(store.doc().call, null);
  assert.deepEqual(changes.map(c => [c.taskId, c.active]), [["replace-t1", true], ["replace-t1", false], ["replace-t2", true], ["replace-t2", false]]);
});

test("a second client with a stale task list cannot end a replacement call or change its owner", async t => {
  const changes = callBridge(t);
  const { commands } = setup();
  const store = durable("race");
  const { ctx } = commandContext(store, "race");
  const second = commandContext(store, "race").ctx;
  second.conversationId = "other";
  await commands.stt.run("on", ctx);
  await commands.call.run("talk", second);
  assert.equal(changes[0].conversationId, ctx.conversationId, "promotion retains the task's conversation");
  second.harness.inspect = async () => {
    await commands.call.run("hangup", ctx);
    await commands.call.run("ptt", ctx);
    return { tasks: [] };
  };
  await commands.call.run("status", second);
  assert.equal(store.doc().call.taskId, "race-t2");
  assert.deepEqual(changes.map(c => c.active), [true, false, true]);
});

test("the owning task releases the daemon gate on startup failure and capture disconnect, not on observer detach", async t => {
  const changes = callBridge(t);
  for (const failure of ["missing", "throw", "error", "exit", "close", "abort"]) {
    const voice = setup({ options: failure === "throw" ? { capture() { throw Error("no mic"); } } : {} });
    const store = durable(failure);
    const { ctx } = commandContext(store, failure);
    await voice.commands.call.run("vad", ctx);
    const rec = store.tasks[0].record;
    const runtime = store.runtime(rec);
    const controller = new AbortController();
    runtime.signal = controller.signal;
    if (failure === "missing") runtime.conversation = async () => undefined;
    const live = voice.task.definition.phases.live(rec, runtime, {});
    if (failure !== "throw" && failure !== "missing") {
      await until(() => voice.mics.opened.length, "mic open without an observer");
      if (failure === "abort") {
        controller.abort();
        await assert.rejects(live, /abort/i);
        await voice.task.definition.abort(rec, store.runtime(rec), {});
      } else {
        voice.mics.opened[0].emit(failure, failure === "error" ? Error("spawn") : 1);
        voice.mics.opened[0].emit("close", 1);
      }
    }
    if (failure !== "abort") await live;
    assert.equal(store.doc().call, null);
    assert.equal(changes.filter(c => c.taskId === rec.id && !c.active).length, 1, failure);
  }
});

function callFixture(options = {}) {
  const rows = [{ name: "music", index: 6, mute: false }, { name: "speech", index: 7, mute: false }];
  const writes = [], reads = [];
  const pulse = {
    async list(server) { reads.push(server); return structuredClone(rows); },
    async setMute(server, index, mute) {
      writes.push([server, index, mute]);
      rows.find(row => row.index === index).mute = mute;
      await options.onWrite?.(mute);
    },
  };
  const voice = setup({ options: {
    callDefaults: { muteSinks: ["music", "speech"] }, pulse,
    speechRoute: async () => ({ device: "speech", server: "tts" }),
  } });
  const store = durable("phone");
  const { ctx } = commandContext(store, "phone");
  return { voice, store, ctx, writes, reads };
}

test("the voice owner mutes only during calls, follows the Pulse route and restores on demotion and end_call", async () => {
  const { voice, store, ctx, writes, reads } = callFixture();
  await voice.commands.stt.run("on", ctx);
  const live = voice.run(store);
  await until(() => voice.mics.opened.length, "dictation");
  assert.deepEqual(reads, []);
  const call = args => voice.commands.call.run(args, ctx);
  await call("vad");
  await until(() => writes.length, "promotion");
  await call("vad");
  await call("mute");
  await call("unmute");
  await call("ptt");
  await call("cancel");
  await call("ptt server=remote sink=speech");
  await until(() => writes.length >= 3, "remote route");
  assert.deepEqual(writes, [["tts", 6, true], ["tts", 6, false], ["remote", 6, true]]);
  await call("sink=music");
  await until(() => writes.length >= 5, "protect moved call output");
  assert.deepEqual(writes.slice(3), [["remote", 6, false], ["remote", 7, true]]);
  await voice.commands.stt.run("on", ctx);
  await until(() => writes.length >= 6, "return to dictation");
  assert.deepEqual(writes[5], ["remote", 7, false]);
  await call("ptt sink=speech");
  await until(() => writes.length >= 7, "call re-entry");
  await voice.tools[0].execute({}, { commit: store.commit }, {});
  await live;
  assert.deepEqual(writes.slice(6), [["remote", 6, true], ["remote", 6, false]]);
});

test("hang-up, capture failure, task abort and silence drain a pending mute before completing", async () => {
  for (const reason of ["hangup", "disconnect", "abort", "silence"]) {
    const pending = Promise.withResolvers();
    const { voice, store, ctx, writes } = callFixture({ onWrite: mute => mute ? pending.promise : undefined });
    await voice.commands.call.run("vad", ctx);
    const record = store.tasks[0].record;
    const controller = new AbortController();
    const rt = { ...store.runtime(record), signal: controller.signal };
    const live = voice.task.definition.phases.live(record, rt, {});
    await until(() => writes.length, "mute requested");
    if (reason === "hangup") await voice.commands.call.run("hangup", ctx);
    if (reason === "disconnect") voice.mics.opened[0].emit("error", Error("connect failed"));
    if (reason === "abort") controller.abort();
    if (reason === "silence") voice.advance(DEFAULT_HANGUP_AFTER_MS + 1);
    pending.resolve();
    if (reason === "abort") await assert.rejects(live, /abort/i);
    else await live;
    assert.deepEqual(writes, [["tts", 6, true], ["tts", 6, false]], reason);
  }
});

test("/call holds a call per session, each recording its own device= and server=, and submits what is said", async () => {
  const voice = setup({ persisted: { provider: "openai", model: "whisper-settings" } });
  const one = durable("s1");
  const two = durable("s2");
  const a = commandContext(one, "s1", "harbour");
  const b = commandContext(two, "s2");

  await voice.commands.call.run("device=mic-a server=tcp:mac:4713 commit=500 insert=200", a.ctx);
  await voice.commands.call.run("vad device=mic-b model=whisper-session commit=500 insert=200", b.ctx);
  assert.match(a.notices.at(-1), /^started · call:on · vad · listening · device:mic-a · server:tcp:mac:4713 · send:steer · provider:openai · model:whisper-settings/);
  assert.match(b.notices.at(-1), /^started · call:on · vad · listening · device:mic-b · server:default · send:steer · provider:openai · model:whisper-session/);
  assert.deepEqual(one.doc().settings, { device: "mic-a", server: "tcp:mac:4713", commit: "500", insert: "200" });
  assert.equal(one.tasks[0].record.background, true);
  assert.deepEqual(one.tasks[0].record.input, { sessionId: "s1", startedAt: 1_000_000 });

  // Both calls run at once in one worker; each microphone opens with its session's settings.
  const ended = [voice.run(one), voice.run(two)];
  await until(() => voice.mics.opened.length === 2, "both microphones");
  const [micA, micB] = voice.mics.opened;
  assert.deepEqual([micA.env.PULSE_SOURCE, micA.env.PULSE_SERVER, micB.env.PULSE_SOURCE, micB.env.PULSE_SERVER], ["mic-a", "tcp:mac:4713", "mic-b", undefined]);
  assert.equal(micA.env.PATH, "/bin", "the worker's environment under the session's");
  assert.deepEqual([micA.streamName, micB.streamName], ["/call:harbour", "/call:s2"], "the session's name (or a short id) in the mixer");
  assert.equal(process.env.PULSE_SOURCE === "mic-a", false, "process.env is never changed");

  say(micA, { speech: 5, silence: 8 });
  await until(() => one.submitted.length === 1, "s1's turn");
  assert.deepEqual(one.submitted[0], { type: "input", content: "hello agent", whenBusy: "steer", requestId: "voice:s1-t1:1" }, "a steer by default: it reaches a busy agent at its next step");
  assert.deepEqual(one.doc().call.input, { device: "mic-a", server: "tcp:mac:4713" }, "where the microphone is, for clients' meters");
  assert.deepEqual(one.aborted, [], "steer never stops the agent's turn");
  assert.equal(two.submitted.length, 0, "s2 heard nothing");
  assert.ok(voice.heard.every((entry) => entry.source === "mic-a" && entry.model === "whisper-settings"));
  await until(() => one.doc().call.sent === 1 && one.doc().call.phase === "listening", "s1's call back to listening");
  assert.equal(one.doc().call.partial, null);
  assert.deepEqual(one.tasks[0].record.state.checkpoint, { phase: "live", sent: 1 });

  say(micB, { speech: 5, silence: 8 });
  await until(() => two.submitted.length === 1, "s2's turn");
  assert.equal(voice.heard.at(-1).source, "mic-b");
  assert.equal(voice.heard.at(-1).model, "whisper-session", "a session's model= over settings.json's");

  // New settings on a live call reopen its microphone with them.
  await voice.commands.call.run("device=mic-c", a.ctx);
  assert.match(a.notices.at(-1), /^\/call: settings applied · call:on · vad · .*device:mic-c/);
  await until(() => voice.mics.opened.length === 3, "s1's microphone reopened");
  assert.equal(micA.killed, true);
  assert.equal(voice.mics.opened[2].env.PULSE_SOURCE, "mic-c");

  await voice.commands.call.run("hangup", a.ctx);
  assert.equal(a.notices.at(-1), "call ended");
  assert.equal(await ended[0], undefined);
  assert.equal(one.doc().call, null);
  assert.deepEqual(one.doc().last, { kind: "call", mode: "vad", startedAt: 1_000_000, endedAt: 1_000_000, reason: "hung up", sent: 1 });
  assert.equal(voice.mics.opened[2].killed, true);
  assert.notEqual(two.doc().call, null, "s2's call goes on");
  await voice.commands.call.run("status", a.ctx);
  assert.match(a.notices.at(-1), /^voice:off · device:mic-c · .* · last call ended \(hung up\) 0s ago, 1 sent$/);

  await voice.commands.call.run("end", b.ctx);
  await ended[1];
  assert.equal(two.doc().call, null);
});

test("/call talk is push-to-talk from any client: the microphone opens, then what was said is sent; cancel drops it", async () => {
  const voice = setup();
  const store = durable("s");
  const { ctx, notices, kept } = commandContext(store, "s");

  await voice.commands.call.run("status", ctx);
  assert.deepEqual(kept, [], "a typed status stays a chat entry (pi-daemon #598)");
  await voice.commands.call.run("talk", ctx);
  assert.deepEqual(kept, [false], "a press is not kept as a chat entry (pi-daemon #598)");
  assert.equal(notices.at(-1), "🎙 talking: /call talk again to send");
  assert.equal(store.doc().call.mode, "ptt");
  const ended = voice.run(store);
  await until(() => voice.mics.opened.length === 1, "the microphone");
  await until(() => store.doc().call.phase === "on-air", "on air");
  say(voice.mics.opened[0], { speech: 6 });
  // A second client presses talk: what was said is sent, and the microphone closes.
  const second = commandContext(store, "s");
  await voice.commands.call.run("talk", second.ctx);
  assert.equal(second.notices.at(-1), "sent");
  await until(() => store.submitted.length === 1, "the turn");
  assert.equal(store.submitted[0].content, "hello agent");
  assert.equal(voice.mics.opened[0].killed, true);
  await until(() => store.doc().call.phase === "armed", "armed for the next press");

  await voice.commands.call.run("talk", ctx);
  await until(() => voice.mics.opened.length === 2, "the microphone again");
  say(voice.mics.opened[1], { speech: 6 });
  await voice.commands.call.run("cancel", ctx);
  assert.equal(notices.at(-1), "cancelled: nothing sent");
  await until(() => voice.mics.opened[1].killed, "the microphone closed");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(store.submitted.length, 1, "nothing sent");

  await voice.commands.call.run("off", ctx);
  await ended;
  assert.equal(store.doc().last.reason, "hung up");
});

test("a press of push-to-talk stops the agent's speech and hears from its first moment (paratenic bd-d42bbb)", async () => {
  let speaking = true;
  const hushed = [];
  const voice = setup({ speaking: () => speaking, options: { hush: (sessionId) => hushed.push(sessionId) } });
  const store = durable("s");
  const { ctx } = commandContext(store, "s");
  await voice.commands.call.run("ptt", ctx);
  const ended = voice.run(store);
  await until(() => store.doc().call.phase === "armed", "armed");
  assert.deepEqual(hushed, [], "an armed call leaves the agent talking");
  await voice.commands.call.run("talk", ctx);
  await until(() => voice.mics.opened.length === 1, "the microphone");
  assert.deepEqual(hushed, ["s"]);
  say(voice.mics.opened[0], { speech: 6 }); // the last of its speech is not gone yet
  await voice.commands.call.run("send", ctx);
  await until(() => store.submitted.length === 1, "the turn");
  assert.equal(voice.heard.length, 1);
  await voice.commands.call.run("hangup", ctx);
  await ended;
  assert.deepEqual(hushed, ["s"]);
  speaking = false;
});

test("a live call is in the session's UI slots, for clients that see no documents (paratenic bd-d42bbb)", async () => {
  const voice = setup({ aliases: { phone: "source=source.phone" } });
  const store = durable("s");
  const { ctx } = commandContext(store, "s");
  const slot = () => store.doc("pi.ui")?.slots?.call;
  await voice.commands.stt.run("", ctx);
  let ended = voice.run(store);
  await until(() => voice.mics.opened.length === 1, "the microphone");
  assert.equal(slot(), undefined, "dictation is no call");
  await voice.commands.stt.run("off", ctx);
  await ended;

  await voice.commands.call.run("phone mode=ptt", ctx);
  const { rev, updatedAt, ...first } = slot();
  assert.deepEqual(first, { kind: "call", mode: "ptt", phase: "armed", muted: false, alias: "phone", startedAt: voice.now(), owner: "agent-utils/voice" });
  assert.ok(rev > 0 && Date.parse(updatedAt) === voice.now());
  ended = voice.run(store);
  await voice.commands.call.run("talk", ctx);
  await until(() => voice.mics.opened.length === 2, "the microphone");
  await until(() => slot().phase === "on-air", "on air");
  assert.notEqual(slot().open, true, "no sound has come yet");
  say(voice.mics.opened[1], { speech: 6 });
  await until(() => slot().open === true, "it hears");
  await voice.commands.call.run("send", ctx);
  await until(() => store.submitted.length === 1 && slot().phase === "armed" && slot().open === false, "ready again");
  assert.equal(JSON.stringify(store.doc("pi.ui")).includes("hello agent"), false, "none of what was heard");
  await voice.commands.call.run("mute", ctx);
  assert.equal(slot().phase, "muted");
  await voice.commands.call.run("unmute", ctx);
  // It goes with the call, whoever ends it.
  voice.advance(DEFAULT_HANGUP_AFTER_MS);
  await ended;
  assert.equal(store.doc().last.reason, "silence");
  assert.equal(slot(), undefined);
});

test("a call hangs up after hangup_after without speech, or when the agent calls end_call; dictation does not time out", async () => {
  const voice = setup();
  const store = durable("s");
  const { ctx, notices } = commandContext(store, "s");
  await voice.commands.call.run("", ctx);
  let ended = voice.run(store);
  await until(() => voice.mics.opened.length === 1, "the microphone");
  voice.advance(DEFAULT_HANGUP_AFTER_MS - 1000);
  assert.ok(store.doc().call, "not yet");
  voice.advance(1000);
  await ended;
  assert.equal(store.doc().last.reason, "silence");

  await voice.commands.call.run("hangup_after=30s", ctx);
  ended = voice.run(store);
  voice.advance(29_000);
  assert.ok(store.doc().call);
  const [endCall] = voice.tools;
  assert.equal(endCall.name, "end_call");
  const api = { commit: (change) => store.commit(change) };
  assert.deepEqual((await endCall.execute({ reason: "not for me" }, api, {})).output, [{ type: "text", text: "Call ended." }]);
  await ended;
  assert.equal(store.doc().last.reason, "agent hung up");
  assert.deepEqual((await endCall.execute({}, api, {})).output, [{ type: "text", text: "No call is live." }]);

  await voice.commands.stt.run("", ctx);
  assert.match(notices.at(-1), /^started · stt:on · vad · listening/);
  ended = voice.run(store);
  voice.advance(60 * 60_000);
  assert.ok(store.doc().call, "dictation stays on");
  await voice.commands.stt.run("off", ctx);
  assert.equal(notices.at(-1), "stt ended");
  await ended;
});

test("input is muted while the session's own speech plays, or when muted", async () => {
  let talking = true;
  const voice = setup({ speaking: (sessionId) => talking && sessionId === "s" });
  const store = durable("s");
  const { ctx } = commandContext(store, "s");
  await voice.commands.call.run("commit=500 insert=200", ctx);
  const ended = voice.run(store);
  await until(() => voice.mics.opened.length === 1, "the microphone");
  say(voice.mics.opened[0], { speech: 5, silence: 8 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(voice.heard.length, 0, "its own speech is not transcribed");
  talking = false;
  await voice.commands.call.run("mute", ctx);
  await until(() => store.doc().call.phase === "muted", "muted");
  say(voice.mics.opened[0], { speech: 5, silence: 8 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(voice.heard.length, 0);
  await voice.commands.call.run("unmute", ctx);
  say(voice.mics.opened[0], { speech: 5, silence: 8 });
  await until(() => store.submitted.length === 1, "heard once unmuted");
  await voice.commands.call.run("hangup", ctx);
  await ended;
});

test("settings are checked before they are kept, and settings.json and the environment are the defaults", async () => {
  const voice = setup({ env: { PULSE_SERVER: "tcp:env:4713" }, persisted: { provider: "openai", model: "from-settings" } });
  const store = durable("s");
  const { ctx, notices } = commandContext(store, "s");
  await voice.commands.call.run("mode=sideways", ctx);
  assert.equal(notices.at(-1), "/call: mode must be vad or ptt");
  await voice.commands.call.run("bogus=1", ctx);
  assert.equal(notices.at(-1), "/call: unknown setting 'bogus'");
  await voice.commands.call.run("energy=7", ctx);
  assert.equal(notices.at(-1), "/call: energy must be between 0 and 1");
  await voice.commands.call.run("device=bad\u0007name", ctx);
  assert.match(notices.at(-1), /^\/call: device must be a Pulse name/);
  assert.deepEqual(store.doc()?.settings ?? {}, {}, "nothing kept");
  assert.equal(store.tasks.length, 0, "nothing started");
  await voice.commands.call.run("status", ctx);
  assert.match(notices.at(-1), /^voice:off · device:default · server:tcp:env:4713 · send:steer · provider:openai · model:from-settings$/);
  await voice.commands.ptt.run("server=tcp:session:4713 mode=ptt", ctx);
  assert.match(notices.at(-1), /^started · stt:on · ptt · armed · device:default · server:tcp:session:4713/);
  await voice.commands.call.run("server=", ctx);
  assert.match(notices.at(-1), /server:tcp:env:4713/, "an empty value removes the session's own");
  await voice.commands.call.run("sideways", ctx);
  assert.match(notices.at(-1), /^\/call: unknown 'sideways'/);
});

test("the session overlay is TUI /stt's mapping; device= and server= reach the capture command", () => {
  const env = { PI_STT_PROVIDER: "azure", PI_STT_MODEL: "old" };
  assert.deepEqual(sttEnvUpdates({ provider: "openai", energy: "0.02", language: "en" }, { env }), {
    updates: { PI_STT_PROVIDER: "openai", PI_STT_LANGUAGE: "en", PI_RT_LOCAL_VAD_ENERGY_THRESHOLD: "0.02" },
    clear: ["PI_RT_LOCAL_VAD_MODEL", "PI_STT_MODEL", "PI_STT_ENDPOINT", "PI_STT_PROMPT", "PI_STT_STREAMING_MODEL"],
  });
  assert.throws(() => sttEnvUpdates({ device: "x" }), /\/stt: unknown setting 'device'/, "TUI /stt keeps its keys");
  const resolved = voiceSettings({ provider: "openai", device: "mic", hangup_after: "90s", deliver: "steer" }, { env });
  assert.equal(resolved.env.PI_STT_MODEL, undefined, "a provider change forgets the old provider's model");
  assert.deepEqual([resolved.device, resolved.hangupAfterMs, resolved.deliver, resolved.mode], ["mic", 90_000, "steer", "vad"]);
  assert.deepEqual([parseDurationMs("5m"), parseDurationMs("off"), parseDurationMs("2"), parseDurationMs("soon")], [300_000, 0, 2000, null]);

  const spawned = [];
  const spawnImpl = (command, args, options) => { spawned.push({ command, args, env: options.env }); return new EventEmitter(); };
  defaultCapture({ env: { PULSE_SOURCE: "mic", PULSE_SERVER: "tcp:mac:4713" }, executables: { pacat: "/nix/pacat" }, streamName: "pi-call-s", spawnImpl });
  assert.deepEqual(spawned[0].args, ["--record", "--raw", "--format=s16le", "--rate=24000", "--channels=1", "--latency-msec=100", "--client-name=pi-call-s", "--stream-name=pi-call-s", "--device=mic", "--server=tcp:mac:4713"]);
  assert.equal(spawned[0].command, "/nix/pacat");
  defaultCapture({ env: { PI_RT_RECORD_CMD: "my-recorder", PULSE_SOURCE: "mic" }, executables: { pacat: "/nix/pacat" }, streamName: "x", spawnImpl });
  assert.deepEqual([spawned[1].command, spawned[1].args, spawned[1].env.PULSE_SOURCE], ["/bin/sh", ["-c", "my-recorder"], "mic"]);
});

test("pi-client shows the focused session's call as the speech chip and a status line, the same in every client", async () => {
  const { default: voiceClient, voiceIndicator, voiceStatusLine } = await import("../extensions/durable/voice-client.js");
  const { SPEECH_INDICATOR_EVENT } = await import("../extensions/lib/speech-indicator.js");
  const call = { kind: "call", mode: "vad", phase: "on-air", muted: false, sent: 2, partial: "turn the lights\non please", error: null, end: null };
  const doc = { settings: { device: "mic-a", server: "tcp:mac:4713" }, call };
  assert.equal(voiceStatusLine(doc), "☎ call · vad · on-air · mic-a @ tcp:mac:4713 · 2 sent · “turn the lights on please”");
  assert.deepEqual(voiceIndicator(doc), { phase: "on-air", surface: "CALL", hint: "", transcribing: false });
  assert.deepEqual(voiceIndicator({ call: { ...call, mode: "ptt", phase: "armed" } }), { phase: "armed", surface: "CALL", hint: "/call talk", transcribing: false });
  assert.deepEqual(voiceIndicator({ call: { ...call, kind: "stt", mode: "ptt", phase: "on-air" } }), { phase: "on-air", surface: "PTT", hint: "talk again: send", transcribing: false });
  assert.equal(voiceIndicator({ call: { ...call, muted: true } }).phase, "muted");
  assert.equal(voiceStatusLine({ settings: {}, call: null }), undefined);

  // Two clients of one session draw the same.
  const clients = [0, 1].map(() => {
    const handlers = new Map();
    const bus = new Map();
    const chips = [];
    const statuses = [];
    const watches = [];
    const pi = {
      on: (name, handler) => handlers.set(name, handler),
      events: { on: (name, listener) => { bus.set(name, [...(bus.get(name) ?? []), listener]); return () => {}; }, emit: (name, data) => (bus.get(name) ?? []).forEach((listener) => listener(data)) },
    };
    pi.events.on(SPEECH_INDICATOR_EVENT, (state) => chips.push({ phase: state.phase, surface: state.surface, hint: state.hint }));
    voiceClient(pi, { meter: false });
    const ctx = {
      sessionManager: { getSessionId: () => "s" },
      ui: { setStatus: (key, text) => statuses.push([key, text]) },
      chord: { async watchDocument(address, onValue) { watches.push({ address, onValue }); return () => {}; } },
    };
    handlers.get("session_start")({}, ctx);
    return { chips, statuses, watches };
  });
  await new Promise((resolve) => setImmediate(resolve));
  for (const client of clients) {
    assert.deepEqual(client.watches.map((watch) => watch.address), [{ kind: "agent-utils.voice", version: 1, scope: "session" }]);
    assert.deepEqual(client.chips, [], "no chip without a call: the local /stt keeps it");
    client.watches[0].onValue(doc);
    client.watches[0].onValue({ ...doc, call: null });
  }
  assert.deepEqual(clients[0].chips, [{ phase: "on-air", surface: "CALL", hint: "" }, { phase: "disabled", surface: "", hint: "" }]);
  assert.deepEqual(clients[1].chips, clients[0].chips);
  assert.deepEqual(clients[0].statuses.slice(-2), [["agent-utils-voice", "☎ call · vad · on-air · mic-a @ tcp:mac:4713 · 2 sent · “turn the lights on please”"], ["agent-utils-voice", undefined]]);
  assert.deepEqual(clients[1].statuses, clients[0].statuses);
});

test("Ctrl-Space sends /ptt talk to the focused session's daemon while it has a live call there; otherwise it stays local", async () => {
  const { default: voiceClient } = await import("../extensions/durable/voice-client.js");
  const { offerDaemonPtt } = await import("../extensions/lib/voice-ptt.js");
  const handlers = new Map();
  const bus = new Map();
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    events: { on: (name, listener) => { bus.set(name, [...(bus.get(name) ?? []), listener]); return () => {}; }, emit: (name, data) => (bus.get(name) ?? []).forEach((listener) => listener(data)) },
  };
  voiceClient(pi, { meter: false });
  const calls = [];
  const watches = [];
  const sessionCommands = { voice: [{ name: "tts" }, { name: "call" }, { name: "ptt" }], plain: [{ name: "tts" }] };
  let current = "voice";
  const ctx = {
    sessionManager: { getSessionId: () => current },
    ui: { setStatus() {}, notify() {} },
    chord: {
      async call(method, params) {
        if (method === "session.commands") return { items: sessionCommands[current] };
        calls.push({ session: current, method, content: params.content, requestId: params.requestId });
        return { command: "ptt", status: "done" };
      },
      async watchDocument(_address, onValue) { watches.push(onValue); return () => {}; },
    },
  };
  assert.equal(offerDaemonPtt(pi), false, "no session yet");
  handlers.get("session_start")({}, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(offerDaemonPtt(pi), false, "no live call: the local /ptt records this machine's microphone");
  watches[0]({ settings: {}, call: { kind: "call", mode: "vad", phase: "listening", end: null } });
  assert.equal(offerDaemonPtt(pi), true);
  assert.equal(offerDaemonPtt(pi), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map(({ session, method, content }) => [session, method, content]), [["voice", "conversation.submit", "/ptt talk"], ["voice", "conversation.submit", "/ptt talk"]]);
  assert.notEqual(calls[0].requestId, calls[1].requestId, "each press is its own request");

  current = "plain";
  handlers.get("session_start")({}, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(offerDaemonPtt(pi), false, "a daemon without voice input: the press stays local");
  assert.equal(calls.length, 2);
});

test("/call devices lists the session's Pulse sources; an unknown device is refused with them; device= completes", async () => {
  const asked = [];
  const listSources = async ({ env: sessionEnv }) => {
    asked.push(sessionEnv.PULSE_SERVER ?? null);
    return sessionEnv.PULSE_SERVER === "tcp:down:4713"
      ? { ok: false, server: sessionEnv.PULSE_SERVER, error: "Connection refused" }
      : { ok: true, server: sessionEnv.PULSE_SERVER ?? null, sources: [{ name: "alsa_input.usb-mic", state: "suspended" }, { name: "bluez_input.headset", state: "running" }, { name: "alsa_output.speakers.monitor", state: "idle" }] };
  };
  const voice = setup({ env: { PULSE_SERVER: "tcp:mac:4713" }, listSources });
  const store = durable("s");
  const { ctx, notices } = commandContext(store, "s");

  await voice.commands.call.run("devices", ctx);
  assert.equal(notices.at(-1), [
    "Pulse sources on tcp:mac:4713 (none chosen: the server's default):",
    "· alsa_input.usb-mic (suspended)",
    "· bluez_input.headset (running)",
    "· alsa_output.speakers.monitor (idle)",
    "Choose one with /call device=NAME.",
  ].join("\n"));

  // A name the server does not have: refused, nothing kept, nothing started.
  await voice.commands.call.run("device=source.bluetooth", ctx);
  assert.match(notices.at(-1), /^\/call: no Pulse source 'source\.bluetooth'\. Pulse sources on tcp:mac:4713/);
  assert.match(notices.at(-1), /bluez_input\.headset/);
  assert.deepEqual(store.doc()?.settings ?? {}, {});
  assert.equal(store.tasks.length, 0);

  // One it has: kept, and the call starts with it.
  await voice.commands.call.run("device=bluez_input.headset", ctx);
  assert.match(notices.at(-1), /^started · call:on · vad · listening · device:bluez_input\.headset · server:tcp:mac:4713/);
  await voice.commands.call.run("devices", ctx);
  assert.match(notices.at(-1), /● bluez_input\.headset \(running\)/);

  // A server that cannot be asked: the name is kept as given (nothing to check it against).
  await voice.commands.call.run("server=tcp:down:4713 device=alsa_input.usb-mic", ctx);
  assert.match(notices.at(-1), /settings applied/);
  assert.equal(store.doc().settings.server, "tcp:down:4713");
  await voice.commands.call.run("server=", ctx);

  // Completions: the verbs (devices among them), and after device= the server's sources.
  assert.ok((await voice.commands.call.getArgumentCompletions("de", ctx)).some((item) => item.value === "devices"));
  const items = await voice.commands.call.getArgumentCompletions("vad device=bl", { ...ctx, harness: { ...ctx.harness, snapshot: async () => store.doc() } });
  assert.deepEqual(items, [{ value: "vad device=bluez_input.headset", label: "bluez_input.headset", description: "running" }]);
  assert.ok(asked.length >= 4);
  await voice.commands.call.run("hangup", ctx);
});

test("/call ALIAS starts a call with the alias's microphone and speech settings, which go with hang-up", async () => {
  const aliases = {
    bt: "source=source.bluetooth sink=vsink_agent_call pan=0",
    phone: { source: "source.phone", sink: "vsink_agent_call", pan: 0, mode: "ptt" },
    status: "source=shadowed",
  };
  const voice = setup({
    aliases,
    listSources: async () => ({ ok: true, server: null, sources: [{ name: "source.bluetooth" }, { name: "source.phone" }, { name: "source.desk" }] }),
  });
  const store = durable("s");
  const { ctx, notices } = commandContext(store, "s");

  await voice.commands.call.run("aliases", ctx);
  assert.equal(notices.at(-1), "Voice aliases (their settings last until hang-up, or until /stt or /ptt stops):\n· bt: source=source.bluetooth sink=vsink_agent_call pan=0\n· phone: source=source.phone sink=vsink_agent_call pan=0 mode=ptt", "a verb is never an alias");
  await voice.commands.call.run("nope", ctx);
  assert.match(notices.at(-1), /^\/call: unknown 'nope'\. Voice aliases/);

  // The session's own microphone setting, kept for later calls as before.
  await voice.commands.call.run("device=source.desk", ctx);
  await voice.commands.call.run("hangup", ctx);
  assert.deepEqual(store.doc().settings, { device: "source.desk" });

  await voice.commands.call.run("bt", ctx);
  assert.match(notices.at(-1), /^started · call:on · alias:bt · speech sink:vsink_agent_call · pan:0\.00 · tts:on \(until hang-up\) · vad · listening · device:source\.bluetooth/);
  assert.deepEqual(store.doc().settings, { device: "source.desk" }, "the alias's source is not kept");
  assert.deepEqual(store.doc().call.overlay, { alias: "bt", voice: { source: "source.bluetooth" }, output: { sink: "vsink_agent_call", pan: 0, tts: true } });
  const ended = voice.run(store);
  await until(() => voice.mics.opened.length === 1, "the microphone");
  assert.equal(voice.mics.opened[0].env.PULSE_SOURCE, "source.bluetooth");
  await until(() => voice.outputs.length === 1, "the call's speech output");
  assert.deepEqual(voice.outputs[0], ["s", { sink: "vsink_agent_call", pan: 0, tts: true }]);

  // sink=/pan= on the live call join its own settings.
  await voice.commands.call.run("pan=0.5", ctx);
  assert.deepEqual(store.doc().call.overlay.output, { sink: "vsink_agent_call", pan: 0.5, tts: true });
  await until(() => voice.outputs.length === 2, "the new output");
  assert.equal(voice.outputs[1][1].pan, 0.5);

  await voice.commands.call.run("hangup", ctx);
  await ended;
  assert.deepEqual(voice.outputs.at(-1), ["s", null], "hang-up returns speech to the session's /tts settings");

  // The next plain /call is the session's own again; an alias with typed values over it.
  await voice.commands.call.run("phone pan=-0.2", ctx);
  assert.equal(store.doc().call.mode, "ptt", "the alias's mode");
  assert.deepEqual(store.doc().call.overlay.output, { sink: "vsink_agent_call", pan: -0.2, tts: true });
  await voice.commands.call.run("hangup", ctx);
  await voice.commands.call.run("", ctx);
  assert.equal(store.doc().call.overlay, null);
  assert.match(notices.at(-1), /device:source\.desk/);
  await voice.commands.call.run("hangup", ctx);

  // /stt and /ptt take aliases and sink=/pan= too, until they stop.
  await voice.commands.stt.run("bt", ctx);
  assert.match(notices.at(-1), /^started · stt:on · alias:bt · speech sink:vsink_agent_call · pan:0\.00 · tts:on \(until it stops\) · vad · listening · device:source\.bluetooth/);
  const dictation = voice.run(store);
  await until(() => voice.outputs.at(-1)?.[1]?.sink === "vsink_agent_call", "the dictation's speech output");
  await voice.commands.stt.run("off", ctx);
  await dictation;
  assert.deepEqual(voice.outputs.at(-1), ["s", null], "stopping returns speech to /tts");
  await voice.commands.ptt.run("sink=vsink_x", ctx);
  assert.deepEqual(store.doc().call.overlay, { voice: {}, output: { sink: "vsink_x", tts: true } });
  assert.deepEqual(store.doc().settings, { device: "source.desk" }, "sink= is never kept");
  await voice.commands.ptt.run("off", ctx);

  // Refused when invalid.
  await voice.commands.call.run("pan=3", ctx);
  assert.match(notices.at(-1), /^\/call: pan must be a number from -1 to 1/);
  await voice.commands.call.run("send=later", ctx);
  assert.match(notices.at(-1), /^\/call: send must be steer, followup or interrupt/);
});

test("send= is how a turn reaches a busy agent: steer by default, followup, or interrupt (its turn stops first)", async () => {
  for (const [typed, configured, whenBusy, aborted] of [
    ["", undefined, "steer", []],
    ["", "followup", "followUp", []],
    ["send=followup", undefined, "followUp", []],
    ["deliver=follow-up", undefined, "followUp", []],
    ["send=interrupt", "followup", "steer", [0]],
  ]) {
    const voice = setup(configured ? { send: configured } : {});
    const store = durable("s");
    const { ctx } = commandContext(store, "s");
    await voice.commands.stt.run(`${typed} commit=500 insert=200`, ctx);
    const ended = voice.run(store);
    await until(() => voice.mics.opened.length === 1, "the microphone");
    say(voice.mics.opened[0], { speech: 5, silence: 8 });
    await until(() => store.submitted.length === 1, `the turn (${typed || configured || "default"})`);
    assert.equal(store.submitted[0].whenBusy, whenBusy, typed || configured || "default");
    assert.deepEqual(store.aborted, aborted, "only interrupt stops the agent's turn, before it sends");
    await voice.commands.stt.run("off", ctx);
    await ended;
  }
});

test("a call's hang-up timer counts the agent's speech as activity, as it counts the operator's", async () => {
  let spoke = 0;
  let talking = false;
  const voice = setup({ lastSpeech: () => spoke, speaking: () => talking });
  const store = durable("s");
  const { ctx } = commandContext(store, "s");
  await voice.commands.call.run("hangup_after=1m", ctx);
  const ended = voice.run(store);
  await until(() => voice.mics.opened.length === 1, "the microphone");
  voice.advance(50_000);
  spoke = voice.now();
  voice.advance(50_000);
  assert.ok(store.doc().call, "the agent spoke 50 s ago");
  talking = true;
  voice.advance(120_000);
  assert.ok(store.doc().call, "the agent is speaking now");
  talking = false;
  spoke = voice.now();
  voice.advance(59_000);
  assert.ok(store.doc().call);
  voice.advance(1_000);
  await ended;
  assert.equal(store.doc().last.reason, "silence");
});

test("pi-client's meter samples a live call's microphone itself, as /meter:<session>, and stops with the call", async () => {
  const { default: voiceClient, meterArgs, clientMeterEnabled } = await import("../extensions/durable/voice-client.js");
  const { SPEECH_INDICATOR_EVENT } = await import("../extensions/lib/speech-indicator.js");
  const handlers = new Map();
  const bus = new Map();
  const chips = [];
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    events: { on: (name, listener) => { bus.set(name, [...(bus.get(name) ?? []), listener]); return () => {}; }, emit: (name, data) => (bus.get(name) ?? []).forEach((listener) => listener(data)) },
  };
  pi.events.on(SPEECH_INDICATOR_EVENT, (state) => chips.push({ phase: state.phase, meter: state.meter, level: state.level }));
  const spawned = [];
  const spawnImpl = (command, args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    Object.assign(proc, { command, args, killed: false, kill() { proc.killed = true; } });
    spawned.push(proc);
    return proc;
  };
  voiceClient(pi, { meter: true, spawnImpl, record: { command: "parec", prefix: [] } });
  const watches = [];
  const ctx = {
    sessionManager: { getSessionId: () => "chord-1234567890" },
    ui: { setStatus() {} },
    chord: { async watchDocument(_address, onValue) { watches.push(onValue); return () => {}; } },
  };
  handlers.get("session_start")({}, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  const live = { kind: "call", mode: "vad", phase: "listening", end: null, label: "harbour", input: { device: "source.bluetooth", server: "sgu24:4713" } };
  watches[0]({ settings: {}, call: live });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, "parec");
  assert.deepEqual(spawned[0].args, meterArgs(live.input, "harbour"));
  assert.ok(spawned[0].args.includes("--client-name=/meter:harbour") && spawned[0].args.includes("--device=source.bluetooth") && spawned[0].args.includes("--server=sgu24:4713"));
  const loud = Buffer.alloc(1600);
  for (let i = 0; i < 800; i++) loud.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
  spawned[0].stdout.emit("data", loud);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(chips.some((chip) => chip.meter && chip.level > 0), "the chip shows the level");

  // A new phase keeps the sampler; muting or ending the call stops it.
  watches[0]({ settings: {}, call: { ...live, phase: "transcribing" } });
  assert.equal(spawned.length, 1);
  watches[0]({ settings: {}, call: { ...live, muted: true } });
  assert.equal(spawned[0].killed, true);
  watches[0]({ settings: {}, call: live });
  assert.equal(spawned.length, 2);
  spawned[1].emit("exit", 1);
  watches[0]({ settings: {}, call: { ...live, phase: "on-air" } });
  assert.equal(spawned.length, 2, "an unreachable server is not retried at once");
  watches[0]({ settings: {}, call: { ...live, input: { device: null, server: null } } });
  assert.equal(spawned.length, 2, "no meter for the daemon's unnamed default server");

  assert.equal(clientMeterEnabled({ PI_VOICE_CLIENT_METER: "0" }, {}), false);
  assert.equal(clientMeterEnabled({}, { voice: { clientMeter: false } }), false);
  assert.equal(clientMeterEnabled({}, {}), true);
});
