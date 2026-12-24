import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAudioReelExtension } from "../extensions/audio-reel.js";
import { createDurableMedia } from "../extensions/lib/durable-media.js";
import { describeVideo, withLocalVideo } from "../extensions/lib/video-describe.js";

const astra = { provider: "github-copilot", id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] };
const find = (provider, id) => provider === astra.provider && id === astra.id ? astra : undefined;
const needsDecoder = { skip: !(spawnSync("ffmpeg", ["-hide_banner", "-h", "protocol=fd"], { encoding: "utf8" }).stdout?.includes("fd AVOptions") && spawnSync("ffprobe", ["-version"]).status === 0) && "needs ffmpeg with fd support" };
const read = (video_id, start_seconds, end_seconds, more = {}) => ({ type: "video_read_call", id: "vrc", call_id: `c${start_seconds}`, status: "completed", execution: "client", video_id, start_seconds, end_seconds, modalities: ["frames", "audio"], frames: { fps: 4, size: { width: 64, height: 36 } }, ...more });

// Plays Astra: each turn asks for the next items, the last one answers.
function watcher(turns, requests) {
  return async (model, context, options) => {
    assert.equal(model, astra);
    assert.equal(context.tools, undefined);
    const base = { input: [{ role: "developer", content: "system" }, { role: "user", content: [{ type: "input_text", text: "q" }] }] };
    const request = await options.onPayload(base);
    assert.equal(base.input.length, 2);
    requests.push(structuredClone(request));
    const turn = turns[requests.length - 1];
    const output = typeof turn === "string" ? [{ type: "message" }] : turn;
    options.onProviderStreamEvent({ type: "response.completed", response: { output } });
    return { stopReason: "stop", content: typeof turn === "string" ? [{ type: "text", text: turn }] : [] };
  };
}

async function film(t, { sound = true, seconds = 4 } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "video-describe-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc2=s=320x180:r=24:d=${seconds}`, ...(sound ? ["-f", "lavfi", "-i", `sine=d=${seconds}`, "-c:a", "aac"] : []), "-c:v", "mpeg4", join(cwd, "cut.mp4")]);
  assert.equal(made.status, 0, made.stderr.toString());
  return cwd;
}

test("Astra looks through a video, then closer, and the caller gets its answer and what it rests on", needsDecoder, async (t) => {
  const cwd = await film(t), requests = [];
  const result = await describeVideo({ paths: ["cut.mp4"], prompt: "When?" }, {
    registry: { find, complete: watcher([[read("A", 0, 4)], [read("A", 1, 1.5, { modalities: ["frames"], frames: { fps: 24, size: { width: 32, height: 32 }, crop: { x: 300, y: 0, width: 90, height: 90 } } })], "At 1.2s."], requests) },
    withFile: (path, use, stop) => withLocalVideo(join(cwd, path), use, stop),
  });
  assert.deepEqual(result, { content: [{ type: "text", text: "At 1.2s.\n\n[Astra watched A: 0–4s at 4 frames a second, and 1 other look; listened to 4s of sound.]" }] });
  const [first, second, third] = requests;
  assert.deepEqual([first.store, first.tools, first.tool_choice], [false, [{ type: "video_read", execution: "client" }], "auto"]);
  assert.ok(!JSON.stringify(first).includes("cut.mp4"), "the name could give the answer away");
  assert.deepEqual(first.input.map((i) => i.type ?? i.role), ["developer", "user", "video_metadata_call", "video_metadata_call_output"]);
  assert.deepEqual([first.input.at(-1).output.width, first.input.at(-1).output.has_audio], [320, true]);
  assert.deepEqual(second.input.slice(0, first.input.length), first.input, "each request extends the one before, so it is cached");
  const { frames, audio } = second.input.at(-1).output;
  assert.deepEqual([frames.length, frames[5].timestamp_seconds, audio.start_seconds], [16, 1.25, 0]);
  assert.match(audio.audio_url, /^data:audio\/mp4;base64,/);
  assert.equal(third.input.at(-1).output.frames.length, 12);
  assert.equal(third.input.at(-1).output.audio, undefined);
});

test("only the asked range is shown; a silent video and an impossible request are answered in words", needsDecoder, async (t) => {
  const cwd = await film(t, { sound: false }), requests = [];
  const { content: [{ text }] } = await describeVideo({ paths: ["cut.mp4"], offset: 1, limit: 1 }, {
    registry: { find, complete: watcher([[read("A", 0, 4), read("A", 3, 4), read("A", 1, 2, { modalities: ["audio"] }), read("Z", 0, 1)], "Fine."], requests) },
    withFile: (path, use, stop) => withLocalVideo(join(cwd, path), use, stop),
  });
  assert.match(text, /1–2s at 4 frames a second; it has no sound/);
  const [seen, outside, silent, unknown] = requests[1].input.slice(-4).map((i) => i.output);
  assert.deepEqual(seen.frames.map((f) => f.timestamp_seconds), [1, 1.25, 1.5, 1.75]);
  assert.match(outside, /Only 1s to 2s/);
  assert.match(silent, /no sound/);
  assert.match(unknown, /no such video/);
});

test("both runtimes offer it from the next Pi on, and read through their own filesystem", needsDecoder, async (t) => {
  const cwd = await film(t), requests = [];
  const names = (env) => createDurableMedia({ env }).extension.tools.map((tool) => tool.name);
  assert.ok(!names({ AGENT_UTILS_NEXT_TOOLS: "0" }).includes("video_describe"));
  assert.equal(names({ AGENT_UTILS_NEXT_TOOLS: "1" }).at(-1), "video_describe", "last, so the tools before it stay cached");

  const ok = (value) => ({ ok: true, value }), closed = [];
  const bytes = await readFile(join(cwd, "cut.mp4"));
  const env = { absolutePath: (path) => ok(`/session/${path}`), openBinaryReader: (path) => ok({ info: () => ok({ size: bytes.length }), read: (at, n) => ok(new Uint8Array(bytes.subarray(at, at + n))), close: () => closed.push(path) }) };
  const durable = createDurableMedia({ env: { AGENT_UTILS_NEXT_TOOLS: "1" } }).extension.tools.at(-1);
  const seen = await durable.execute({ paths: ["@cut.mp4"] }, { env, models: { getModel: find, completeSimple: watcher(["Seen."], requests) } }, {});
  assert.match(seen.content[0].text, /^Seen\.\n\n\[Astra watched A: no frames; did not listen/);
  assert.deepEqual(closed, ["/session/cut.mp4"]);

  let tool;
  createAudioReelExtension({ env: { AGENT_UTILS_NEXT_TOOLS: "1" } })({ registerTool(def) { if (def.name === "video_describe") tool = def; }, on() {}, registerCommand() {} });
  const local = await tool.execute("c", { paths: ["cut.mp4", "cut.mp4"] }, undefined, undefined, { cwd, modelRegistry: { find, complete: watcher(["Same."], []) } });
  assert.match(local.content[0].text, /^Same\.[^]*watched A[^]*watched B/);
});

test("bad arguments, a missing file, cancellation and a failed request end it without quoting what was sent", needsDecoder, async (t) => {
  const cwd = await film(t);
  const withFile = (path, use, stop) => withLocalVideo(join(cwd, path), use, stop);
  const deps = { registry: { find, complete: assert.fail }, withFile };
  for (const args of [{ paths: [] }, { paths: ["a.wav"] }, { paths: ["cut.mp4"], offset: -1 }, { paths: ["cut.mp4"], limit: 0 }, { paths: ["cut.mp4"], prompt: 4 }]) {
    await assert.rejects(describeVideo(args, deps), /Provide|Use/);
  }
  await assert.rejects(describeVideo({ paths: ["cut.mp4"] }, { ...deps, registry: { find: () => undefined } }), /requires/);
  await assert.rejects(describeVideo({ paths: ["cut.mp4", "none.mp4"] }, deps), /^Error: Video B: /);
  await assert.rejects(describeVideo({ paths: ["cut.mp4"], offset: 9 }, deps), /Video A: it ends at 4s/);
  await assert.rejects(describeVideo({ paths: ["cut.mp4"] }, { ...deps, signal: AbortSignal.abort() }), { name: "AbortError" });
  const failed = await describeVideo({ paths: ["cut.mp4"] }, { withFile, registry: { find, complete: async () => { throw new Error("data:image/jpeg;base64,secret"); } } }).catch((error) => error);
  assert.match(failed.message, /^Viewing request failed/);
});
