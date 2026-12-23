import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installAudioRead, tellRead } from "../extensions/lib/audio-file.js";
import { controlStreams } from "../extensions/lib/audio-stream-control.js";
import { LocalVideoStore } from "../extensions/lib/local-video-store.js";
import { localAudioStream } from "../extensions/lib/local-audio-stream.js";
import { expandVideos, finishVideos } from "../extensions/lib/video.js";
import { runVideo, videoCommand } from "../extensions/lib/video-watch.js";

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), "video-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("watch, loop and follow have independent named controls, explicit files, no device defaults", async () => {
  const command = (args) => videoCommand(args, { cwd: "/tmp" });
  for (const bad of ["watch", "stream", "stream /dev/video0", "loop file.mp4 chunk=0s", "watch a.mp4 chunk=301s", "watch a.mp4 foo=1"]) assert.throws(() => command(bad));
  const entries = ['watch "test film.mp4" id=film', 'loop a.webm id=repeat', 'stream part.mov id=live'].map((args) => ({ config: command(args), monitor: true }));
  assert.equal(entries[0].config.path, "/tmp/test film.mp4");
  assert.equal(entries[0].config.ms, 30000);
  assert.match(controlStreams(command("list"), entries), /film · watch/);
  controlStreams(command("stop film"), entries);
  assert.deepEqual(entries.map((e) => e.monitor), [false, true, true]);
  controlStreams(command("resume film"), entries);
  assert.equal(entries[0].monitor, true);
  controlStreams(command("off all"), entries);
  assert.ok(entries.every((e) => e.stop));
  const sent = [];
  const local = localAudioStream({}, undefined, undefined, undefined, true);
  await local.handler("watch f.mp4", { chord: { call: (_, x) => sent.push(x.content) } });
  assert.deepEqual(sent, ["/video watch f.mp4"]);
});

test("queue defers saving until the answer and does not double-submit at idle", async () => {
  const idle = Promise.withResolvers(), started = Promise.withResolvers();
  const saved = [], sent = [];
  let buffer;
  const config = videoCommand("watch a.mp4 send=queue", { cwd: "/tmp" });
  const task = runVideo(config, {
    signal: new AbortController().signal, settings: () => ({ monitor: true }), ready: (b) => { buffer = b; },
    waitForIdle() { started.resolve(); return idle.promise; },
    sample: async () => ({ total: 5, length: 5, save: () => { saved.push(1); return "marker"; } }),
    deliver: async (marker, _, _label, mode, valid, receipt) => sent.push([marker, mode, valid(), receipt.next]),
  });
  await started.promise;
  await buffer.flush("tools");
  assert.equal(saved.length, 0);
  const answer = buffer.flush("answer");
  idle.resolve(true);
  await Promise.all([answer, task]);
  assert.equal(saved.length, 1);
  assert.deepEqual(sent, [["marker", "queue", true, 0]]);
});

test("a live filename follows an atomic publish and releases the watcher on stop", { timeout: 5000 }, async (t) => {
  const cwd = await folder(t);
  const config = videoCommand("stream latest.mp4 chunk=1s", { cwd });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const sent = [];
  const task = runVideo(config, {
    signal: controller.signal, settings: () => ({ monitor: true }), ready() {}, waitForIdle: () => true,
    sample: async (path) => ({ length: 1, total: 1, save: () => path }),
    deliver: (marker) => { sent.push(marker); controller.abort(); },
  });
  const tmp = join(cwd, "tmp");
  await writeFile(tmp, "segment");
  await rename(tmp, config.path);
  await task;
  assert.deepEqual(sent, [config.path]);
});

test("standalone compaction keeps every branch tail, not every old clip", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 5000 });
  const dir = await folder(t);
  const store = new LocalVideoStore(dir);
  const old = await store.put(Buffer.from("old"), "image/jpeg");
  const entry = { id: "a", text: `voice-audio://${old.id}` };
  const cut = { id: "b", parentId: "a", type: "compaction", firstKeptEntryId: "b" };
  const fork = { id: "c", parentId: "a" };
  const manager = { getEntries: () => [entry, cut, fork], getBranch: (id) => [entry, id === "c" ? fork : cut] };
  t.mock.timers.tick(61000);
  await store.compact(manager);
  assert.ok(await store.read(old.id));
  await store.compact({ ...manager, getEntries: () => [entry, cut] });
  assert.equal(await store.read(old.id), undefined);
});

test("standalone read snapshots silent MP4 ranges, not the path or an invented audio track", async (t) => {
  if (!spawnSync("ffmpeg", ["-hide_banner", "-h", "protocol=fd"], { encoding: "utf8" }).stdout?.includes("fd AVOptions") || spawnSync("ffprobe", ["-version"]).status !== 0) return t.skip("needs ffmpeg with fd support");
  const cwd = await folder(t);
  const path = join(cwd, "test.mp4");
  const generated = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:d=5", "-c:v", "mpeg4", path]);
  assert.equal(generated.status, 0, generated.stderr.toString());
  const store = new LocalVideoStore();
  let tool;
  const pi = { getActiveTools: () => ["read"], getAllTools: () => [{ name: "read", sourceInfo: { source: "builtin" } }], registerTool: (t) => { tool = t; } };
  const ctx = { cwd, model: { id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] } };
  await installAudioRead(pi, ctx, undefined, () => store, async () => ({ createReadToolDefinition: () => ({}) }));
  const result = await tool.execute("r", { path, offset: 1, limit: 2 });
  await rm(path);
  const output = result.content[0].text;
  assert.ok(!output.includes(cwd) && !output.includes("base64"));
  const payload = { input: [{ type: "function_call", name: "read", call_id: "r" }, { type: "function_call_output", call_id: "r", output }] };
  const next = finishVideos(await expandVideos(payload, "voice-audio://", (id) => store.read(id), assert.fail, { native: true }));
  assert.deepEqual(next.input.slice(0, 2), payload.input);
  const [message, call, seen] = next.input.slice(2);
  assert.match(message.content[0].text, /1s to 3s.*It has no sound/);
  assert.deepEqual([call.type, call.start_seconds, call.end_seconds, call.modalities], ["video_read_call", 1, 3, ["frames"]]);
  assert.equal(seen.output.frames.length, 2 * call.frames.fps);
  assert.match(seen.output.frames[0].image_url, /^data:image\/jpeg;base64,/);
  assert.deepEqual(next.tools, [{ type: "video_read", execution: "client" }]);
  await assert.rejects(tool.execute("r", { path }, undefined, undefined, { ...ctx, model: { ...ctx.model, id: "other", input: ["text", "image", "audio"] } }), /does not take video/);
});

test("standalone Astra is told that read hears and watches; tools in the input wait for the next Pi", () => {
  const read = { type: "function", name: "read", description: "Read." }, bash = { type: "function", name: "bash", description: "Run." };
  assert.match(tellRead({ tools: [read, bash], input: [] }, true, false).tools[0].description, /native audio.*Video/);
  const payload = { input: [{ type: "additional_tools", tools: [bash, read] }, { role: "user", content: [] }] };
  assert.equal(tellRead(payload, true, false), payload);
  const told = tellRead(payload, false, true);
  assert.equal(told.input[0].tools[0], bash);
  assert.match(told.input[0].tools[1].description, /native audio\.$/);
  assert.equal(told.input[1], payload.input[1]);
  assert.ok(!("tools" in told));
});
