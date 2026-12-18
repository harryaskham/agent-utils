import { constants, watch } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { convertMusic, snapshotAudio } from "./audio-file.js";

// A bounded positioned read for each raw block. Reopening follows atomic replacement,
// and a write ahead of the queued samples is audible on this pass, not just next lap.
export async function readLoopBlock(path, frame, count, width) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    const frames = stat.size / width;
    if (!stat.isFile() || !frames || !Number.isSafeInteger(frames)) throw new Error("Incomplete PCM file");
    const bytes = Buffer.allocUnsafe(count * width);
    let offset = (frame % frames) * width, pos = 0;
    const end = Math.min(bytes.length, stat.size);
    while (pos < end) {
      const n = Math.min(end - pos, stat.size - offset);
      const { bytesRead } = await file.read(bytes, pos, n, offset);
      if (bytesRead !== n) throw new Error("PCM truncated during read");
      pos += n;
      offset = 0;
    }
    // Even a one-frame loop takes at most two reads.
    while (pos < bytes.length) pos += bytes.copy(bytes, pos, 0, pos);
    return { bytes, frames };
  } finally { await file.close(); }
}

// Compressed files need decoding. Watch the directory, not the inode. Coalesce bursts
// and decode one snapshot at a time, keeping the previous good loop on failed writes.
export async function watchLoop(config, { ffmpeg, signal, warn, fail }) {
  const { path } = config;
  let current, timer, loading = false, again = false;
  const decode = async () => convertMusic(await snapshotAudio(path, signal), { decode: true, ffmpeg, signal });
  async function refresh() {
    if (loading) { again = true; return; }
    loading = true;
    try { current = await decode(); }
    catch (error) { if (!signal.aborted) warn(`Keeping previous loop: ${error.message}`); }
    finally {
      loading = false;
      if (again && !signal.aborted) { again = false; schedule(); }
    }
  }
  function schedule() { clearTimeout(timer); timer = setTimeout(refresh, 120); }
  const watcher = watch(dirname(path), { signal }, (_, name) => { if (!name || name === basename(path)) schedule(); });
  watcher.on("error", fail);
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  loading = true;
  current = await decode();
  loading = false;
  if (again) schedule();
  return () => current;
}

// pacat --verbose reports the server playback clock and the server-side latency.
// Neither is a measurement of physical speaker latency after an optional route.
export function loopClock(config) {
  const rate = config.raw ? config.rate : 48000;
  let frames, written = 0, time, latency;
  return {
    update(text) {
      for (const match of text.matchAll(/Time:\s*([\d.]+) sec; Latency:\s*(-?\d+) usec/g)) {
        time = Math.round(Number(match[1]) * rate);
        latency = Math.round(Number(match[2]) / 1000);
      }
    },
    sent(count, length) { written += count; frames = length; },
    get written() { return written; },
    get aheadMs() { return (written - (time ?? 0)) * 1000 / rate; },
    describe() {
      if (!frames) return "starting player";
      const pos = Math.min(written, time ?? 0);
      return `loop ${Math.floor(pos / frames)}, frame ~${pos % frames}/${frames} @${rate}Hz; written through ${written} frames; Pulse latency ${latency == null ? "pending" : `${latency}ms`}`;
    },
  };
}

export async function playLoop(stream, config, buffer, clock, signal, warn) {
  const width = config.raw ? config.channels * (config.format === "f32le" ? 4 : 2) : 4;
  const count = config.raw ? Math.round(config.rate / 50) : 960;
  let last, warned = false;
  while (!signal.aborted) {
    // Limit lookahead even while the sink is starting or suspended. The Pulse clock
    // drives playback, avoiding drift between a node timer and the server's clock.
    if (clock.aheadMs >= 160) { await delay(15, undefined, { signal }); continue; }
    let block;
    if (config.raw) {
      try {
        block = await readLoopBlock(config.path, clock.written, count, width);
        warned = false;
      } catch (error) {
        if (!last) throw error;
        if (!warned) warn(`PCM unavailable: ${error.message}; repeating last block`);
        warned = true;
        block = last;
      }
    } else {
      const pcm = buffer();
      const bytes = Buffer.allocUnsafe(count * width);
      for (let pos = 0; pos < bytes.length;) pos += pcm.copy(bytes, pos, (clock.written * width + pos) % pcm.length);
      block = { bytes, frames: pcm.length / width };
    }
    if (signal.aborted) return;
    await new Promise((resolve, reject) => stream.write(block.bytes, (error) => error ? reject(error) : resolve()));
    last = block;
    clock.sent(count, block.frames);
  }
}
