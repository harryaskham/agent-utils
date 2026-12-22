import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAudioReelExtension } from "../extensions/audio-reel.js";
import { createDurableMedia } from "../extensions/lib/durable-media.js";
import { describeAudio, readSessionAudio } from "../extensions/lib/audio-describe.js";
import { audioDurationMs } from "../extensions/lib/audio-budget.js";
import { pcmToWav } from "../extensions/lib/shared-audio.js";

const astra = { provider: "github-copilot", id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] };
const find = (provider, id) => provider === astra.provider && id === astra.id ? astra : undefined;
const needsEncoder = { skip: !spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout?.includes("libopus") && "requires ffmpeg with libopus" };
const audio = pcmToWav(Buffer.alloc(48000));
const ok = (value) => ({ ok: true, value });
const answer = { type: "text", text: "B hits harder because the attack is sharper." };

function listener(requests) {
  return async (model, context, options) => {
    assert.equal(model, astra);
    assert.equal(context.messages.length, 1);
    assert.equal(context.tools, undefined);
    assert.equal(options.cacheRetention, "none");
    const input = [{ role: "user", content: [{ type: "input_text", text: context.messages[0].content[0].text }] }];
    const request = options.onPayload({ input });
    assert.deepEqual(options.onPayload({ input }), request, "retry builds the same request without appending twice");
    assert.equal(input[0].content.length, 1);
    assert.equal(request.store, false);
    requests.push(request.input[0].content);
    return { stopReason: "stop", content: [{ type: "thinking", thinking: "private" }, answer] };
  };
}

test("the Durable listener reads in session order, sends one blind A/B request and returns only text", needsEncoder, async () => {
  const opens = [], closes = [], requests = [];
  const context = { abortSignal: new AbortController().signal };
  const env = {
    absolutePath: (path, ctx) => { assert.equal(ctx, context); return ok(`/session/${path}`); },
    openBinaryReader(path) {
      opens.push(path);
      const bytes = path.endsWith("winner.wav") ? audio : pcmToWav(Buffer.alloc(28800));
      return ok({ info: () => ok({ size: bytes.length }), read: () => ok(new Uint8Array(bytes)), close: () => closes.push(path) });
    },
  };
  const media = createDurableMedia({ env: {}, archiveAudio: assert.fail, playback: { play: assert.fail } });
  const tool = media.extension.tools.find((t) => t.name === "audio_describe");
  const prompt = "Does A or B hit harder?";
  const result = await tool.execute({ paths: ["@winner.wav", "baseline.wav"], offset: 0.1, limit: 0.75, prompt },
    { env, models: { getModel: find, completeSimple: listener(requests) }, agent: assert.fail }, context);
  assert.deepEqual(opens, ["/session/winner.wav", "/session/baseline.wav"]);
  assert.deepEqual(closes, opens);
  assert.deepEqual(result, { content: [answer] });
  assert.equal(requests.length, 1);
  const parts = requests[0];
  assert.deepEqual(parts.map((p) => p.type), ["input_text", "input_text", "input_audio", "input_text", "input_audio"]);
  assert.deepEqual(parts.filter((p) => p.text).map((p) => p.text), [prompt, "Clip A (0.75s):", "Clip B (0.5s):"]);
  for (const [index, ms] of [[2, 750], [4, 500]]) {
    assert.match(parts[index].audio_url, /^data:audio\/ogg;base64,/);
    assert.equal(await audioDurationMs(Buffer.from(parts[index].audio_url.split(",")[1], "base64"), 0), ms);
  }
});

test("standalone audio_describe uses the default listening prompt without a reel or a current audio model", needsEncoder, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "audio-describe-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "first.wav"), audio);
  const requests = [];
  let tool;
  createAudioReelExtension({ env: {}, spawnImpl: assert.fail, archive: assert.fail })({
    registerTool(t) { if (t.name === "audio_describe") tool = t; }, on() {}, registerCommand() {}, appendEntry: assert.fail,
  });
  const ctx = { cwd, model: { api: "anthropic-messages" }, modelRegistry: { find, complete: listener(requests) } };
  assert.deepEqual(await tool.execute("c", { paths: ["first.wav"] }, null, null, ctx), { content: [answer] });
  assert.match(requests[0][0].text, /Describe what you hear/);
  assert.equal(requests[0].length, 3);
  await assert.rejects(tool.execute("c", { paths: ["first.wav", "missing.wav"] }, null, null, ctx), /Clip B:/);
  assert.equal(requests.length, 1, "never judge a partial comparison");
});

test("invalid parameters, an unavailable model, audio opt-out or cancellation fail before any reads", async () => {
  const deps = { read: assert.fail, registry: { find, complete: assert.fail } };
  const args = { paths: ["song.flac"] };
  for (const patch of [{ paths: [] }, { paths: Array(9).fill("a.wav") }, { paths: ["a.txt"] }, { offset: -1 }, { limit: 0 }, { prompt: "a".repeat(4097) }]) {
    await assert.rejects(describeAudio({ ...args, ...patch }, deps), /Provide|Use/);
  }
  await assert.rejects(describeAudio(args, { ...deps, audioModels: [] }), /requires/);
  await assert.rejects(describeAudio(args, { ...deps, registry: { find: () => undefined } }), /requires/);
  await assert.rejects(describeAudio(args, { ...deps, signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("the session reader closes oversized, changed or short snapshots and never falls back to the host", async () => {
  for (const size of [0, 64 * 1024 ** 2 + 1, 16, 20]) {
    let closed = false, at = 0;
    const env = { absolutePath: ok, openBinaryReader: () => ok({
      info: () => ok({ size, mtimeMs: at++ }), read: () => ok(Buffer.alloc(16)), close: () => { closed = true; },
    }) };
    await assert.rejects(readSessionAudio("a.wav", env, {}), /64 MiB|changed/);
    assert.equal(closed, true);
  }
  await assert.rejects(readSessionAudio("a.wav", { absolutePath: () => ({ ok: false }), openBinaryReader: assert.fail }, {}), /session/);
});

test("no guessed answer if the host skips audio injection, no provider request echoed on failure", needsEncoder, async () => {
  const ask = (complete) => describeAudio({ paths: ["sound.wav"] }, { read: () => audio, registry: { find, complete } });
  await assert.rejects(ask(() => ({ stopReason: "stop", content: [answer] })), /Could not complete/);
  await assert.rejects(ask(() => { throw new Error("private request body"); }), /^Error: Listening request failed\. Check access to github-copilot\/gpt-6\.3-astra\.$/);
  await assert.rejects(describeAudio({ paths: ["sound.wav"], offset: 20 }, { read: () => audio, registry: { find, complete: assert.fail } }), /Clip A:/);
});
