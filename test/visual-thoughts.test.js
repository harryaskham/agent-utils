// Visual thoughts: images of the agent's work crossfading behind the screen.
import test from "node:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { createHash } from "node:crypto";

import { DEFAULTS, parseSettingChange, resolveVisualThoughtsConfig } from "../extensions/lib/visual-thoughts/config.js";
import { createVisualThoughtsEngine } from "../extensions/lib/visual-thoughts/engine.js";
import { ImageRateLimitError, createImageProvider, maiDimensions, retryAfterMs } from "../extensions/lib/visual-thoughts/image-provider.js";
import { buildImagePromptRequest, createDigest, normalizeImagePrompt, toolCallDigest } from "../extensions/lib/visual-thoughts/prompter.js";
import { decodeImage, encodeBackdropPng, prepareBackdrop } from "../extensions/lib/visual-thoughts/raster.js";
import { EFFECTS, createTransitionRenderer, planTransition } from "../extensions/lib/visual-thoughts/effects.js";
import { createRenderCore, holdSize, transitionSize } from "../extensions/lib/visual-thoughts/render-core.js";
import { createRenderer } from "../extensions/lib/visual-thoughts/renderer.js";
import { createRotation } from "../extensions/lib/visual-thoughts/rotation.js";
import { createImageStore } from "../extensions/lib/visual-thoughts/store.js";
import { BACKDROP_Z, CANVAS_BLEND_Z, createTuiBackdropSurface } from "../extensions/lib/visual-thoughts/tui-surface.js";
import { parseKittyGraphicsCommands } from "../extensions/kitty-graphics.js";

/** A solid-colour opaque image as PNG bytes. */
function solidPng(width, height, [r, g, b]) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255; }
  return encodeBackdropPng({ width, height, rgba });
}

const pixel = (raster, x, y) => [...raster.rgba.subarray((y * raster.width + x) * 4, (y * raster.width + x) * 4 + 4)];

test("raster: PNG round trip, fit, feathered edges and opacity", () => {
  const png = solidPng(64, 32, [200, 100, 50]);
  const decoded = decodeImage(png);
  assert.equal(decoded.width, 64);
  assert.deepEqual([...decoded.rgba.subarray(0, 4)], [200, 100, 50, 255]);

  // Cover fills the raster; the centre has the opacity's alpha, the edge fades out.
  const cover = prepareBackdrop(decoded, { width: 40, height: 40, fit: "cover", feather: 0.2, opacity: 0.5 });
  assert.deepEqual(pixel(cover, 20, 20), [200, 100, 50, 127]);
  assert.ok(pixel(cover, 0, 20)[3] < 10, "the left edge is feathered");
  assert.ok(pixel(cover, 3, 20)[3] < pixel(cover, 6, 20)[3], "the fade rises inwards");

  // Contain letterboxes a wide image: the top rows are empty.
  const contain = prepareBackdrop(decoded, { width: 40, height: 40, fit: "contain", feather: 0, opacity: 1 });
  assert.equal(pixel(contain, 20, 2)[3], 0);
  assert.deepEqual(pixel(contain, 20, 20), [200, 100, 50, 255]);

  // Stretch with no feather fills every pixel.
  const stretch = prepareBackdrop(decoded, { width: 10, height: 30, fit: "stretch", feather: 0, opacity: 1 });
  assert.equal(pixel(stretch, 0, 0)[3], 255);

  // Hold images: the screen's shape, no more pixels than the screen or the source's visible part.
  assert.deepEqual(holdSize({ width: 1536, height: 1024 }, { width: 3000, height: 2000 }), { width: 1536, height: 1024 });
  assert.deepEqual(holdSize({ width: 1536, height: 1024 }, { width: 900, height: 1000 }), { width: 900, height: 1000 });
  const portrait = holdSize({ width: 1536, height: 1024 }, { width: 2700, height: 3000 });
  assert.equal(portrait.width, 922, "cover shows 922 source columns of a 1536×1024 image on a 0.9 aspect screen");
  const small = transitionSize({ width: 2700, height: 3000 }, 400_000);
  assert.ok(small.width * small.height <= 400_000 && Math.abs(small.width / small.height - 0.9) < 0.01);
});

test("effects: every transition starts at the old image, ends at the new, and is deterministic", () => {
  const red = prepareBackdrop(decodeImage(solidPng(24, 16, [255, 0, 0])), { width: 24, height: 16, fit: "stretch", feather: 0, opacity: 1 });
  const blue = prepareBackdrop(decodeImage(solidPng(24, 16, [0, 0, 255])), { width: 24, height: 16, fit: "stretch", feather: 0, opacity: 1 });
  for (const effect of EFFECTS) {
    const plan = planTransition({ width: 24, height: 16, effect, seed: 5 });
    assert.equal(plan.effect, effect);
    const renderer = createTransitionRenderer(plan, red, blue);
    const start = renderer.frame(0);
    const end = renderer.frame(1);
    const mid = renderer.frame(0.5);
    assert.deepEqual([...start.subarray(4 * 50, 4 * 50 + 4)], [255, 0, 0, 255], `${effect} starts at the old image`);
    assert.deepEqual([...end.subarray(4 * 50, 4 * 50 + 4)], [0, 0, 255, 255], `${effect} ends at the new one`);
    assert.ok([...mid].some((v, i) => i % 4 === 2 && v > 0) && [...mid].some((v, i) => i % 4 === 0 && v > 0), `${effect} shows both midway`);
    assert.deepEqual(createTransitionRenderer(planTransition({ width: 24, height: 16, effect, seed: 5 }), red, blue).frame(0.37), renderer.frame(0.37), `${effect} is deterministic`);
  }
  // From nothing: fades in from transparent.
  const fade = createTransitionRenderer(planTransition({ width: 24, height: 16, effect: "fade" }), null, blue);
  assert.equal(fade.frame(0)[3], 0);
  assert.deepEqual([...fade.frame(0.5).subarray(0, 4)], [0, 0, 255, 127]);
  // Random never picks the plain fade.
  const picks = new Set(Array.from({ length: 40 }, (_, seed) => planTransition({ width: 8, height: 8, seed }).effect));
  assert.ok(!picks.has("fade") && picks.size >= 4);
});

test("render core: images prepared at the screen's size, frames encoded for the terminal", () => {
  const dir = mkdtempSync(join(tmpdir(), "vt-core-"));
  try {
    for (const transport of ["stream", "file"]) {
      const core = createRenderCore({ dir, transport, pid: 7 });
      assert.match(core.handle({ type: "add", id: "a", png: solidPng(64, 32, [9, 9, 9]), ref: 1 }).error, /no display area/);
      core.handle({ type: "configure", area: { width: 200, height: 100 }, txPixels: 5_000, fit: "cover", feather: 0, opacity: 0.5 });
      const added = core.handle({ type: "add", id: "a", png: solidPng(64, 32, [9, 9, 9]), ref: 2 });
      assert.equal(added.ref, 2);
      assert.deepEqual([added.payload.width, added.payload.height], [64, 32], "no more than the source");
      const bytes = (payload) => (payload.medium === "t" ? readFileSync(payload.path) : inflateSync(Buffer.from(payload.data, "base64")));
      const hold = bytes(added.payload);
      assert.equal(hold.length, 64 * 32 * 4);
      assert.deepEqual([...hold.subarray(0, 4)], [9, 9, 9, 127], "opacity in the alpha");
      if (transport === "file") {
        assert.equal(added.payload.medium, "t");
        assert.match(added.payload.path, /tty-graphics-protocol-vt-7-\d+\.rgba$/);
        assert.equal(statSync(added.payload.path).mode & 0o777, 0o600);
      } else assert.equal(added.payload.compressed, true);
      core.handle({ type: "add", id: "b", png: solidPng(64, 32, [200, 9, 9]) });
      const begun = core.handle({ type: "begin", seq: 1, from: "a", to: "b", effect: "wave", seed: 1 });
      assert.equal(begun.effect, "wave");
      assert.ok(begun.width * begun.height <= 5_000);
      const frame = core.handle({ type: "frame", seq: 1, k: 1, t: 0.5 });
      assert.equal(bytes(frame.payload).length, begun.width * begun.height * 4);
      assert.ok(frame.ms >= 0);
      assert.equal(core.handle({ type: "frame", seq: 2, k: 1, t: 0.5 }).stale, true, "another transition's frame");
      core.handle({ type: "end", seq: 1 });
      assert.equal(core.handle({ type: "frame", seq: 1, k: 2, t: 0.6 }).stale, true);
      assert.match(core.handle({ type: "hold", id: "missing" }).error, /no image missing/);
      assert.match(core.handle({ type: "bogus" }).error, /unknown message/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderer: the same answers from a worker thread and in this thread", async () => {
  for (const useWorker of [true, false]) {
    const renderer = createRenderer({ transport: "stream", useWorker });
    try {
      assert.equal(renderer.threaded, useWorker);
      await renderer.configure({ area: { width: 120, height: 80 }, txPixels: 4_000, fit: "contain", feather: 0.1, opacity: 1 });
      const png = solidPng(30, 20, [1, 2, 3]);
      const added = await renderer.add("x", png);
      assert.equal(png.length > 0, true, "the caller's buffer is not consumed");
      assert.equal(added.payload.width, 30);
      await renderer.begin({ seq: 3, from: null, to: "x", effect: "ripple", seed: 2 });
      const frame = await renderer.frame(3, 1, 0.25);
      assert.equal(frame.k, 1);
      await assert.rejects(renderer.hold("nope"), /no image nope/);
    } finally {
      renderer.close();
    }
  }
});

test("rotation: fades in, holds, cycles the newest batch, and shows a new image after minShow", () => {
  const r = createRotation({ holdMs: 1000, fadeMs: 100, minShowMs: 300, minSet: 2, maxImages: 4 });
  assert.equal(r.tick(0), null);
  assert.equal(r.wakeIn(0), Infinity);
  r.newBatch();
  assert.deepEqual(r.add({ id: "a" }, 0), { from: null, to: "a", t: 0 });
  assert.deepEqual(r.tick(50), { from: null, to: "a", t: 0.5 });
  assert.deepEqual(r.tick(100), { id: "a" });
  // A new image waits for minShow, then fades from the current one.
  r.add({ id: "b" }, 200);
  assert.deepEqual(r.tick(200), { id: "a" });
  assert.equal(r.wakeIn(200), 200);
  assert.deepEqual(r.tick(400), { from: "a", to: "b", t: 0 });
  assert.deepEqual(r.tick(500), { id: "b" });
  // Holding: after holdMs the cycle moves on (a, b alternate).
  assert.deepEqual(r.tick(1400), { id: "b" }, "held for holdMs from when it was fully shown");
  assert.deepEqual(r.tick(1500), { from: "b", to: "a", t: 0 });
  assert.deepEqual(r.tick(1600), { id: "a" });

  // A new run's first image takes over; the cycle keeps minSet with the latest older image.
  r.newBatch();
  r.add({ id: "c" }, 1700);
  assert.deepEqual(r.tick(1800), { id: "a" }, "a waits out minShow");
  assert.deepEqual(r.tick(1900), { from: "a", to: "c", t: 0 });
  r.tick(2000);
  assert.deepEqual(r.status().cycle, ["b", "c"]);
  r.add({ id: "d" }, 2100);
  r.tick(2300); r.tick(2400);
  assert.deepEqual(r.status().cycle, ["c", "d"], "the new batch alone once it has minSet images");
  // maxImages drops the oldest.
  r.add({ id: "e" }, 2500);
  assert.deepEqual(r.ids(), ["b", "c", "d", "e"]);
  r.add({ id: "f" }, 2600);
  assert.deepEqual(r.ids(), ["c", "d", "e", "f"]);
});

test("rotation: skip goes to the next image, and removal of the shown one recovers", () => {
  const r = createRotation({ holdMs: 10_000, fadeMs: 0, minShowMs: 0, minSet: 3 });
  r.add({ id: "a" }, 0); r.tick(0);
  r.add({ id: "b" }, 1); r.tick(1);
  assert.deepEqual(r.tick(2), { id: "b" });
  r.skip(3);
  assert.deepEqual(r.tick(3), { id: "a" });
  r.remove("a");
  assert.deepEqual(r.tick(4), { id: "b" });
});

test("digest and prompts: bounded, labelled, redacted; replies normalized", () => {
  const digest = createDigest({ maxChars: 200 });
  digest.add("thinking", "Planning the ");
  digest.add("thinking", "migration.");
  digest.add("tool", toolCallDigest("bash", { command: "curl -H 'Authorization: Bearer abcdefghijklmnop' x", token: "s3cret" }));
  digest.add("text", "x".repeat(300));
  const snapshot = digest.snapshot(1_000);
  assert.match(snapshot, /\[reply\] x+$/);
  assert.ok(snapshot.length < 260, "bounded by maxChars");
  assert.equal(digest.pending > 300, true);
  digest.mark();
  assert.equal(digest.pending, 0);
  const tool = toolCallDigest("bash", { command: "curl -H 'Authorization: Bearer abcdefghijklmnop' x", token: "s3cret" });
  assert.doesNotMatch(tool, /abcdefghijklmnop|s3cret/);

  // The task stays however much output follows it.
  const tasked = createDigest({ maxChars: 100 });
  tasked.add("user", "fix the flaky login test");
  tasked.add("text", "y".repeat(500));
  assert.equal(tasked.task, "fix the flaky login test");
  assert.match(buildImagePromptRequest({ digest: tasked.snapshot(), task: tasked.task }).messages[0].content[0].text, /task the agent was given[\s\S]*fix the flaky login test/);
  const request = buildImagePromptRequest({ digest: "[reply] done", recentPrompts: ["a lighthouse", "a forest"], style: "ink wash" });
  assert.match(request.systemPrompt, /Never depict readable text/);
  const text = request.messages[0].content[0].text;
  assert.match(text, /House style to keep to: ink wash/);
  assert.match(text, /- a lighthouse/);
  assert.match(text, /<<<\n\[reply\] done\n>>>/);

  assert.equal(normalizeImagePrompt('Prompt: "A quiet harbour at dusk"'), "A quiet harbour at dusk");
  assert.equal(normalizeImagePrompt("A quiet harbour", { style: "ink wash" }), "A quiet harbour. ink wash");
  assert.equal(normalizeImagePrompt("  "), "");
  assert.ok(normalizeImagePrompt("word ".repeat(400)).length <= 600);
});

test("config: defaults, settings, environment, incognito and runtime changes", () => {
  const base = resolveVisualThoughtsConfig({}, {});
  assert.equal(base.enabled, false);
  assert.equal(base.imageModel, DEFAULTS.imageModel);
  const set = resolveVisualThoughtsConfig({ agentUtils: { visualThoughts: { enabled: true, opacity: 2, fit: "contain", provider: "mai", bogus: 1 } } }, { PI_VISUAL_THOUGHTS_PROMPT_MODEL: "github-copilot/gpt-5.4-nano" });
  assert.equal(set.enabled, true);
  assert.equal(set.opacity, 1, "clamped");
  assert.equal(set.fit, "contain");
  assert.equal(set.size, "1344x768", "MAI's landscape minimum");
  assert.equal(set.imageModel, "MAI-Image-2.7-Flash", "the live MAI deployment (2.5-Flash was removed)");
  assert.equal(set.promptModel, "github-copilot/gpt-5.4-nano");
  assert.equal(resolveVisualThoughtsConfig({ agentUtils: { visualThoughts: { enabled: true } } }, { PI_INCOGNITO: "1" }).enabled, false);
  assert.deepEqual(parseSettingChange("hold", "20"), { key: "holdMs", value: 20_000 });
  assert.deepEqual(parseSettingChange("opacity", "0.4"), { key: "opacity", value: 0.4 });
  assert.deepEqual(parseSettingChange("fit", "stretch"), { key: "fit", value: "stretch" });
  assert.match(parseSettingChange("fit", "zoom").error, /invalid/);
  assert.match(parseSettingChange("enabled", "1").error, /unknown/);
});

test("image provider: LiteLLM and MAI requests, image data, and rate limits", async () => {
  const png = solidPng(4, 4, [1, 2, 3]);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/limited")) return new Response("{}", { status: 429 });
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }), { status: 200 });
  };
  const litellm = createImageProvider({ provider: "litellm", imageModel: "gpt-image-2.5-flare", size: "1536x1024", quality: "low", apiKeyEnv: "KEY" }, { fetchImpl, env: { LITELLM_BASE_URL: "http://proxy:4000/v1", KEY: "k" } });
  const result = await litellm.generate("a harbour");
  assert.deepEqual(result.png, png);
  assert.equal(calls[0].url, "http://proxy:4000/v1/images/generations");
  assert.equal(calls[0].init.headers.Authorization, "Bearer k");
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: "gpt-image-2.5-flare", prompt: "a harbour", n: 1, size: "1536x1024", quality: "low" });

  const mai = createImageProvider({ provider: "mai", size: "1344x768", maiEndpoint: "https://mai.example/" }, {
    fetchImpl, env: {}, tokenBroker: { getToken: async (options) => { assert.equal(options.resource, "https://cognitiveservices.azure.com/"); return "tok"; } },
  });
  await mai.generate("a harbour");
  assert.equal(calls[1].url, "https://mai.example/mai/images/generations");
  assert.equal(calls[1].init.headers.Authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[1].init.body), { model: "MAI-Image-2.7-Flash", prompt: "a harbour", n: 1, width: 1344, height: 768 });
  assert.deepEqual(maiDimensions("512x512"), { width: 768, height: 768 });
  assert.deepEqual(maiDimensions("1024x576"), { width: 1360, height: 768 });

  const limited = createImageProvider({ provider: "mai", maiEndpoint: "https://x/limited" }, { fetchImpl: async () => new Response("{\"error\":{\"message\":\"slow down\"}}", { status: 429, headers: { "x-ratelimit-reset-requests": "42" } }), env: {}, tokenBroker: { getToken: async () => "t" } });
  await assert.rejects(limited.generate("p"), (error) => error instanceof ImageRateLimitError && error.retryAfterMs === 42_000 && /slow down/.test(error.message));
  assert.equal(retryAfterMs({ "retry-after": "3" }), 3_000);
  assert.equal(retryAfterMs({}), 60_000);
});

/** A manual clock with timers the test advances. */
function fakeTime() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await settle();
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
      await settle();
    },
  };
}

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** A surface that records what it shows (the shape tui-surface.js and pi-client provide). */
function fakeSurface({ size: initial = { cols: 40, rows: 12, cellWidthPx: 10, cellHeightPx: 20 } } = {}) {
  const keys = new Set();
  const log = [];
  let shown = null;
  let size = initial;
  return {
    log,
    resize(next) { size = next; },
    size: () => size,
    transport: () => "stream",
    has: (key) => keys.has(key),
    upload(key, payload) { keys.add(key); log.push(`upload ${key} ${payload.width}x${payload.height}`); },
    show(key) { if (key !== null && !keys.has(key)) return false; shown = key; log.push(`show ${key}`); return true; },
    get shown() { return shown; },
    drop(key) { keys.delete(key); if (shown === key) shown = null; log.push(`drop ${key}`); },
    clear() { keys.clear(); shown = null; log.push("clear"); },
    lose() { keys.clear(); shown = null; },
  };
}

/** The renderer, answering at once (frames are tiny payloads). */
function fakeRenderer() {
  const calls = [];
  const payload = (width, height) => ({ medium: "d", data: "", compressed: true, width, height });
  return {
    calls,
    create: () => ({
      threaded: false,
      transport: "stream",
      configure: async (options) => { calls.push(`configure ${options.area.width}x${options.area.height}`); return {}; },
      add: async (id) => { calls.push(`add ${id}`); return { id, payload: payload(400, 240) }; },
      hold: async (id) => { calls.push(`hold ${id}`); return { id, payload: payload(400, 240) }; },
      drop: async (id) => { calls.push(`drop ${id}`); return { id }; },
      begin: async ({ seq, effect }) => { calls.push(`begin ${seq}`); return { seq, effect: effect === "random" ? "wave" : effect, width: 100, height: 60 }; },
      frame: async (seq, k) => ({ seq, k, payload: payload(100, 60), ms: 1 }),
      end: async (seq) => { calls.push(`end ${seq}`); return { seq }; },
      close() { calls.push("close"); },
    }),
  };
}

function engineHarness(overrides = {}) {
  const time = fakeTime();
  const config = { ...DEFAULTS, minIntervalMs: 1_000, firstChars: 10, minChars: 50, maxPerRun: 3, holdMs: 5_000, fadeMs: 100, fps: 50, minShowMs: 0, ...overrides };
  const prompts = [];
  const surface = fakeSurface();
  const renderer = fakeRenderer();
  let painted = 0;
  const engine = createVisualThoughtsEngine({
    config,
    now: time.now,
    timers: time.timers,
    surface,
    createRenderer: renderer.create,
    promptTurn: async (request) => { prompts.push(request.messages[0].content[0].text); return `scene ${prompts.length}`; },
    provider: { describe: () => "fake", generate: async () => ({ png: solidPng(16, 9, [painted++ * 40, 0, 0]), model: "fake", ms: 5 }) },
    warn: (message) => { throw new Error(`unexpected warning: ${message}`); },
  });
  return { engine, time, config, prompts, surface, renderer, painted: () => painted };
}

test("engine: paints from a run's output past the thresholds, spaced by the interval, capped per run", async () => {
  const h = engineHarness();
  h.engine.setEnabled(true);
  h.engine.output("text", "ignored before a run");
  await settle();
  assert.equal(h.prompts.length, 0, "only during runs");
  h.engine.runStart();
  h.engine.output("user", "make it fast");
  await settle();
  assert.equal(h.prompts.length, 1, "the first image needs only firstChars");
  assert.match(h.prompts[0], /\[prompt\] make it fast/);
  await h.time.advance(0);
  assert.equal(h.painted(), 1);
  // More output, but the interval holds the next one back until it passes.
  h.engine.output("text", "y".repeat(60));
  await settle();
  assert.equal(h.prompts.length, 1);
  await h.time.advance(1_000);
  assert.equal(h.prompts.length, 2);
  assert.match(h.prompts[1], /Recent prompts[\s\S]*scene 1/);
  // The per-run cap.
  for (let i = 0; i < 5; i += 1) { h.engine.output("text", "z".repeat(60)); await h.time.advance(1_000); }
  assert.equal(h.prompts.length, 3);
  h.engine.runEnd();
  assert.equal(h.engine.status().images, 3);
  h.engine.dispose();
  assert.ok(h.renderer.calls.includes("close"));
});

test("engine: holds upload once and show; transitions play renderer frames, then the next hold", async () => {
  const h = engineHarness({ fadeMs: 200, fps: 50 });
  h.engine.setEnabled(true);
  h.engine.runStart();
  h.engine.output("user", "first painting please");
  await h.time.advance(0);
  // Prepared and uploaded before it joins the rotation; then a fade in from nothing.
  assert.deepEqual(h.renderer.calls.slice(0, 2), ["configure 400x240", h.renderer.calls[1]]);
  assert.match(h.renderer.calls[1], /^add vt-/);
  await h.time.advance(300);
  const id = h.engine.status().current;
  assert.ok(id);
  assert.equal(h.surface.shown, `hold:${id}:1`, "the hold image once the fade-in ends");
  const frames = h.surface.log.filter((line) => /^show tx:/.test(line)).length;
  assert.ok(frames >= 5 && frames <= 11, `about fadeMs × fps frames (${frames})`);
  assert.ok(h.surface.log.some((line) => line.startsWith("upload tx:0 100x60")));
  // A second image: crossfade from the first.
  h.engine.output("text", "q".repeat(60));
  await h.time.advance(1_000);
  await h.time.advance(300);
  const second = h.engine.status().current;
  assert.notEqual(second, id);
  assert.equal(h.surface.shown, `hold:${second}:1`);
  assert.equal(h.renderer.calls.filter((c) => c.startsWith("begin")).length, 2);
  assert.ok(h.renderer.calls.filter((c) => c.startsWith("end")).length >= 1);
  // The terminal freed everything: the shown hold uploads again.
  h.surface.lose();
  h.engine.lost();
  await h.time.advance(50);
  assert.equal(h.surface.shown, `hold:${second}:1`);
  assert.ok(h.renderer.calls.includes(`hold ${second}`));
  // A new size: the old hold stays up until the one made for the new size replaces it.
  h.surface.resize({ cols: 20, rows: 12, cellWidthPx: 10, cellHeightPx: 20 });
  h.engine.resized();
  assert.equal(h.surface.shown, `hold:${second}:1`, "nothing blank meanwhile");
  await h.time.advance(20);
  assert.equal(h.surface.shown, `hold:${second}:2`);
  assert.equal(h.surface.has(`hold:${second}:1`), false, "the old size's hold is freed");
  assert.ok(h.renderer.calls.includes("configure 200x240"));
  // Paused (an unfocused pane): no cycling, but a resize still remakes the shown hold.
  h.engine.pause(true);
  const before = h.engine.status().current;
  await h.time.advance(20_000);
  assert.equal(h.engine.status().current, before, "the cycle holds still");
  h.surface.resize({ cols: 30, rows: 12, cellWidthPx: 10, cellHeightPx: 20 });
  h.engine.resized();
  await h.time.advance(20);
  assert.equal(h.surface.shown, `hold:${before}:3`);
  h.engine.pause(false);
  // Off: nothing shown.
  h.engine.setEnabled(false);
  assert.equal(h.surface.shown, null);
  h.engine.dispose();
});

test("engine: rate limits wait their reset; failures back off and are reported", async () => {
  const time = fakeTime();
  const warnings = [];
  let attempt = 0;
  const config = { ...DEFAULTS, minIntervalMs: 0, firstChars: 1, minChars: 1, maxPerRun: 10 };
  const engine = createVisualThoughtsEngine({
    config, now: time.now, timers: time.timers, createRenderer: fakeRenderer().create,
    promptTurn: async () => "scene",
    provider: { generate: async () => { attempt += 1; if (attempt === 1) throw new ImageRateLimitError("limited", 30_000); throw new Error("boom"); } },
    surface: fakeSurface(),
    warn: (message) => warnings.push(message),
  });
  engine.setEnabled(true);
  engine.runStart();
  engine.output("text", "a");
  await settle();
  assert.equal(attempt, 1);
  assert.equal(warnings.length, 0, "a rate limit is not a warning");
  engine.output("text", "b");
  await time.advance(29_000);
  assert.equal(attempt, 1, "waits for the reset");
  await time.advance(1_000);
  assert.equal(attempt, 2);
  assert.match(warnings[0], /boom/);
  assert.ok(engine.status().waitMs >= 14_000, "a failure backs off");
  engine.dispose();
});

test("engine: restored images show at once; turning off clears the surface", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vt-store-"));
  try {
    const store = createImageStore({ root: dir, sessionId: "s/1" });
    await store.save({ id: "vt-1", prompt: "a", model: "m", batch: 0, at: 1 }, solidPng(8, 8, [9, 9, 9]));
    await store.save({ id: "vt-2", prompt: "b", model: "m", batch: 0, at: 2 }, solidPng(8, 8, [7, 7, 7]));
    const records = await store.recent(5);
    assert.deepEqual(records.map((record) => record.id), ["vt-1", "vt-2"]);
    assert.ok(records[0].path.startsWith(join(dir, "s_1")));
    await store.prune(1);
    assert.deepEqual((await store.recent(5)).map((record) => record.id), ["vt-2"]);
    assert.equal(existsSync(join(dir, "s_1", "vt-1.png")), false);

    const h = engineHarness();
    h.engine.setEnabled(true);
    h.engine.restore(await store.recent(5));
    await h.time.advance(300);
    assert.equal(h.surface.shown, "hold:vt-2:1", "drawn from the stored file");
    assert.ok(h.renderer.calls.includes("add vt-2"));
    h.engine.setEnabled(false);
    assert.equal(h.surface.log.at(-1), "clear");
    h.engine.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Pi's terminal, recording what reaches the screen. */
function fakeTerminal() {
  const writes = [];
  class Terminal { write(data) { writes.push(String(data)); } }
  const terminal = new Terminal();
  terminal.columns = 80;
  terminal.rows = 24;
  return { terminal, writes };
}

const flushed = () => new Promise((resolve) => queueMicrotask(resolve));

test("TUI surface: keyed images placed over the screen in one update, put back after Pi clears them", async () => {
  const { terminal, writes } = fakeTerminal();
  const tui = { mode: "fullscreen", terminal };
  let resized = 0;
  const lost = [];
  const surface = createTuiBackdropSurface({ tui, env: {}, options: () => ({ layer: "over", transport: "stream" }), onResize: () => { resized += 1; }, onLost: (key) => lost.push(key), cellSize: () => ({ widthPx: 10, heightPx: 20 }), ids: [11, 22, 33] });
  assert.deepEqual(surface.size(), { cols: 80, rows: 24, cellWidthPx: 10, cellHeightPx: 20 });
  assert.equal(surface.transport(), "stream");
  surface.upload("hold:a", { medium: "d", data: "eJw=", compressed: true, width: 4, height: 2 });
  surface.show("hold:a");
  await flushed();
  assert.equal(writes.length, 1, "one write per turn");
  assert.match(writes[0], /^\x1b\[\?2026h\x1b7/);
  assert.match(writes[0], /\x1b8\x1b\[\?2026l$/);
  const first = parseKittyGraphicsCommands(writes[0]);
  assert.deepEqual(first.map((c) => c.control.a), ["t", "p"]);
  assert.deepEqual([first[0].control.f, first[0].control.s, first[0].control.v, first[0].control.o, first[0].control.i], ["32", "4", "2", "z", "11"]);
  assert.deepEqual([first[1].control.c, first[1].control.r, first[1].control.z], ["80", "24", String(BACKDROP_Z.over)]);
  // A frame as a file: t=t; shown in place of the hold, whose placement goes.
  surface.upload("tx:0", { medium: "t", path: "/tmp/tty-graphics-protocol-vt-1-1.rgba", width: 4, height: 2 });
  surface.show("tx:0");
  await flushed();
  const second = parseKittyGraphicsCommands(writes[1]);
  assert.deepEqual(second.map((c) => `${c.control.a}${c.control.i}`), ["t22", "d11", "p22"]);
  assert.equal(second[0].control.t, "t");
  assert.equal(Buffer.from(second[0].payloadBase64, "base64").toString(), "/tmp/tty-graphics-protocol-vt-1-1.rgba");
  assert.equal(second[1].control.d, "i", "the hold's data stays");
  assert.equal(surface.shown, "tx:0");
  assert.equal(surface.show("missing"), false);

  // Pi deleted every placement in a frame: the shown image goes back before the frame ends.
  terminal.write("\x1b[?2026h\x1b_Ga=d,d=a,q=2\x1b\\rows\x1b[?2026l");
  assert.match(writes.at(-1), /rows\x1b7\x1b\[1;1H\x1b_Ga=p,i=22,[^\x1b]*\x1b\\\x1b8\x1b\[\?2026l$/);
  // Pi freed the images at a new size: the surface forgets them and asks for them again.
  terminal.columns = 100;
  terminal.write("\x1b[?2026h\x1b_Ga=d,d=A,q=2\x1b\\\x1b[2J\x1b[?2026l");
  await flushed();
  assert.deepEqual(lost, ["tx:0"]);
  assert.equal(resized, 1);
  assert.equal(surface.has("hold:a"), false);
  assert.equal(surface.shown, null);
  // Ordinary output passes through untouched.
  terminal.write("plain");
  assert.equal(writes.at(-1), "plain");
  // Drop frees; dispose frees what is left and unhooks.
  surface.upload("hold:b", { medium: "d", data: "", width: 1, height: 1 });
  surface.drop("hold:b");
  await flushed();
  assert.equal(parseKittyGraphicsCommands(writes.at(-1)).at(-1).control.d, "I");
  surface.upload("hold:c", { medium: "d", data: "", width: 1, height: 1 });
  await flushed();
  surface.dispose();
  assert.deepEqual(parseKittyGraphicsCommands(writes.at(-1)).map((c) => `${c.control.a}${c.control.d}`), ["dI"]);
  terminal.write("after");
  assert.equal(writes.at(-1), "after", "unhooked");
});

test("TUI surface: file transport when local; over cell backgrounds by default; nothing outside fullscreen", async () => {
  const { terminal, writes } = fakeTerminal();
  assert.equal(createTuiBackdropSurface({ tui: { mode: "fullscreen", terminal }, env: {}, options: () => ({ transport: "auto" }), ids: [1] }).transport(), "file");
  assert.equal(createTuiBackdropSurface({ tui: { mode: "fullscreen", terminal }, env: { SSH_CONNECTION: "x" }, options: () => ({ transport: "auto" }), ids: [1] }).transport(), "stream");
  const tmux = createTuiBackdropSurface({ tui: { mode: "fullscreen", terminal }, env: { TMUX: "/tmp/tmux" }, options: () => ({}), ids: [1, 2] });
  assert.equal(tmux.transport(), "stream");
  tmux.upload("k", { medium: "d", data: "", width: 1, height: 1 });
  tmux.show("k");
  await flushed();
  assert.match(writes.at(-1), /\x1bPtmux;/, "passthrough");
  assert.equal(parseKittyGraphicsCommands(writes.at(-1)).find((c) => c.control.a === "p").control.z, String(BACKDROP_Z.over), "above cell backgrounds, below text, by default");
  tmux.dispose();
  const under = createTuiBackdropSurface({ tui: { mode: "fullscreen", terminal }, env: {}, options: () => ({ layer: "under" }), ids: [1, 2] });
  under.upload("k", { medium: "d", data: "", width: 1, height: 1 });
  under.show("k");
  await flushed();
  assert.equal(parseKittyGraphicsCommands(writes.at(-1)).find((c) => c.control.a === "p").control.z, String(BACKDROP_Z.under), "layer under: below cell backgrounds");
  under.dispose();
  const herdr = createTuiBackdropSurface({ tui: { mode: "fullscreen", terminal }, env: { HERDR_ENV: "1" }, options: () => ({}), ids: [1, 2] });
  herdr.upload("k", { medium: "d", data: "", width: 1, height: 1 });
  herdr.show("k");
  await flushed();
  assert.equal(parseKittyGraphicsCommands(writes.at(-1)).find((c) => c.control.a === "p").control.z, String(BACKDROP_Z.over), "herdr paints every cell: over");
  herdr.dispose();
  const regular = createTuiBackdropSurface({ tui: { mode: "regular", terminal }, env: {}, options: () => ({}), ids: [1, 2] });
  assert.equal(regular.size(), null);
  regular.upload("k", { medium: "d", data: "", width: 1, height: 1 });
  assert.equal(regular.show("k"), false);
});

test("the encoded backdrop is a valid RGBA PNG", () => {
  const png = encodeBackdropPng({ width: 3, height: 2, rgba: new Uint8Array(24).fill(200) });
  assert.equal(png.readUInt32BE(0), 0x89504e47);
  const idat = png.indexOf("IDAT");
  const length = png.readUInt32BE(idat - 4);
  const raw = inflateSync(png.subarray(idat + 4, idat + 4 + length));
  assert.equal(raw.length, 2 * (3 * 4 + 1));
});

/** pi-client's pane backdrop (ctx.ui.backdrop()), recording what it is asked. */
function fakeBackdrop(name) {
  const keys = new Set();
  const listeners = { resize: [], lost: [], close: [] };
  const backdrop = {
    name, log: [], shownKey: null, visible: true, area: "pane",
    size: () => (backdrop.visible ? { cols: 40, rows: backdrop.area === "transcript" ? 9 : 12, cellWidthPx: 10, cellHeightPx: 20 } : undefined),
    region(area) { backdrop.area = area; backdrop.log.push(`region ${area}`); },
    transport: () => "stream",
    has: (key) => keys.has(key),
    upload(key) { keys.add(key); backdrop.log.push(`upload ${key}`); },
    show(key, options) { if (key !== null && !keys.has(key)) return false; backdrop.shownKey = key; backdrop.log.push(`show ${key} ${options?.layer}`); return true; },
    get shown() { return backdrop.shownKey; },
    drop(key) { keys.delete(key); if (backdrop.shownKey === key) backdrop.shownKey = null; },
    clear() { keys.clear(); backdrop.shownKey = null; backdrop.log.push("clear"); },
    onResize(fn) { listeners.resize.push(fn); return () => {}; },
    onLost(fn) { listeners.lost.push(fn); return () => {}; },
    onClose(fn) { listeners.close.push(fn); return () => {}; },
    close() { for (const fn of listeners.close) fn(); },
  };
  return backdrop;
}

test("extension in pi-client: each pane paints its own session; prompts over the chat endpoint; panes hold still unfocused", async () => {
  const { createVisualThoughtsExtension } = await import("../extensions/lib/visual-thoughts-extension.js");
  const dir = mkdtempSync(join(tmpdir(), "vt-ext-"));
  const handlers = new Map();
  const commands = new Map();
  const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]), registerCommand: (name, def) => commands.set(name, def) };
  const requests = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    if (url.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: `scene for ${body.messages[1].content.length} chars` } }] }));
    return new Response(JSON.stringify({ data: [{ b64_json: solidPng(16, 9, [requests.length * 20, 40, 60]).toString("base64") }] }));
  };
  const extension = createVisualThoughtsExtension({
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minIntervalMs: 0, fadeMs: 0, budgetPerMinute: 60 } } },
    env: { PI_VISUAL_THOUGHTS_DIR: dir, LITELLM_BASE_URL: "http://proxy:4000", LITELLM_MASTER_KEY: "k" },
    fetchImpl,
  });
  extension(pi);
  const left = fakeBackdrop("left");
  const right = fakeBackdrop("right");
  const notices = [];
  // pi-client's pinned ctx: its statuses are the pane's (statusScope "pane").
  const statuses = new Map(); // backdrop name → status text
  const ctxFor = (backdrop, sessionId) => {
    const ctx = {
      ui: { backdrop: () => backdrop, notify: (message) => notices.push(message), setStatus() {} },
      sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getBranch: () => [] },
    };
    const pinned = { ...ctx, ui: { ...ctx.ui, statusScope: "pane", setStatus: (key, text) => { if (text === undefined) statuses.delete(backdrop.name); else statuses.set(backdrop.name, text); } } };
    ctx.pinned = () => pinned;
    pinned.pinned = () => pinned;
    return ctx;
  };
  const emit = async (name, event, ctx) => { for (const fn of handlers.get(name) || []) await fn(event, ctx); };
  const waitFor = async (what, check) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 10)); } throw new Error(`timed out: ${what}`); };
  try {
    // The left pane's session runs: its prompt goes to the chat endpoint (no model registry here).
    const leftCtx = ctxFor(left, "s-left");
    await emit("session_start", {}, leftCtx);
    await emit("agent_start", {}, leftCtx);
    await emit("message_end", { message: { role: "user", content: [{ type: "text", text: "draw the harbour" }] } }, leftCtx);
    await waitFor("the left pane painting, said in its own footer", () => statuses.get("left") === "✧ painting" || statuses.get("left") === "✧ prompting");
    assert.equal(statuses.has("right"), false, "not in the other pane's");
    await waitFor("the left pane's image shown", () => left.log.some((line) => /^show hold:/.test(line)));
    const chat = requests.find((r) => r.url.endsWith("/chat/completions"));
    assert.equal(chat.url, "http://proxy:4000/v1/chat/completions");
    assert.equal(chat.body.model, "deepseek-v4-flash");
    assert.match(chat.body.messages[1].content, /\[prompt\] draw the harbour/);
    assert.ok(left.log.some((line) => line.endsWith(" over")), "shown above cell backgrounds, below text, by default");
    assert.equal(left.area, "transcript", "on the transcript only: the editor, its chips and the footer stay solid");

    // Focus moves to the right pane, another session: it gets its own engine; the left holds still.
    const rightCtx = ctxFor(right, "s-right");
    await emit("session_start", {}, rightCtx);
    await emit("agent_start", {}, rightCtx);
    await emit("message_end", { message: { role: "assistant", content: [{ type: "thinking", thinking: "the lighthouse beam sweeps" }, { type: "text", text: "Done." }] } }, rightCtx);
    await waitFor("the right pane's image shown", () => right.log.some((line) => /^show hold:/.test(line)));
    assert.match(requests.filter((r) => r.url.endsWith("/chat/completions")).at(-1).body.messages[1].content, /\[thinking\] the lighthouse beam sweeps/);

    // Settings and on/off are each pane's own: the right pane's opacity leaves the left's alone.
    await commands.get("thoughts").handler("opacity 0.9", rightCtx);
    assert.match(notices.at(-1), /opacity = 0\.9 \(this pane\)/);
    await commands.get("thoughts").handler("status", rightCtx);
    assert.match(notices.at(-1), /opacity 0\.9/);
    await commands.get("thoughts").handler("status", leftCtx);
    assert.match(notices.at(-1), /opacity 0\.3/);
    await commands.get("thoughts").handler("area screen", rightCtx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(right.area, "pane", "area screen: the whole pane");
    assert.equal(left.area, "transcript");

    // The right pane switches to another session: its old one's images go.
    await emit("session_start", {}, ctxFor(right, "s-other"));
    assert.ok(right.log.includes("clear"));
    // A closed pane's engine goes with it; /thoughts off clears the rest.
    left.close();
    await commands.get("thoughts").handler("off", rightCtx);
    assert.equal(right.shownKey, null);
    await emit("session_shutdown", {}, rightCtx);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI surface: the transcript only by default, following the editor as it grows", async () => {
  const { findScrollView } = await import("../extensions/lib/visual-thoughts/tui-surface.js");
  const writes = [];
  const terminal = { columns: 80, rows: 30, write(data) { writes.push(String(data)); } };
  const transcriptView = { viewportHeight: 24, isFollowingEnd: true, scrollTop: 0 };
  const tui = { mode: "fullscreen", terminal, layoutRoot: { entries: [{ component: transcriptView }, { component: { render: () => [] } }] } };
  assert.equal(findScrollView(tui), transcriptView);
  let resized = 0;
  const surface = createTuiBackdropSurface({ tui, env: {}, options: () => ({}), ids: [1, 2], onResize: () => { resized += 1; } });
  assert.equal(surface.size().rows, 24, "above the editor's dock");
  surface.upload("k", { medium: "d", data: "", width: 1, height: 1 });
  surface.show("k");
  await flushed();
  assert.equal(parseKittyGraphicsCommands(writes.at(-1)).find((c) => c.control.a === "p").control.r, "24");
  // The editor grows two lines: placed anew in Pi's next frame, and the engine told.
  transcriptView.viewportHeight = 22;
  terminal.write("\x1b[?2026hdraw\x1b[?2026l");
  await flushed();
  assert.equal(parseKittyGraphicsCommands(writes.at(-1)).find((c) => c.control.a === "p").control.r, "22");
  assert.equal(resized, 1);
  // area screen: the whole screen.
  const whole = createTuiBackdropSurface({ tui, env: {}, options: () => ({ area: "screen" }), ids: [3] });
  assert.equal(whole.size().rows, 30);
  surface.dispose();
  whole.dispose();
});

test("TUI surface: with pi-graphics' canvas on, the backdrop blends just above its background and returns after it clears", async () => {
  const CANVAS = Symbol.for("agent-utils.pi-graphics.canvas");
  const listeners = new Set();
  const canvas = { active: true, zBase: -1_000_000, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const previous = globalThis[CANVAS];
  globalThis[CANVAS] = canvas;
  try {
    const { terminal, writes } = fakeTerminal();
    const lost = [];
    const surface = createTuiBackdropSurface({ tui: { mode: "fullscreen", terminal }, env: {}, options: () => ({ layer: "over" }), onLost: (key) => lost.push(key), cellSize: () => ({ widthPx: 10, heightPx: 20 }), ids: [7, 8] });
    surface.upload("hold:a:1", { medium: "d", data: "", width: 1, height: 1 });
    surface.show("hold:a:1");
    await flushed();
    assert.equal(parseKittyGraphicsCommands(writes.at(-1)).find((c) => c.control.a === "p").control.z, String(-1_000_000 + CANVAS_BLEND_Z));
    // The canvas cleared the screen (its own write): the images are gone, the engine hears it.
    for (const listener of listeners) listener("cleared");
    await flushed();
    assert.deepEqual(lost, ["hold:a:1"]);
    assert.equal(surface.has("hold:a:1"), false);
    // Canvas off: the ordinary layer again.
    canvas.active = false;
    surface.upload("hold:a:2", { medium: "d", data: "", width: 1, height: 1 });
    surface.show("hold:a:2");
    await flushed();
    assert.equal(parseKittyGraphicsCommands(writes.at(-1)).find((c) => c.control.a === "p").control.z, String(BACKDROP_Z.over));
    surface.dispose();
    assert.equal(listeners.size, 0, "unsubscribed");
  } finally {
    globalThis[CANVAS] = previous;
  }
});

test("store: old sessions and an over-full store are pruned, the session in use spared", async () => {
  const { pruneStore } = await import("../extensions/lib/visual-thoughts/store.js");
  const { utimesSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "vt-prune-"));
  try {
    for (const [id, days] of [["old", 30], ["mid", 3], ["new", 0], ["mine", 40]]) {
      const store = createImageStore({ root: dir, sessionId: id });
      await store.save({ id: `${id}-1`, prompt: "p", model: "m", batch: 0, at: 1 }, Buffer.alloc(1000));
      const when = (Date.now() - days * 86_400_000) / 1000;
      for (const file of ["index.jsonl", `${id}-1.png`]) utimesSync(join(dir, id, file), when, when);
    }
    assert.deepEqual(await pruneStore(dir, { keep: "mine" }), { removed: 1 });
    assert.equal(existsSync(join(dir, "old")), false);
    assert.equal(existsSync(join(dir, "mine")), true, "in use");
    await pruneStore(dir, { maxBytes: 2_500, keep: "mine" });
    assert.equal(existsSync(join(dir, "mid")), false, "the least recent go first");
    assert.equal(existsSync(join(dir, "new")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** pi-daemon's module `ui` (session UI slots, 1.15), recording what a module asks of it. */
function fakeSlotsUi({ owner = "visual-thoughts", watchers, release = false } = {}) {
  const slots = new Map();
  const media = new Map();
  let n = 0;
  const ui = {
    calls: [],
    rateLimitNext: 0,
    async image(bytes, mimeType, options = {}) {
      ui.calls.push(`image ${mimeType} ${bytes.length}`);
      if (bytes.length > 2 * 1024 * 1024) throw Object.assign(new Error("too large"), { code: "limit" });
      n += 1;
      const ref = { uri: `ahp-session:/s1/content/m${n}`, mimeType, digest: `sha256:${n}`, ...(options.alt ? { alt: options.alt } : {}) };
      media.set(ref.uri, Buffer.from(bytes));
      return ref;
    },
    async set(name, value) {
      if (ui.rateLimitNext > 0) { ui.rateLimitNext -= 1; throw Object.assign(new Error("slow down"), { code: "rate_limited" }); }
      const prior = slots.get(name);
      if (prior && prior.owner !== owner) throw Object.assign(new Error("owned"), { code: "not_owner" });
      const rev = (prior?.rev ?? 0) + 1;
      slots.set(name, { ...value, owner, rev, updatedAt: "t" });
      ui.calls.push(`set ${name} ${value.images?.length}`);
      return { rev };
    },
    async clear(name) { slots.delete(name); ui.calls.push(`clear ${name}`); },
    async get(name) { return slots.get(name); },
  };
  // A host that can delete an image no slot lists (pi-daemon's ui.release, bd-8620a0).
  if (release) {
    ui.released = [];
    ui.release = async (image) => {
      const uri = typeof image === "string" ? image : image?.uri;
      for (const slot of slots.values()) if (slot.images?.some((ref) => ref.uri === uri)) throw Object.assign(new Error("a slot lists it"), { code: "invalid_argument" });
      media.delete(uri);
      ui.released.push(uri);
    };
  }
  // A host that counts the clients showing the session (the demand signal).
  if (watchers !== undefined) {
    ui.watcherCount = watchers;
    ui.watchers = async () => ui.watcherCount;
  }
  return { ui, slots, media };
}

function moduleInfo(ui, sessionId = "s1") {
  const values = new Map();
  const notices = [];
  return {
    notices,
    info: {
      sessionId, ui,
      state: { get: async (key) => values.get(key), set: async (key, value) => void values.set(key, value) },
      // The session's variables (pi-daemon: the profile's envFiles, then the session's own).
      env: { all: async () => ({ LITELLM_MASTER_KEY: "session-key" }) },
      notify: (text) => notices.push(text),
    },
  };
}

function paintingFetch(requests, { pngBytes = solidPng(32, 18, [10, 60, 90]) } = {}) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, headers: init.headers });
    if (url.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: `a calm harbour ${requests.length}` } }] }));
    return new Response(JSON.stringify({ data: [{ b64_json: pngBytes.toString("base64") }] }));
  };
}

test("pi-daemon module: paints the session's backdrop slot once, for every client", async () => {
  const { createVisualThoughtsModule, OWNER } = await import("../extensions/lib/durable-visual-thoughts.js");
  assert.equal(OWNER, "visual-thoughts");
  const requests = [];
  const { ui, slots } = fakeSlotsUi({ watchers: 0 });
  const module = createVisualThoughtsModule({
    env: { LITELLM_BASE_URL: "http://proxy:4000" },
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minChars: 600, minIntervalMs: 0, slotImages: 2, opacity: 0.4, budgetPerMinute: 60 } } },
    fetchImpl: paintingFetch(requests),
    log: () => {},
  });
  try {
    const { info, notices } = moduleInfo(ui);
    const run = module.commands.thoughts.run;
    // Nobody shows the session: it works, nothing paints; the slot is claimed (empty) at once.
    await module.observe({ type: "agent_start" }, info);
    await module.observe({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "paint the harbour" }] } }, info);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(requests.length, 0, "no painting while unwatched");
    assert.deepEqual(slots.get("backdrop")?.images, []);
    assert.match(await run("status", info), /off — paints while a client shows it; none does now/);
    // A client opens the session: painting starts at once, from the output so far.
    await module.observe({ type: "ui_watchers", count: 1 }, info);
    await module.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "the harbour at dusk" }] } }, info);
    for (let i = 0; i < 100 && !slots.get("backdrop").images.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const slot = slots.get("backdrop");
    assert.ok(slot, "the slot is set");
    assert.equal(slot.kind, "image-set");
    assert.equal(slot.owner, "visual-thoughts");
    assert.equal(slot.images.length, 1);
    assert.match(slot.images[0].alt, /a calm harbour/);
    assert.deepEqual(slot.hints, { placement: "backdrop", opacity: 0.4, fit: "cover", feather: 0.12, cycleMs: 18_000, transition: "crossfade" });
    // No model registry here: the prompt went to the chat endpoint; the image to the images API.
    assert.equal(requests[0].url, "http://proxy:4000/v1/chat/completions");
    // The key comes from the session's variables, not the worker's environment.
    assert.equal(requests[0].headers?.Authorization, "Bearer session-key");
    assert.equal(requests[1].headers?.Authorization, "Bearer session-key");
    // What the run said before anyone watched is painted at once.
    assert.match(requests[0].body.messages[1].content, /\[prompt\] paint the harbour/);
    assert.equal(requests[1].url, "http://proxy:4000/v1/images/generations");

    // More output: a second and third image; the slot keeps the newest slotImages (2), current newest.
    ui.rateLimitNext = 1; // the host's per-slot rate limit is waited out
    // Durable's shape: the committed entry's model messages.
    await module.observe({ type: "message_end", entry: { model: [{ role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(700) }] }] } }, info);
    for (let i = 0; i < 100 && slots.get("backdrop").images.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await module.observe({ type: "tool_execution_start", toolName: "bash", args: { command: "y".repeat(700) } }, info);
    for (let i = 0; i < 100 && slots.get("backdrop").rev < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(slots.get("backdrop").images.length, 2);
    assert.equal(slots.get("backdrop").current, 1);

    // /thoughts next moves everyone on; settings change the hints; off clears the slot for all.
    await run("next", info);
    assert.equal(slots.get("backdrop").current, 0);
    await run("opacity 0.2", info);
    assert.equal(slots.get("backdrop").hints.opacity, 0.2);
    assert.match(await run("status", info), /: on — painting while watched \(1 client\)[\s\S]*2 images in the backdrop slot[\s\S]*budget: 1 at a time, 60 a minute/);
    await run("off", info);
    assert.deepEqual(slots.get("backdrop").images, [], "off empties the slot but keeps it: clients do not paint locally");
    assert.match(notices.at(-1), /off/);
    // Persisted per session: a fresh worker keeps it off.
    const again = createVisualThoughtsModule({ env: {}, settings: { agentUtils: { visualThoughts: { enabled: true } } }, log: () => {} });
    assert.match(await again.commands.thoughts.run("status", info), /: off — off for this session/);
    again.dispose();
    // A host that cannot count clients: only sessions turned on paint.
    const blind = createVisualThoughtsModule({ env: {}, settings: { agentUtils: { visualThoughts: { enabled: true } } }, log: () => {} });
    const other = moduleInfo(fakeSlotsUi().ui, "s2");
    assert.match(await blind.commands.thoughts.run("status", other.info), /off — not painting: this pi-daemon cannot tell when a client shows the session; \/thoughts on paints it/);
    assert.match(await blind.commands.thoughts.run("on", other.info), /: on — on for this session/);
    blind.dispose();
  } finally {
    module.dispose();
  }
});

test("pi-daemon module: another module's slot is left alone; hosts without ui say so; big PNGs are scaled to fit", async () => {
  const { createVisualThoughtsModule, MAX_IMAGE_BYTES } = await import("../extensions/lib/durable-visual-thoughts.js");
  // Before pi-daemon 1.15 there is no `ui`: nothing paints, /thoughts says why.
  const quiet = createVisualThoughtsModule({ env: {}, settings: { agentUtils: { visualThoughts: { enabled: true } } }, log: () => {} });
  const bare = moduleInfo(undefined);
  assert.match(await quiet.commands.thoughts.run("status", bare.info), /needs 1\.15/);
  quiet.dispose();

  // Someone else's backdrop: blocked, never overwritten.
  const { ui, slots } = fakeSlotsUi({ owner: "other" });
  slots.set("backdrop", { kind: "image-set", images: [], owner: "other", rev: 1 });
  const module = createVisualThoughtsModule({ env: {}, settings: { agentUtils: { visualThoughts: { enabled: true } } }, log: () => {} });
  assert.match(await module.commands.thoughts.run("status", moduleInfo(ui).info), /off — the backdrop slot belongs to other/);
  module.dispose();

  // A painting over ui.image's 2 MiB limit is scaled down on the renderer thread first.
  const { createRenderer } = await import("../extensions/lib/visual-thoughts/renderer.js");
  const renderer = createRenderer({ transport: "stream", useWorker: false });
  try {
    const noisy = new Uint8Array(900 * 700 * 4);
    let seed = 0x9e3779b9;
    for (let i = 0; i < noisy.length; i += 1) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; noisy[i] = seed & 255; }
    const big = encodeBackdropPng({ width: 900, height: 700, rgba: noisy }, { level: 1 });
    assert.ok(big.length > 1_000_000);
    const reply = await renderer.fitPng(big, 1_000_000);
    assert.ok(reply.png.length <= 1_000_000 && reply.width < 900);
    assert.ok(MAX_IMAGE_BYTES < 2 * 1024 * 1024);
  } finally {
    renderer.close();
  }
});

test("engine slot mode: shows the session's slot (fetched images, its current, its hints), paints nothing", async () => {
  const fetched = [];
  const h = engineHarness({ fadeMs: 100 });
  const media = new Map([["u1", solidPng(8, 8, [1, 1, 1])], ["u2", solidPng(8, 8, [2, 2, 2])], ["u3", solidPng(8, 8, [3, 3, 3])]]);
  const engine = createVisualThoughtsEngine({
    config: h.config, now: h.time.now, timers: h.time.timers, surface: h.surface, createRenderer: h.renderer.create,
    promptTurn: async () => { throw new Error("no painting in slot mode"); },
    provider: { generate: async () => { throw new Error("no painting in slot mode"); } },
    fetchImage: async (uri) => { fetched.push(uri); return media.get(uri); },
  });
  engine.setEnabled(true);
  await engine.syncSlot({ kind: "image-set", rev: 1, images: [{ uri: "u1", digest: "sha256:aa" }, { uri: "u2", digest: "sha256:bb" }], current: 1, hints: { opacity: 0.5, cycleMs: 5_000 } });
  assert.equal(engine.slotMode, true);
  assert.deepEqual(fetched, ["u1", "u2"]);
  await h.time.advance(400);
  assert.match(h.surface.shown, /^hold:slot-sha256-bb:/, "the slot's current image");
  assert.ok(h.renderer.calls.some((call) => call === "configure 400x240"));
  // Output and runs do not paint here.
  engine.runStart();
  engine.output("text", "z".repeat(5_000));
  await h.time.advance(100);
  assert.equal(engine.status().generated, 0);
  // The slot moves on while the pane is unfocused (paused): u1 dropped, u3 added and current,
  // shown all the same; an older revision is ignored.
  engine.pause(true);
  await engine.syncSlot({ kind: "image-set", rev: 2, images: [{ uri: "u2", digest: "sha256:bb" }, { uri: "u3", digest: "sha256:cc" }], current: 1 });
  await engine.syncSlot({ kind: "image-set", rev: 1, images: [], current: 0 });
  await h.time.advance(400);
  assert.match(h.surface.shown, /^hold:slot-sha256-cc:/, "a new image comes in on an unfocused pane");
  assert.equal(engine.status().images, 2);
  await h.time.advance(20_000);
  assert.match(h.surface.shown, /^hold:slot-sha256-cc:/, "but it does not cycle");
  engine.pause(false);
  assert.ok(!h.surface.has("hold:slot-sha256-aa:1"));
  // Cleared (an empty slot): nothing shown.
  await engine.syncSlot({ kind: "image-set", images: [], current: 0 });
  await h.time.advance(200);
  assert.equal(engine.status().images, 0);
  engine.dispose();
});

test("extension in pi-client: a session its host paints is shown from the slot; /thoughts goes to the host", async () => {
  const { createVisualThoughtsExtension } = await import("../extensions/lib/visual-thoughts-extension.js");
  const dir = mkdtempSync(join(tmpdir(), "vt-host-"));
  const handlers = new Map();
  const commands = new Map();
  const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]), registerCommand: (name, def) => commands.set(name, def) };
  const requests = [];
  const extension = createVisualThoughtsExtension({
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 1, minIntervalMs: 0, fadeMs: 0 } } },
    env: { PI_VISUAL_THOUGHTS_DIR: dir, LITELLM_BASE_URL: "http://proxy:4000" },
    fetchImpl: paintingFetch(requests),
  });
  extension(pi);
  const backdrop = fakeBackdrop("pane");
  let watcher = null;
  const sent = [];
  const media = new Map([["ahp-session:/s/content/m1", solidPng(8, 8, [9, 9, 9])]]);
  const ctx = {
    ui: { backdrop: () => backdrop, notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => "s-hosted", getEntries: () => [], getBranch: () => [] },
    sessionMedia: async (uri) => ({ data: media.get(uri).toString("base64"), mimeType: "image/png" }),
    sendUserMessage: (text) => sent.push(text),
    chord: {
      call: async (method) => (method === "session.commands" ? { items: [{ name: "thoughts", kind: "extension" }, { name: "tts", kind: "extension" }] } : null),
      watchDocument: async (address, onValue) => { assert.deepEqual(address, { kind: "pi.ui", version: 1, scope: "session" }); watcher = onValue; return () => { watcher = null; }; },
    },
  };
  ctx.pinned = () => ctx;
  const emit = async (name, event) => { for (const fn of handlers.get(name) || []) await fn(event, ctx); };
  const waitFor = async (what, check) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 10)); } throw new Error(`timed out: ${what}`); };
  try {
    await emit("session_start", {});
    await waitFor("the slot followed", () => watcher);
    // The module claims the slot (empty) as soon as it meets the session.
    watcher({ rev: 1, slots: { backdrop: { kind: "image-set", owner: "visual-thoughts", rev: 1, images: [], current: 0, hints: {} } } });
    // The agent works: nothing paints here (the host does).
    await emit("agent_start", {});
    await emit("message_end", { message: { role: "user", content: [{ type: "text", text: "a harbour" }] } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(requests.length, 0, "no prompt or image requests from the client");
    // The host's slot arrives: shown.
    watcher({ rev: 2, slots: { backdrop: { kind: "image-set", owner: "visual-thoughts", rev: 2, images: [{ uri: "ahp-session:/s/content/m1", digest: "sha256:m1", alt: "harbour" }], current: 0, hints: {} } } });
    await waitFor("the slot's image shown", () => backdrop.log.some((line) => /^show hold:slot-sha256-m1:/.test(line)));
    // /thoughts on goes to the host's module; a display setting stays here.
    await commands.get("thoughts").handler("on", ctx);
    assert.deepEqual(sent, ["/thoughts on"]);
    await commands.get("thoughts").handler("effect ripple", ctx);
    assert.deepEqual(sent, ["/thoughts on"], "a local display setting is not forwarded");
    // No slot yet (the module has not met the session since its worker started): still the
    // host's to paint; the pane shows nothing and never paints the session itself.
    watcher(null);
    await emit("agent_start", {});
    await waitFor("the slot refollowed", () => watcher);
    watcher(null);
    await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "a lighthouse in fog ".repeat(40) }] } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(requests.length, 0, "no painting in the client");
    await emit("session_shutdown", {});
    assert.equal(watcher, null, "stopped following");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paint budget: one process-wide turn queue, a per-minute cap, and a shared pause when the provider struggles", async () => {
  const { createPaintBudget, isTransientPaintError } = await import("../extensions/lib/visual-thoughts/budget.js");
  const { ImageRateLimitError } = await import("../extensions/lib/visual-thoughts/image-provider.js");
  const time = fakeTime();
  const budget = createPaintBudget({ concurrent: 1, perMinute: 2, now: time.now, timers: time.timers });
  const got = [];
  const take = (name, signal) => budget.acquire(signal).then((release) => { got.push(name); return release; });
  const a = take("a");
  const b = take("b");
  const aborted = new AbortController();
  const c = take("c", aborted.signal).catch(() => got.push("c aborted"));
  await time.advance(0);
  assert.deepEqual(got, ["a"], "one at a time");
  aborted.abort();
  (await a)();
  await time.advance(0);
  assert.deepEqual(got, ["a", "c aborted", "b"]);
  (await b)();
  void c;
  // Two started this minute: the third waits for the minute to pass.
  const d = take("d");
  await time.advance(30_000);
  assert.deepEqual(got.at(-1), "b");
  await time.advance(30_000);
  assert.equal(got.at(-1), "d");
  (await d)();
  // A struggling provider pauses everyone: 15 s, doubling; a rate limit's own reset.
  budget.failed();
  budget.failed();
  assert.equal(budget.status().pausedMs, 30_000);
  budget.succeeded();
  budget.failed(90_000);
  assert.equal(budget.status().pausedMs, 90_000);
  assert.ok(isTransientPaintError(new Error("gpt-image-2.5-flare: HTTP 500 Internal Server Error")));
  assert.ok(isTransientPaintError(new TypeError("terminated")));
  assert.ok(isTransientPaintError(new ImageRateLimitError("rate limited", 1_000)));
  assert.ok(!isTransientPaintError(new Error("the prompt model returned no prompt")));
  assert.ok(!isTransientPaintError(new Error("gpt-image-2.5-flare: HTTP 400 Bad Request")));
});

test("engine slot mode: what shows stays until the slot has an image to replace it", async () => {
  const h = engineHarness({ fadeMs: 100 });
  const dir = mkdtempSync(join(tmpdir(), "vt-keep-"));
  try {
    const path = join(dir, "old.png");
    writeFileSync(path, solidPng(8, 8, [5, 5, 5]));
    const media = new Map([["u1", solidPng(8, 8, [1, 1, 1])]]);
    const engine = createVisualThoughtsEngine({
      config: h.config, now: h.time.now, timers: h.time.timers, surface: h.surface, createRenderer: h.renderer.create,
      promptTurn: async () => "", provider: { generate: async () => { throw new Error("none"); } },
      fetchImage: async (uri) => media.get(uri),
    });
    engine.setEnabled(true);
    engine.restore([{ id: "old", prompt: "an earlier painting", path }]);
    await h.time.advance(300);
    assert.match(h.surface.shown, /^hold:old:/);
    // The host claims the slot, empty (a new prompt): the earlier painting stays.
    await engine.syncSlot({ kind: "image-set", rev: 1, images: [], current: 0 });
    await h.time.advance(300);
    assert.match(h.surface.shown, /^hold:old:/);
    assert.equal(engine.status().images, 1);
    // The host's first painting replaces it.
    await engine.syncSlot({ kind: "image-set", rev: 2, images: [{ uri: "u1", digest: "sha256:new" }], current: 0 });
    await h.time.advance(400);
    assert.match(h.surface.shown, /^hold:slot-sha256-new:/);
    assert.equal(engine.status().images, 1);
    engine.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("engine: hidden (nobody can see the terminal), nothing is rendered or sent; seen again, it carries on", async () => {
  const h = engineHarness({ fadeMs: 200, holdMs: 1_000 });
  h.engine.setEnabled(true);
  h.engine.runStart();
  h.engine.output("text", "a".repeat(60));
  await h.time.advance(300);
  h.engine.output("text", "b".repeat(60));
  await h.time.advance(1_500);
  assert.equal(h.painted(), 2, "two images: they cycle");
  const work = () => h.surface.log.length + h.renderer.calls.length;
  let before = work();
  await h.time.advance(3_000);
  assert.ok(work() - before > 20, "seen: transitions go on");
  // Hidden in the middle of a transition.
  for (let i = 0; i < 400 && !String(h.surface.shown).startsWith("tx:"); i += 1) await h.time.advance(10);
  assert.match(h.surface.shown, /^tx:/);
  h.engine.setVisible(false);
  await settle();
  const shown = h.surface.shown;
  before = work();
  await h.time.advance(60_000);
  assert.equal(work(), before, "hidden: nothing rendered, nothing written");
  assert.equal(h.surface.shown, shown, "what showed stays");
  assert.equal(h.engine.status().visible, false);
  h.engine.setVisible(true);
  await h.time.advance(1_000);
  assert.ok(work() > before);
  assert.match(h.surface.shown, /^(hold|tx):/);
  h.engine.dispose();
});

test("pi-client pane: hidden only where the client says nobody can see it", async () => {
  const { hostSurface } = await import("../extensions/lib/visual-thoughts-extension.js");
  let tell = null;
  let seen = true;
  let told = 0;
  const backdrop = { transport: () => "file", clear() {}, visible: () => seen, onVisible: (listener) => { tell = listener; return () => { tell = null; }; } };
  const surface = hostSurface(backdrop, { config: {}, env: {}, onVisible: () => { told += 1; } });
  assert.equal(surface.visible(), true);
  seen = false;
  tell();
  assert.deepEqual([surface.visible(), told], [false, 1]);
  surface.dispose();
  assert.equal(tell, null, "no longer listening");
  assert.equal(hostSurface({ transport: () => "file", clear() {} }, { config: {}, env: {}, onVisible() {} }).visible(), true, "a pi-client that cannot say");
});

test("frame files: held open until the terminal deleted them, then emptied before the close (no disk writes)", async () => {
  const { FILE_GRACE_MS, FILE_RELEASE_MS } = await import("../extensions/lib/visual-thoughts/render-core.js");
  const dir = mkdtempSync(join(tmpdir(), "vt-held-"));
  const fds = [];
  try {
    let clock = 0;
    let tick = null;
    const timers = { setInterval: (run) => { tick = run; return 1; }, clearInterval: () => { tick = null; } };
    const core = createRenderCore({ dir, transport: "file", pid: 14, now: () => clock, timers });
    core.handle({ type: "configure", area: { width: 40, height: 20 }, txPixels: 5_000, fit: "cover", feather: 0, opacity: 0.5 });
    const { payload } = core.handle({ type: "add", id: "a", png: solidPng(8, 8, [1, 2, 3]) });
    // The terminal opens it, deletes it, and goes on reading for a moment.
    fds.push(openSync(payload.path, "r"));
    const { size } = fstatSync(fds[0]);
    assert.equal(size, payload.width * payload.height * 4);
    tick();
    assert.equal(core.files().consumed, 0, "still there: waiting for the terminal");
    rmSync(payload.path);
    clock += FILE_RELEASE_MS;
    tick();
    assert.equal(core.files().consumed, 1);
    assert.equal(fstatSync(fds[0]).size, size, "the terminal may still be reading");
    clock += FILE_RELEASE_MS;
    tick();
    assert.equal(fstatSync(fds[0]).size, 0, "emptied, so closing writes nothing");
    assert.equal(tick, null, "nothing held: the sweeper stops");
    // One the terminal never takes is deleted after its grace, and emptied the same way.
    const kept = core.handle({ type: "hold", id: "a" }).payload;
    fds.push(openSync(kept.path, "r"));
    clock += FILE_GRACE_MS;
    tick();
    assert.equal(existsSync(kept.path), false);
    assert.equal(fstatSync(fds[1]).size, size);
    clock += FILE_RELEASE_MS;
    tick();
    assert.equal(fstatSync(fds[1]).size, 0);
    assert.equal(tick, null);
  } finally {
    for (const fd of fds) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-client pane: the transport setting is honoured; auto leaves it to the client", async () => {
  const { hostSurface } = await import("../extensions/lib/visual-thoughts-extension.js");
  const backdrop = { transport: () => "file", clear() {} };
  const wanted = (transport) => hostSurface(backdrop, { config: { transport }, env: {} }).transport();
  assert.deepEqual([wanted("auto"), wanted("stream"), wanted("file")], ["file", "stream", "file"]);
});

test("frame files: never left to the terminal alone; one that keeps them gets inline frames", async () => {
  const { FILE_GRACE_MS, MAX_OUTSTANDING_FILES } = await import("../extensions/lib/visual-thoughts/render-core.js");
  const { sweepStaleFrames } = await import("../extensions/lib/visual-thoughts/renderer.js");
  const dir = mkdtempSync(join(tmpdir(), "vt-frames-"));
  try {
    let clock = 0;
    const timers = { setInterval: () => 1, clearInterval: () => {} };
    const frames = () => readdirSync(dir).filter((name) => name.startsWith("tty-graphics-protocol-vt-"));
    const setup = (core) => {
      core.handle({ type: "configure", area: { width: 40, height: 20 }, txPixels: 5_000, fit: "cover", feather: 0, opacity: 0.5 });
      core.handle({ type: "add", id: "a", png: solidPng(8, 8, [1, 2, 3]), ref: 1 });
    };

    // A terminal that reads and deletes them (kitty, Ghostty): files stay `t=t`.
    const taking = createRenderCore({ dir, transport: "file", pid: 11, now: () => clock, timers });
    setup(taking);
    for (let i = 0; i < 5; i += 1) {
      const { payload } = taking.handle({ type: "hold", id: "a", ref: 2 + i });
      assert.equal(payload.medium, "t");
      rmSync(payload.path); // the terminal took it
      clock += FILE_GRACE_MS;
    }
    taking.handle({ type: "hold", id: "a", ref: 9 });
    assert.equal(taking.files().fellBack, false);
    assert.ok(taking.files().consumed >= 5);
    taking.dispose();
    assert.deepEqual(frames(), [], "the last one deleted on close");

    // A terminal that keeps them (caco tui read them and left them): deleted after their grace,
    // then frames go inline for good.
    const keeping = createRenderCore({ dir, transport: "file", pid: 12, now: () => clock, timers });
    setup(keeping);
    for (let i = 0; i < 4; i += 1) {
      keeping.handle({ type: "hold", id: "a", ref: 20 + i });
      clock += FILE_GRACE_MS;
    }
    const after = keeping.handle({ type: "hold", id: "a", ref: 30 });
    assert.equal(after.payload.medium, "d", "inline once the terminal is seen keeping them");
    assert.equal(keeping.files().fellBack, true);
    assert.ok(frames().length <= 1, "the kept ones deleted");
    keeping.dispose();
    assert.deepEqual(frames(), []);

    // A burst (a 60 fps transition): never more than the cap waiting at once.
    const burst = createRenderCore({ dir, transport: "file", pid: 13, now: () => clock, timers });
    setup(burst);
    for (let i = 0; i < MAX_OUTSTANDING_FILES + 20; i += 1) burst.handle({ type: "hold", id: "a", ref: 40 + i });
    assert.ok(frames().length <= MAX_OUTSTANDING_FILES + 1);
    burst.dispose();

    // Left behind: a gone process's files go; a live process's fresh ones stay, its old ones go.
    writeFileSync(join(dir, "tty-graphics-protocol-vt-999999-1.rgba"), "x");
    writeFileSync(join(dir, `tty-graphics-protocol-vt-${process.pid}-1.rgba`), "x");
    writeFileSync(join(dir, "unrelated.rgba"), "x");
    assert.equal(sweepStaleFrames(dir, { self: -1 }), 1);
    assert.deepEqual(frames(), [`tty-graphics-protocol-vt-${process.pid}-1.rgba`]);
    assert.equal(sweepStaleFrames(dir, { self: -1, now: Date.now() + 11 * 60_000 }), 1, "a live process's old frame");
    assert.deepEqual(frames(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-daemon module: each painting is stored at most slotImageBytes", async () => {
  const { createVisualThoughtsModule } = await import("../extensions/lib/durable-visual-thoughts.js");
  const noisy = new Uint8Array(600 * 400 * 4);
  let seed = 0x2545f491;
  for (let i = 0; i < noisy.length; i += 1) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; noisy[i] = (i & 3) === 3 ? 255 : seed & 255; }
  const big = encodeBackdropPng({ width: 600, height: 400, rgba: noisy }, { level: 1 });
  assert.ok(big.length > 300_000);
  const requests = [];
  const { ui, slots } = fakeSlotsUi({ watchers: 1 });
  const stored = [];
  const image = ui.image;
  ui.image = async (bytes, mimeType, options) => { stored.push(bytes.length); return image(bytes, mimeType, options); };
  const module = createVisualThoughtsModule({
    env: { LITELLM_BASE_URL: "http://proxy:4000" },
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minIntervalMs: 0, slotImageBytes: 200_000, budgetPerMinute: 60 } } },
    fetchImpl: paintingFetch(requests, { pngBytes: big }),
    log: () => {},
  });
  try {
    const { info } = moduleInfo(ui);
    await module.observe({ type: "agent_start" }, info);
    await module.observe({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "paint something busy" }] } }, info);
    for (let i = 0; i < 300 && !slots.get("backdrop")?.images.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(stored.length, 1);
    assert.ok(stored[0] <= 200_000, `stored ${stored[0]} bytes`);
  } finally {
    module.dispose();
  }
});

test("painter: a prompt model that answers nothing (or fails) is followed by the fallback, once", async () => {
  const { createPainter } = await import("../extensions/lib/visual-thoughts/painter.js");
  const config = { ...DEFAULTS, firstChars: 1, minChars: 1, minIntervalMs: 0, maxPerRun: 10, maxConcurrent: 1 };
  const painted = [];
  let main = async () => "";
  const fallback = async () => "a quiet harbour at dusk with a single lamp";
  const painter = createPainter({
    config,
    promptTurn: (...args) => main(...args),
    fallbackPromptTurn: fallback,
    provider: { generate: async () => ({ png: solidPng(4, 4, [1, 1, 1]), model: "m", ms: 1 }) },
    onImage: (record) => { painted.push(record.prompt); },
  });
  painter.setEnabled(true);
  painter.runStart();
  painter.output("text", "the agent works on the harbour");
  for (let i = 0; i < 50 && !painted.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(painted[0], /quiet harbour/);
  assert.equal(painter.status().fallbacks, 1);
  assert.equal(painter.status().lastError, "");
  // A failing prompt model too.
  main = async () => { throw new Error("prompt model not available"); };
  painter.output("text", "more work on the harbour");
  for (let i = 0; i < 50 && painted.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(painted.length, 2);
  assert.equal(painter.status().fallbacks, 2);
  painter.dispose();
});

test("on pi-graphics' canvas the painting's dark parts give way to the background (luminanceAlpha)", () => {
  const source = { width: 2, height: 1, rgba: new Uint8Array([10, 10, 10, 255, 240, 240, 240, 255]) };
  const plain = prepareBackdrop(source, { width: 2, height: 1, fit: "stretch", feather: 0, opacity: 1 });
  const blended = prepareBackdrop(source, { width: 2, height: 1, fit: "stretch", feather: 0, opacity: 1, luminanceAlpha: 0.6 });
  assert.equal(plain.rgba[3], 255);
  assert.ok(blended.rgba[3] < 120, `a dark pixel fades (${blended.rgba[3]})`);
  assert.ok(blended.rgba[7] > 240, `a light one stays (${blended.rgba[7]})`);
});

test("extension in pi-client with pi-graphics' canvas (gfx-core): the canvas draws the pane's painting, the backdrop again once it stops", async () => {
  const { createVisualThoughtsExtension } = await import("../extensions/lib/visual-thoughts-extension.js");
  const CANVAS = Symbol.for("agent-utils.pi-graphics.canvas");
  const previous = globalThis[CANVAS];
  const listeners = new Set();
  const onCanvas = fakeBackdrop("canvas");
  let options = null;
  const handle = { active: true, zBase: -1_000_000, subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)), surface: (given) => { options = given; return onCanvas; } };
  globalThis[CANVAS] = handle;
  const dir = mkdtempSync(join(tmpdir(), "vt-canvas-"));
  const handlers = new Map();
  const commands = new Map();
  const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]), registerCommand: (name, def) => commands.set(name, def) };
  const extension = createVisualThoughtsExtension({
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 1, minIntervalMs: 0, fadeMs: 0 } } },
    env: { PI_VISUAL_THOUGHTS_DIR: dir, LITELLM_BASE_URL: "http://proxy:4000" },
    fetchImpl: paintingFetch([]),
  });
  extension(pi);
  const backdrop = fakeBackdrop("pane");
  backdrop.rect = () => ({ x: 3, y: 1, width: 40, height: 20 });
  let watcher = null;
  const media = new Map([["ahp-session:/s/content/m1", solidPng(8, 8, [200, 200, 200])]]);
  const ctx = {
    ui: { backdrop: () => backdrop, notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => "s-canvas", getEntries: () => [], getBranch: () => [] },
    sessionMedia: async (uri) => ({ data: media.get(uri).toString("base64"), mimeType: "image/png" }),
    sendUserMessage() {},
    chord: {
      call: async (method) => (method === "session.commands" ? { items: [{ name: "thoughts", kind: "extension" }] } : null),
      watchDocument: async (_address, onValue) => { watcher = onValue; return () => { watcher = null; }; },
    },
  };
  ctx.pinned = () => ctx;
  const emit = async (name, event) => { for (const fn of handlers.get(name) || []) await fn(event, ctx); };
  const waitFor = async (what, check) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 10)); } throw new Error(`timed out: ${what}`); };
  try {
    await emit("session_start", {});
    await waitFor("the slot followed", () => watcher);
    watcher({ rev: 1, slots: { backdrop: { kind: "image-set", owner: "visual-thoughts", rev: 1, images: [{ uri: "ahp-session:/s/content/m1", digest: "sha256:m1", alt: "a" }], current: 0, hints: {} } } });
    await waitFor("shown by the canvas", () => onCanvas.log.some((line) => /^show hold:/.test(line)));
    assert.deepEqual(options.rect(), { x: 3, y: 1, width: 40, height: 20 }, "the canvas places it at the pane's area");
    assert.ok(!backdrop.log.some((line) => /^show hold:/.test(line)), "not pi-client's backdrop as well");
    // The canvas stops: the pane's backdrop shows it again.
    handle.active = false;
    for (const listener of listeners) listener("stop");
    await waitFor("shown by the backdrop again", () => backdrop.log.some((line) => /^show hold:/.test(line)));
  } finally {
    await emit("session_shutdown", {});
    if (previous === undefined) delete globalThis[CANVAS]; else globalThis[CANVAS] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-daemon module: a full session media store stops painting for a while, not every painting failing", async () => {
  const { createVisualThoughtsModule, MEDIA_FULL_RETRY_MS } = await import("../extensions/lib/durable-visual-thoughts.js");
  let clock = 1_000_000;
  const requests = [];
  const { ui, slots } = fakeSlotsUi({ watchers: 1 });
  let full = true;
  const image = ui.image;
  ui.image = async (...args) => {
    if (full) throw new Error("the session's media store is full (268000000 of 268435456 bytes in 300 items)");
    return image(...args);
  };
  const logs = [];
  const module = createVisualThoughtsModule({
    env: { LITELLM_BASE_URL: "http://proxy:4000" },
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minIntervalMs: 0, budgetPerMinute: 60 } } },
    fetchImpl: paintingFetch(requests),
    now: () => clock,
    log: (line) => logs.push(line),
  });
  try {
    const { info } = moduleInfo(ui);
    const run = module.commands.thoughts.run;
    await module.observe({ type: "agent_start" }, info);
    await module.observe({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "paint the harbour" }] } }, info);
    for (let i = 0; i < 100 && !logs.some((line) => /media store is full/.test(line)); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(await run("status", info), /off — this session's media store is full; trying again in 30 min/);
    // More output: no more paintings while it is full.
    const before = requests.length;
    await module.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(800) }] } }, info);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(requests.length, before);
    // Later (the store freed): painting again.
    full = false;
    clock += MEDIA_FULL_RETRY_MS + 1;
    await module.observe({ type: "agent_start" }, info);
    await module.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "y".repeat(800) }] } }, info);
    for (let i = 0; i < 100 && !slots.get("backdrop")?.images.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(slots.get("backdrop").images.length >= 1, "painting again once the store has room");
  } finally {
    module.dispose();
  }
});

test("pi-daemon module: paintings out of the ring are released (pi-daemon ui.release), after the slot drops them", async () => {
  const { createVisualThoughtsModule } = await import("../extensions/lib/durable-visual-thoughts.js");
  const requests = [];
  const { ui, slots, media } = fakeSlotsUi({ watchers: 1, release: true });
  const module = createVisualThoughtsModule({
    env: { LITELLM_BASE_URL: "http://proxy:4000" },
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minChars: 5, minIntervalMs: 0, slotImages: 2, budgetPerMinute: 60 } } },
    fetchImpl: paintingFetch(requests),
    log: () => {},
  });
  try {
    const { info } = moduleInfo(ui);
    await module.observe({ type: "agent_start" }, info);
    for (let n = 1; n <= 3; n += 1) {
      await module.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `painting ${n} `.repeat(20) }] } }, info);
      for (let i = 0; i < 200 && (slots.get("backdrop")?.images.length ?? 0) < Math.min(n, 2); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      for (let i = 0; i < 200 && n === 3 && !ui.released.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Three painted, two kept: the first released, its file gone; the slot's still there.
    assert.equal(ui.released.length, 1);
    assert.equal(media.has(ui.released[0]), false);
    assert.deepEqual(slots.get("backdrop").images.map((ref) => media.has(ref.uri)), [true, true]);
    // clear gives back the rest.
    await module.commands.thoughts.run("clear", info);
    assert.equal(ui.released.length, 3);
  } finally {
    module.dispose();
  }
});

test("prompt models: Pi's own models in turn where there is a registry; one that fails or answers nothing rests 10 minutes", async () => {
  const { createModelChain, promptModelsFor, describePromptModels, MODEL_REST_MS } = await import("../extensions/lib/visual-thoughts/model-chain.js");
  const { DEFAULTS } = await import("../extensions/lib/visual-thoughts/config.js");
  // In process where Pi's registry is; LiteLLM only without one (a pi-client pane).
  assert.deepEqual(promptModelsFor(DEFAULTS, true), ["github-copilot/gpt-6.1-terra", "github-copilot/gpt-6-luna", "github-copilot/claude-haiku-5.5"]);
  assert.deepEqual(promptModelsFor(DEFAULTS, false), ["litellm/deepseek-v4-flash", "litellm/claude-haiku-5.5", "litellm/gemini-3.8-flash"]);
  assert.deepEqual(promptModelsFor({ promptModel: "litellm/x, github-copilot/y", clientPromptModel: "z" }, false), ["litellm/x"]);
  assert.deepEqual(promptModelsFor({ promptModel: " a/b, a/b ,c/d", clientPromptModel: "z" }, true), ["a/b", "c/d"]);
  assert.equal(describePromptModels(["a/b", "c/d"], "c/d"), "c/d (of a/b, c/d, in turn)");
  assert.equal(describePromptModels(["litellm/x"]), "x (LiteLLM)");
  let at = 0;
  const asked = [];
  const behaviour = { gone: "gone", empty: "empty", ok: "ok" };
  const ask = async (model) => {
    asked.push(model);
    if (behaviour[model] === "gone") throw new Error(`prompt model not available: ${model}`);
    return behaviour[model] === "empty" ? "  " : `a scene from ${model}`;
  };
  const chain = createModelChain({ now: () => at });
  assert.equal(await chain.run(["gone", "empty", "ok"], ask), "a scene from ok");
  assert.deepEqual(asked, ["gone", "empty", "ok"]);
  assert.equal(chain.lastModel, "ok");
  assert.deepEqual(Object.keys(chain.resting()), ["gone", "empty"]);
  // Passed over while they rest...
  asked.length = 0;
  at += MODEL_REST_MS - 1;
  assert.equal(await chain.run(["gone", "empty", "ok"], ask), "a scene from ok");
  assert.deepEqual(asked, ["ok"]);
  // ...and asked first again after.
  asked.length = 0;
  at += 2;
  behaviour.gone = "ok";
  assert.equal(await chain.run(["gone", "empty", "ok"], ask), "a scene from gone");
  assert.deepEqual(asked, ["gone"]);
  // All failing: each is still tried, in order, and the last error says why.
  await assert.rejects(() => chain.run(["x", "y"], async (model) => { throw new Error(`no ${model}`); }), /no y/);
  await assert.rejects(() => chain.run(["x", "y"], async (model) => { throw new Error(`no ${model}`); }), /no y/);
});

test("pi-daemon module: prompts come from the worker's own models in process, falling through a missing one, never LiteLLM", async () => {
  const { createVisualThoughtsModule } = await import("../extensions/lib/durable-visual-thoughts.js");
  const requests = [];
  const { ui, slots } = fakeSlotsUi({ watchers: 1 });
  const module = createVisualThoughtsModule({
    env: { LITELLM_BASE_URL: "http://proxy:4000" },
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minIntervalMs: 0, budgetPerMinute: 60 } } },
    fetchImpl: paintingFetch(requests),
    log: () => {},
  });
  try {
    const { info, notices } = moduleInfo(ui);
    // pi-daemon's side completions (bd-f85aa2): terra and luna withdrawn, haiku answers.
    const completions = [];
    info.modelRegistry = {
      find: (provider, id) => (id === "gpt-6.1-terra" || id === "gpt-6-luna" ? undefined : { provider, id }),
      complete: async (model, context) => {
        completions.push(`${model.provider}/${model.id}`);
        assert.ok(context.systemPrompt && context.messages.length, "a side completion of its own, not the conversation");
        return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `a lantern-lit workshop from ${model.id}` }] };
      },
    };
    await module.observe({ type: "agent_start" }, info);
    await module.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "the harbour ".repeat(20) }] } }, info);
    for (let i = 0; i < 200 && !slots.get("backdrop")?.images.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(slots.get("backdrop").images.length, 1, "painted all the same");
    assert.deepEqual(completions, ["github-copilot/claude-haiku-5.5"]);
    assert.equal(requests.filter((r) => r.url.endsWith("/chat/completions")).length, 0, "no LiteLLM chat");
    assert.match(requests.at(-1).body.prompt, /lantern-lit workshop from claude-haiku-5\.5/);
    await module.commands.thoughts.run("status", info);
    assert.match(notices.at(-1), /prompts from github-copilot\/claude-haiku-5\.5 \(of github-copilot\/gpt-6\.1-terra, github-copilot\/gpt-6-luna, github-copilot\/claude-haiku-5\.5, in turn\), in process/);
    assert.match(notices.at(-1), /passed over \(failed or answered nothing\): github-copilot\/gpt-6\.1-terra 10 min, github-copilot\/gpt-6-luna 10 min/);
  } finally {
    module.dispose();
  }
});

test("pi-daemon module: with no model registry, a missing first chat model falls through to the next", async () => {
  const { createVisualThoughtsModule } = await import("../extensions/lib/durable-visual-thoughts.js");
  const requests = [];
  const { ui, slots } = fakeSlotsUi({ watchers: 1 });
  const painting = paintingFetch(requests);
  const module = createVisualThoughtsModule({
    env: { LITELLM_BASE_URL: "http://proxy:4000" },
    settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minIntervalMs: 0, budgetPerMinute: 60 } } },
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/chat/completions") && JSON.parse(init.body).model === "deepseek-v4-flash") {
        requests.push({ url, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ error: { message: "Invalid model name passed in model=deepseek-v4-flash" } }), { status: 400 });
      }
      return painting(url, init);
    },
    log: () => {},
  });
  try {
    const { info, notices } = moduleInfo(ui);
    await module.observe({ type: "agent_start" }, info);
    await module.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "the harbour ".repeat(20) }] } }, info);
    for (let i = 0; i < 200 && !slots.get("backdrop")?.images.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(slots.get("backdrop").images.length, 1, "painted all the same");
    assert.deepEqual(requests.filter((r) => r.url.endsWith("/chat/completions")).map((r) => r.body.model), ["deepseek-v4-flash", "claude-haiku-5.5"]);
    await module.commands.thoughts.run("status", info);
    assert.match(notices.at(-1), /passed over \(failed or answered nothing\): litellm\/deepseek-v4-flash 10 min/);
  } finally {
    module.dispose();
  }
});

test("extension: a terminal without kitty graphics gets no paintings, so no prompt or image is paid for", async () => {
  const { createVisualThoughtsExtension } = await import("../extensions/lib/visual-thoughts-extension.js");
  for (const [what, options] of [
    ["pi-tui sees no images", { host: { imageProtocol: () => null }, env: {} }],
    ["iTerm2's protocol only", { host: { imageProtocol: () => "iterm2" }, env: {} }],
    ["told so (PI_IMAGE_PROTOCOL=none)", { env: { PI_IMAGE_PROTOCOL: "none" } }],
  ]) {
    const handlers = new Map();
    const commands = new Map();
    const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]), registerCommand: (name, def) => commands.set(name, def) };
    const requests = [];
    const extension = createVisualThoughtsExtension({
      settings: { agentUtils: { visualThoughts: { enabled: true, firstChars: 5, minIntervalMs: 0 } } },
      env: { LITELLM_BASE_URL: "http://proxy:4000", ...options.env },
      ...(options.host ? { host: options.host } : {}),
      fetchImpl: async (url) => { requests.push(url); return new Response("{}"); },
    });
    extension(pi);
    const notices = [];
    const ctx = { ui: { notify: (message) => notices.push(message), setStatus() {} }, sessionManager: { getSessionId: () => "s", getEntries: () => [], getBranch: () => [] } };
    const emit = async (name, event) => { for (const fn of handlers.get(name) || []) await fn(event, ctx); };
    await emit("session_start", {});
    await emit("agent_start", {});
    await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "the harbour ".repeat(40) }] } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(requests, [], `${what}: nothing requested`);
    await commands.get("thoughts").handler("on", ctx);
    assert.match(notices.at(-1), /visual thoughts unavailable: this terminal shows no kitty graphics/, what);
  }
});

test("budget: perHour holds paintings back until the oldest of the hour is an hour old", async () => {
  const { createPaintBudget } = await import("../extensions/lib/visual-thoughts/budget.js");
  let at = 0;
  const pending = [];
  const timers = { setTimeout: (fn, ms) => { pending.push({ fn, due: at + ms }); return {}; }, clearTimeout() {} };
  const budget = createPaintBudget({ concurrent: 4, perMinute: 60, perHour: 2, now: () => at, timers });
  const got = [];
  const take = (name) => budget.acquire().then((release) => { got.push(name); release(); });
  await take("a");
  at = 120_000;
  await take("b");
  const third = take("c");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(got, ["a", "b"], "the hour's two are used");
  assert.equal(budget.status().lastHour, 2);
  assert.ok(pending.at(-1).due >= 3_600_000, "woken when the first is an hour old");
  at = 3_600_000;
  pending.at(-1).fn();
  await third;
  assert.deepEqual(got, ["a", "b", "c"]);
});

test("image provider: MAI models through LiteLLM are asked for width and height (shortest side 768), not size", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ data: [{ b64_json: solidPng(4, 4, [1, 2, 3]).toString("base64") }] })); };
  await createImageProvider({ provider: "litellm", imageModel: "mai-image-2.7-flash", size: "1536x1024", quality: "low" }, { fetchImpl, env: { LITELLM_BASE_URL: "http://proxy:4000" } }).generate("a harbour");
  await createImageProvider({ provider: "litellm", imageModel: "gpt-image-2.6-flare", size: "1536x1024", quality: "low" }, { fetchImpl, env: { LITELLM_BASE_URL: "http://proxy:4000" } }).generate("a harbour");
  assert.deepEqual(calls[0], { model: "mai-image-2.7-flash", prompt: "a harbour", n: 1, width: 1152, height: 768 });
  assert.deepEqual(calls[1], { model: "gpt-image-2.6-flare", prompt: "a harbour", n: 1, size: "1536x1024", quality: "low" });
  assert.deepEqual(maiDimensions("1536x1024"), { width: 1152, height: 768 });
});

test("pi-daemon module: settings changes reach every session but its own changes; an old or raised epoch drops those; /thoughts reset", async () => {
  const { createVisualThoughtsModule, OVERRIDES_EPOCH } = await import("../extensions/lib/durable-visual-thoughts.js");
  let text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: true, imageModel: "model-a", opacity: 0.5 } } });
  const module = createVisualThoughtsModule({
    env: { LITELLM_BASE_URL: "http://proxy:4000" },
    readSettingsText: () => text,
    settingsCheckMs: 0,
    fetchImpl: paintingFetch([]),
    log: () => {},
  });
  try {
    const one = fakeSlotsUi({ watchers: 0 });
    const two = fakeSlotsUi({ watchers: 0 });
    // A session saved before the reset with its own image model: dropped as it loads.
    const stale = moduleInfo(two.ui, "s-stale");
    await stale.info.state.set("settings", { choice: "on", overrides: { imageModel: "gpt-image-2.5-flare" } });
    const fresh = moduleInfo(one.ui, "s-own");
    await module.commands.thoughts.run("opacity 0.9", fresh.info);
    await module.commands.thoughts.run("status", stale.info);
    const sessionOf = (id) => module.sessions.get(id);
    assert.equal(sessionOf("s-stale").config.imageModel, "model-a", "the stale override is gone");
    assert.deepEqual((await stale.info.state.get("settings")).overrides, {});
    assert.equal((await stale.info.state.get("settings")).epoch, OVERRIDES_EPOCH);
    assert.equal((await stale.info.state.get("settings")).choice, "on", "on stays on");
    // settings.json changes: both take the new model; the own opacity stays.
    text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: true, imageModel: "model-b", opacity: 0.2 } } });
    await module.commands.thoughts.run("status", fresh.info);
    assert.equal(sessionOf("s-own").config.imageModel, "model-b");
    assert.equal(sessionOf("s-stale").config.imageModel, "model-b");
    assert.equal(sessionOf("s-own").config.opacity, 0.9);
    assert.equal(sessionOf("s-stale").config.opacity, 0.2);
    assert.match(fresh.notices.at(-1), /its own settings \(\/thoughts reset to follow settings\.json\): opacity 0\.9/);
    assert.match(fresh.notices.at(-1), /painting with model-b/);
    // /thoughts reset: this session follows settings again.
    await module.commands.thoughts.run("reset", fresh.info);
    assert.match(fresh.notices.at(-1), /follows settings again \(dropped its opacity\)/);
    assert.equal(sessionOf("s-own").config.opacity, 0.2);
    // A raised epoch drops every session's own changes.
    await module.commands.thoughts.run("style ink wash", fresh.info);
    text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: true, imageModel: "model-b", overridesEpoch: OVERRIDES_EPOCH + 1 } } });
    await module.commands.thoughts.run("status", fresh.info);
    assert.equal(sessionOf("s-own").config.style, "");
    assert.deepEqual((await fresh.info.state.get("settings")).overrides, {});
  } finally {
    module.dispose();
  }
});

test("extension: settings.json changes reach a running Pi but this session's own /thoughts changes; /thoughts reset", async () => {
  const { createVisualThoughtsExtension } = await import("../extensions/lib/visual-thoughts-extension.js");
  const dir = mkdtempSync(join(tmpdir(), "vt-ext-settings-"));
  let text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: true, imageModel: "model-a", opacity: 0.5, budgetPerHour: 5 } } });
  const handlers = new Map();
  const commands = new Map();
  const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]), registerCommand: (name, def) => commands.set(name, def) };
  const extension = createVisualThoughtsExtension({
    env: { PI_VISUAL_THOUGHTS_DIR: dir, LITELLM_BASE_URL: "http://proxy:4000" },
    readSettingsText: () => text,
    parseSettings: (value) => JSON.parse(value),
    settingsCheckMs: 0,
    fetchImpl: async () => new Response("{}"),
  });
  extension(pi);
  const notices = [];
  const backdrop = fakeBackdrop("pane");
  const ctx = {
    ui: { backdrop: () => backdrop, notify: (message) => notices.push(message), setStatus() {} },
    sessionManager: { getSessionId: () => "s", getEntries: () => [], getBranch: () => [] },
  };
  const emit = async (name, event) => { for (const fn of handlers.get(name) || []) await fn(event, ctx); };
  const thoughts = (args) => commands.get("thoughts").handler(args, ctx);
  await emit("session_start", {});
  await thoughts("opacity 0.9");
  assert.match(notices.at(-1), /opacity = 0\.9 \(this pane\)/);
  text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: true, imageModel: "model-b", opacity: 0.2 } } });
  await emit("agent_start", {});
  await thoughts("status");
  assert.match(notices.at(-1), /painting with model-b/);
  assert.match(notices.at(-1), /opacity 0\.9/, "the pane's own opacity stays");
  await thoughts("reset");
  assert.match(notices.at(-1), /following settings again \(dropped opacity\)/);
  await thoughts("status");
  assert.match(notices.at(-1), /opacity 0\.2/);
  // Turned off in settings: followed.
  text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: false } } });
  await emit("agent_start", {});
  await thoughts("status");
  assert.match(notices.at(-1), /visual thoughts: off/);
});

test("extension: a caller that reads the settings itself starts from them, not from the agent's settings.json", async () => {
  // The two cases together fail on any machine that starts from its own settings.json: one where it turns visual
  // thoughts on (a developer's), and one with none (a CI runner), where they start off (bd-096f6e).
  const { createVisualThoughtsExtension } = await import("../extensions/lib/visual-thoughts-extension.js");
  const dir = mkdtempSync(join(tmpdir(), "vt-ext-start-"));
  try {
    for (const [enabled, said] of [[true, /^visual thoughts: on/], [false, /^visual thoughts: off/]]) {
      const handlers = new Map();
      const commands = new Map();
      const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]), registerCommand: (name, def) => commands.set(name, def) };
      createVisualThoughtsExtension({
        env: { PI_VISUAL_THOUGHTS_DIR: dir, LITELLM_BASE_URL: "http://proxy:4000" },
        readSettingsText: () => JSON.stringify({ agentUtils: { visualThoughts: { enabled, opacity: 0.35 } } }),
        parseSettings: (value) => JSON.parse(value),
        // The settings are not read again in this test: what shows is what the extension started with.
        settingsCheckMs: 3_600_000,
        fetchImpl: async () => new Response("{}"),
      })(pi);
      const notices = [];
      const backdrop = fakeBackdrop("pane");
      const ctx = {
        ui: { backdrop: () => backdrop, notify: (message) => notices.push(message), setStatus() {} },
        sessionManager: { getSessionId: () => `start-${enabled}`, getEntries: () => [], getBranch: () => [] },
      };
      for (const fn of handlers.get("session_start") || []) await fn({}, ctx);
      await commands.get("thoughts").handler("status", ctx);
      assert.match(notices.at(-1), said, `enabled: ${enabled}`);
      assert.match(notices.at(-1), /opacity 0\.35/, "the caller's own values too");
      for (const fn of handlers.get("session_shutdown") || []) await fn({}, ctx);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extension in pi-client: a pane follows the host's slot only while thoughts show there (the host counts it as watching)", async () => {
  const { createVisualThoughtsExtension } = await import("../extensions/lib/visual-thoughts-extension.js");
  const dir = mkdtempSync(join(tmpdir(), "vt-watch-"));
  let text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: true } } });
  const handlers = new Map();
  const commands = new Map();
  const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]), registerCommand: (name, def) => commands.set(name, def) };
  const extension = createVisualThoughtsExtension({
    env: { PI_VISUAL_THOUGHTS_DIR: dir, LITELLM_BASE_URL: "http://proxy:4000" },
    readSettingsText: () => text,
    parseSettings: (value) => JSON.parse(value),
    settingsCheckMs: 0,
    fetchImpl: paintingFetch([]),
  });
  extension(pi);
  const backdrop = fakeBackdrop("pane");
  let watches = 0;
  const ctx = {
    ui: { backdrop: () => backdrop, notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => "s-hosted", getEntries: () => [], getBranch: () => [] },
    chord: {
      call: async (method) => (method === "session.commands" ? { items: [{ name: "thoughts", kind: "extension" }] } : null),
      watchDocument: async () => { watches += 1; return () => { watches -= 1; }; },
    },
  };
  ctx.pinned = () => ctx;
  const emit = async (name, event) => { for (const fn of handlers.get(name) || []) await fn(event, ctx); };
  const waitFor = async (what, check) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 10)); } throw new Error(`timed out: ${what}`); };
  try {
    await emit("session_start", {});
    await waitFor("watching while on", () => watches === 1);
    // Turned off (in settings here): the watch goes, so the host stops counting this client.
    text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: false } } });
    await emit("agent_start", {});
    assert.equal(watches, 0, "not watching while off");
    await emit("agent_start", {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(watches, 0, "a run does not bring the watch back while off");
    // On again: watching again.
    text = JSON.stringify({ agentUtils: { visualThoughts: { enabled: true } } });
    await emit("agent_start", {});
    await waitFor("watching again", () => watches === 1);
    await emit("session_shutdown", {});
    assert.equal(watches, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings: /thoughts style (or suffix) sets a house style; none clears it", async () => {
  const { parseSettingChange } = await import("../extensions/lib/visual-thoughts/config.js");
  const { normalizeImagePrompt, buildImagePromptRequest, createDigest } = await import("../extensions/lib/visual-thoughts/prompter.js");
  assert.deepEqual(parseSettingChange("style", "lofi style, nord theme"), { key: "style", value: "lofi style, nord theme" });
  assert.deepEqual(parseSettingChange("suffix", "lofi style, nord theme"), { key: "style", value: "lofi style, nord theme" });
  for (const clear of ["none", "off", "clear", "-"]) assert.deepEqual(parseSettingChange("style", clear), { key: "style", value: "" });
  assert.equal(normalizeImagePrompt("A quiet harbour at dusk", { style: "lofi style, nord theme" }), "A quiet harbour at dusk. lofi style, nord theme");
  const digest = createDigest();
  digest.add("text", "the harbour");
  assert.match(buildImagePromptRequest({ digest: digest.snapshot(), style: "lofi style, nord theme" }).systemPrompt + JSON.stringify(buildImagePromptRequest({ digest: digest.snapshot(), style: "lofi style, nord theme" }).messages), /House style to keep to: lofi style, nord theme/);
});
