// No Pulse service: every read, write, event and disconnect is a fixture.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { createPulseSinks } from "../extensions/lib/pulse-sinks.js";
import { createCallMixer } from "../extensions/lib/call-sinks.js";
import { callSettings } from "../extensions/lib/call-settings.js";
import { callOutput, isCallConversation, setCallOutput } from "../extensions/lib/call-audio.js";

test("late teardown does not remove a replacement's speech route or a client's override", () => {
  const session = "two-tasks";
  setCallOutput(session, { sink: "old" }, "call", "1");
  setCallOutput(session, { sink: "new" }, "call", "2", 42);
  setCallOutput(session, { sink: "client" }, "client");
  setCallOutput(session, null, "call", "1");
  assert.equal(callOutput(session).sink, "new");
  assert.equal(isCallConversation(session, 42), true);
  setCallOutput(session, null, "call", "2");
  assert.equal(callOutput(session).sink, "client");
  assert.equal(isCallConversation(session, 42), false);
  setCallOutput(session, null, "client");
});

function mock() {
  const rows = ["music", "radio", "call", "muted", "mic"].map((name, index) => ({ name, index, mute: index === 3 }));
  const writes = [], watchers = new Set(), warnings = [];
  const pulse = {
    list: async () => structuredClone(rows),
    defaultSink: async () => "call",
    async setMute(server, index, mute) {
      writes.push([server, index, mute]);
      rows.find(r => r.index === index).mute = mute;
    },
    watchSinks(server, change) { watchers.add(change); return () => watchers.delete(change); },
  };
  const mixer = createCallMixer({ pulse, log: warning => warnings.push(warning) });
  const enter = async (muteSinks, output) => (await mixer.enter({ server: "remote", source: "mic.monitor", output, muteSinks })).release;
  return { pulse, rows, writes, watchers, warnings, enter };
}

test("no implicit mixer policy; reject unsafe selections and malformed profiles", () => {
  assert.deepEqual(callSettings(), { thinkingLevel: "inherit", muteSinks: [] });
  for (const muteSinks of ["music", ["music", "1"], ["--help"], ["@DEFAULT_SINK@"], ["a\nb"], [{}]]) {
    assert.deepEqual(callSettings({ muteSinks }).muteSinks, []);
  }
});

test("overlapping calls restore on last release, skipping missing, pre-muted, call output and monitor source", async () => {
  const { enter, writes, watchers } = mock();
  const [a, b] = await Promise.all([enter(["music", "radio", "muted", "absent", "call", "mic"]), enter(["music", "call"], "2")]);
  assert.deepEqual(writes, [["remote", 0, true], ["remote", 1, true]]);
  assert.equal(watchers.size, 1);
  await Promise.all([a(), a()]);
  assert.deepEqual(writes.slice(2), [["remote", 1, false]]);
  await b();
  assert.deepEqual(writes.slice(3), [["remote", 0, false]]);
  assert.equal(watchers.size, 0);
});

test("manual unmute, observed unmute then re-mute, and replacement release ownership", async () => {
  const { enter, rows, writes, watchers } = mock();
  const leave = await enter(["music", "radio"], "call");
  rows[0].mute = false;
  for (const change of watchers) change(0);
  await new Promise(resolve => setImmediate(resolve));
  rows[0].mute = true;
  rows[1].index = 42;
  await leave();
  assert.equal(writes.length, 2);
  rows[0].mute = false;
  const next = await enter(["music"]);
  rows[0].mute = false;
  await next();
  assert.equal(writes.length, 3);
  assert.equal(watchers.size, 0);
});

test("a missing mixer or a partial failure does not take ownership of an unsuccessful change", async () => {
  const { enter, pulse, writes, warnings } = mock();
  const set = pulse.setMute;
  pulse.setMute = async (...args) => { if (!args[1]) throw Error("refused"); await set(...args); };
  const release = await enter(["music", "radio"]);
  await release();
  assert.deepEqual(writes, [["remote", 1, true], ["remote", 1, false]]);
  pulse.list = async () => { throw Error("offline"); };
  await (await enter(["music"]))();
  assert.equal(warnings.length, 2);
});

test("packaged pactl uses the call server for sink-only writes and an event subscription, never a shell", async () => {
  const calls = [], events = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() { this.killed = true; } });
  const pulse = createPulseSinks({ env: { PULSE_SERVER: "ambient", OPENAI_API_KEY: "fixture" }, pactl: "/fixture/pactl",
    execFileImpl(path, args, options, done) { calls.push({ path, args, options }); done(null, ""); },
    spawnImpl(path, args, options) { calls.push({ path, args, options }); return proc; },
  });
  const stop = pulse.watchSinks("phone", id => events.push(id));
  proc.stdout.write("Event 'change' on source #4\nEvent 'change' on sink-input #6\nEvent 'change' on sink #7\n");
  await pulse.setMute("phone", 7, true);
  await pulse.setMute("phone", 7, false);
  stop();
  assert.ok(proc.killed);
  assert.deepEqual(events, [7]);
  assert.deepEqual(calls.map(c => c.args.slice(2)), [["subscribe"], ["set-sink-mute", "7", "1"], ["set-sink-mute", "7", "0"]]);
  for (const { path, args, options } of calls) {
    assert.equal(path, "/fixture/pactl");
    assert.deepEqual(args.slice(0, 2), ["--server", "phone"]);
    assert.equal(options.env.PULSE_SERVER, "phone");
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.shell, undefined);
  }
});
