import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPlaces } from "../extensions/lib/speech-place.js";
import { createInterruptiblePcmPlayer, buildPcmPlaybackSpec } from "../extensions/lib/tts.js";

/** pactl answers `answers[server]` (undefined: as a server without the module does); pacat takes what it is sent. */
function machine(answers = {}) {
  const asked = [], played = [];
  const spawnImpl = (command, args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.stdin = new EventEmitter();
    proc.kill = () => {};
    if (command === "pactl") {
      const server = args.find((a) => a.startsWith("--server="))?.slice(9) ?? "";
      asked.push(server);
      queueMicrotask(() => { if (answers[server] !== undefined) proc.stdout.emit("data", `${answers[server]}\n`); proc.emit("close", answers[server] === undefined ? 1 : 0); });
    } else {
      const record = { command, args }; played.push(record);
      proc.stdin.write = (bytes) => { record.pcm = Buffer.from(bytes); };
      proc.stdin.end = () => queueMicrotask(() => proc.emit("close", 0)); proc.stdin.destroy = () => {};
    }
    return proc;
  };
  return { spawnImpl, asked, played };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const PCM = Buffer.from([0x10, 0x27, 0xf0, 0xd8]); // 10000, -10000
const channels = (record) => record.args.find((a) => a.startsWith("--channels="));
const place = (record) => record.args.find((a) => a.startsWith("--property=pulse.place="));

test("a server that can place a voice is sent one channel, from the second utterance on; the first never waits", async () => {
  const m = machine({ "phone:4713": "1" });
  const player = createInterruptiblePcmPlayer({ spawnImpl: m.spawnImpl });
  const output = { backend: "pulse", server: "phone:4713", device: "voices", pan: -0.4 };
  await player.play(PCM, output); await settle(); await player.play(PCM, output);
  assert.equal(channels(m.played[0]), "--channels=2"); assert.equal(m.played[0].pcm.length, 8); assert.equal(place(m.played[0]), undefined);
  assert.equal(channels(m.played[1]), "--channels=1"); assert.deepEqual(m.played[1].pcm, PCM); assert.equal(place(m.played[1]), "--property=pulse.place=-0.4");
  assert.deepEqual(m.asked, ["phone:4713"], "asked once");
});

test("a server that cannot, a voice with no place, and another backend are as they were", async () => {
  const m = machine({});
  const player = createInterruptiblePcmPlayer({ spawnImpl: m.spawnImpl });
  for (let i = 0; i < 2; i++) { await player.play(PCM, { backend: "pulse", server: "mac:4713", pan: 0.5 }); await settle(); }
  assert.deepEqual(m.played.map(channels), ["--channels=2", "--channels=2"]);
  await player.play(PCM, { backend: "pulse", server: "mac:4713" });
  assert.equal(channels(m.played[2]), "--channels=1"); assert.equal(place(m.played[2]), undefined);
  await player.play(PCM, { backend: "sox", pan: 0.5 });
  assert.equal(m.played[3].command, "play"); assert.equal(m.played[3].pcm.length, 8);
  assert.deepEqual(m.asked, ["mac:4713"], "only Pulse is asked, and once");
});

test("what is known of a server is asked again after five minutes, and used meanwhile", async () => {
  let now = 0; const answers = { "phone:4713": "1" }; const m = machine(answers);
  const places = createPlaces({ spawnImpl: m.spawnImpl, now: () => now });
  assert.equal(places("phone:4713", {}), false); await settle();
  assert.equal(places("phone:4713", {}), true);
  delete answers["phone:4713"]; now = 6 * 60_000;
  assert.equal(places("phone:4713", {}), true, "the old answer holds while it is asked"); await settle();
  assert.equal(places("phone:4713", {}), false); assert.equal(m.asked.length, 2);
  assert.equal(places("", { PULSE_SERVER: "phone:4713" }), false); assert.equal(m.asked.length, 2, "the same server by the environment");
});

test("a pactl that is not there is a server that cannot", async () => {
  const places = createPlaces({ spawnImpl: () => { throw new Error("ENOENT"); } });
  assert.equal(places("phone", {}), false); assert.equal(places("phone", {}), false);
  assert.ok(!buildPcmPlaybackSpec({ backend: "pulse", env: {} }).args.some((a) => a.startsWith("--property=")));
});
