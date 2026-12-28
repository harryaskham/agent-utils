import { spawn } from "node:child_process";

// Copilot Responses, gpt-6.3-astra: 1,398.10 s accepted (including stereo),
// 1,398.11 s refused even at 319 KB. Match playback time, NOT compressed bytes.
// Bound encoded bytes, not clip count: short utterances shouldn't evict a cached prefix.
// One Opus clip: 1,199.99 s accepted; 1,200 s refused as "too long".
export const ASTRA_AUDIO_LIMITS = { maxDurationMs: 1_398_100, maxClipMs: 1_199_990, maxBytes: 10 * 1024 * 1024 };

// Voice and streaming generate single-stream Ogg. The EOS granule includes Opus
// pre-skip, not encoder padding. Chained/multiplexed streams need a decoder.
function oggMs(bytes) {
  if (bytes.length < 47 || bytes.toString("ascii", 0, 4) !== "OggS") return;
  const header = 27 + bytes[26];
  if (header + 16 > bytes.length) return;
  const codec = bytes.toString("latin1", header, header + 8);
  const opus = codec === "OpusHead";
  if (!opus && !codec.startsWith("\x01vorbis")) return;
  const rate = opus ? 48000 : bytes.readUInt32LE(header + 12);
  const skip = opus ? bytes.readUInt16LE(header + 10) : 0;
  const serial = bytes.readUInt32LE(14);
  for (let page = 0; page + 27 <= bytes.length;) {
    if (bytes.toString("ascii", page, page + 4) !== "OggS" || bytes.readUInt32LE(page + 14) !== serial) return;
    const end = page + 27 + bytes[page + 26];
    if (end > bytes.length) return;
    let next = end;
    for (let i = page + 27; i < end; i++) next += bytes[i];
    if (bytes[page + 5] & 4) {
      const samples = Number(bytes.readBigUInt64LE(page + 6)) - skip;
      if (next === bytes.length && samples >= 0 && rate > 0) return Math.ceil(samples * 1000 / rate);
      return;
    }
    page = next;
  }
  return;
}

// Other containers may lack duration metadata on pipes. Measure the decoded
// stream once per immutable media id. No paths, network, playback or PCM buffer.
export async function audioDurationMs(bytes, timeout = 5000) {
  const duration = oggMs(bytes);
  if (duration !== undefined) return duration;
  if (bytes.length < 44) return;
  // PCM fallback from voice capture: a canonical 44-byte WAVE header.
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 16) === "WAVEfmt " &&
      bytes.readUInt16LE(20) === 1 && bytes.toString("ascii", 36, 40) === "data" &&
      bytes.readUInt32LE(40) === bytes.length - 44 && bytes.readUInt32LE(28) > 0) {
    return Math.ceil((bytes.length - 44) * 1000 / bytes.readUInt32LE(28));
  }
  if (timeout <= 0) return;
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-nostdin", "-v", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0",
      "-map", "0:a:0", "-af", "asetpts=N/SR/TB", "-t", "1399", "-progress", "pipe:1", "-f", "null", "-"],
    { timeout, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"] });
    let progress = "";
    child.stdout.on("data", (chunk) => { progress = (progress + chunk.toString()).slice(-1024); });
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => resolve(undefined));
    child.once("error", () => resolve(undefined));
    child.once("close", (code) => {
      const us = /out_time_us=(\d+)/g;
      const last = [...progress.matchAll(us)].at(-1)?.[1];
      resolve(code === 0 && last ? Math.ceil(Number(last) / 1000) : undefined);
    });
    child.stdin.end(bytes);
  });
}

export function audioLoader(readMedia, maxBytes) {
  // Bound the scratch cache even on a cold replay of a long history.
  const loaded = new Map();
  let cached = 0;
  async function load(id) {
    const hit = loaded.get(id);
    if (hit) return hit;
    let item;
    try { item = await readMedia(id); } catch { return; }
    if (!item || item.bytes.byteLength > maxBytes) return;
    if (cached + item.bytes.length > maxBytes) { loaded.clear(); cached = 0; }
    loaded.set(id, item);
    cached += item.bytes.length;
    return item;
  }
  return load;
}

/** Replay all three limits together: a time step also resets the byte and count
 * windows. A sliding window would break the cache on every voice turn. */
export async function audioWindow(clips, requests, limits,
  read, durations, recovery) {
  const { maxClips, maxBytes, maxDurationMs = Infinity, maxClipMs = maxDurationMs } = limits;
  const deadline = Date.now() + 5000;
  const keep = [];
  const times = [];
  let left = 0, before = 0, bytes = 0, ms = 0, index = 0;
  const start = recovery?.start(clips) ?? 0;
  for (const total of requests) {
    for (; index < total; index++) {
      if (index < start) continue;
      const clip = clips[index];
      let time = durations.get(clip.mediaId);
      if (time === undefined && Number.isFinite(maxDurationMs)) {
        const buffer = await read(clip.mediaId);
        if (!buffer || buffer.length !== clip.size) continue;
        // Unmeasurable formats can go alone; don't call them zero-duration.
        time = await audioDurationMs(buffer, deadline - Date.now()) ?? -1;
        if (durations.size >= 4096) durations.delete(durations.keys().next().value);
        durations.set(clip.mediaId, time);
      }
      if (time !== undefined && time > Math.min(maxClipMs, maxDurationMs)) {
        if (recovery && index >= (requests.at(-2) ?? 0)) recovery.tooLong = true;
        continue;
      }
      if (time === -1) time = Number.isFinite(maxDurationMs) ? maxDurationMs : 0;
      keep.push(clip);
      times.push(time ?? 0);
      ms += time ?? 0;
      bytes += clip.size;
    }
    if (keep.length - left > maxClips || bytes > maxBytes || ms > maxDurationMs) {
      const target = Math.min(maxClips, Math.max(2, keep.length - before));
      while (keep.length - left > target || bytes > maxBytes || ms > maxDurationMs) {
        bytes -= keep[left].size;
        ms -= times[left++];
      }
    }
    before = keep.length;
  }
  return keep.slice(left);
}

/** A provider with a tighter limit must not wedge subsequent text turns. Only
 * suppress a rejected prefix while its boundary is still in this conversation. */
export class AudioRecovery {
  tooLong = false;

  start(clips) {
    this.tooLong = false;
    this.pending = undefined;
    if (!this.floor || clips[this.floor.index]?.mediaId !== this.floor.id) {
      delete this.floor;
      return 0;
    }
    return this.floor.index + 1;
  }

  sent(clips, sent) {
    const last = sent.at(-1);
    if (!last) return;
    const single = sent.length === 1;
    const at = clips.indexOf(last), index = at - (single ? 0 : 1);
    this.pending = { index, id: clips[index].mediaId, single, last: { index: at, id: last.mediaId } };
  }

  finish(message) {
    const pending = this.pending;
    this.pending = undefined;
    const tooLong = this.tooLong;
    this.tooLong = false;
    if (pending && message.stopReason === "error" && /\bInvalid audio URL\b/i.test(message.errorMessage ?? "")) {
      // A type it does not take (bd-f70d3c). It does not say whose, so none of these goes out again.
      this.floor = pending.last;
      return "Provider refused the type of an audio clip. The clips so far stay as text references. Send again to continue; new audio is still accepted.";
    }
    if (!pending || message.stopReason !== "error" || !/\bThe (?:combined audio input is too large|audio input is too long)\b/i.test(message.errorMessage ?? "")) {
      return tooLong ? "Audio exceeds the model's single-clip limit. Only the reference was sent; use a shorter excerpt." : undefined;
    }
    this.floor = pending;
    return pending.single
      ? "Provider rejected the last audio clip. It stays as a text reference; resend a shorter excerpt or type your request."
      : "Provider rejected the combined audio. Send again to continue with only the newest clip; older clips stay as references.";
  }
}
