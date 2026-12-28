// Audio snapshots for standalone read and /audio loop. ffmpeg never gets a path or URL;
// even a mislabelled playlist cannot make it open other files or a network connection.
import { supportsVideoInput, VIDEO_FILE } from "./video.js";
import { videoRange, localVideoPut } from "./video-watch.js";
import { spawn } from "node:child_process";
import { open, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";
import { localAudioMarkerText, MAX_VOICE_AUDIO_BYTES, modelSupportsAudioInput } from "./voice-audio-input.js";

export const MAX_AUDIO_FILE_BYTES = 64 * 1024 * 1024;
const types = new Map(Object.entries({
  wav: "audio/wav", wave: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg",
  opus: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", weba: "audio/webm", pcm: "audio/pcm",
}));

export function audioPath(path, cwd) {
  const name = path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
  return name.startsWith("~/") ? resolve(homedir(), name.slice(2)) : resolve(cwd, name);
}

export function audioType(path) { return types.get(extname(path).slice(1).toLowerCase()); }

export async function snapshotAudio(path, signal) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || !before.size || before.size > MAX_AUDIO_FILE_BYTES) throw new Error("Use a non-empty, regular audio file of at most 64 MiB.");
    const bytes = Buffer.allocUnsafe(before.size);
    for (let pos = 0; pos < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw new Error("Audio file truncated while reading");
      pos += bytesRead;
    }
    const after = await file.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("Audio changed while being read; retry.");
    return bytes;
  } finally { await file.close(); }
}

// Music, not the voice encoder's mono 24kbit/s VOIP mode. Decode to the same stereo
// clock for both sides of the monitor. Bound decoded output independently of file size.
export function convertMusic(bytes, { ffmpeg = "ffmpeg", raw = false, rate = 24000, channels = 1, decode = false, stream = false, excerpt, signal } = {}) {
  return new Promise((resolve, reject) => {
    const max = decode ? MAX_AUDIO_FILE_BYTES : (excerpt?.maxBytes ?? MAX_VOICE_AUDIO_BYTES);
    if (raw && bytes.length % (2 * channels)) throw new Error("Incomplete s16le frame");
    // An M4A can put its index after the audio. Let ffmpeg seek back through
    // the bounded pipe in that case, without granting file or URL access.
    const seek = excerpt && !raw && bytes.toString("latin1", 4, 8) === "ftyp";
    const bitrate = excerpt ? "128k" : stream ? "48k" : "72k";
    const child = spawn(ffmpeg, ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", seek ? "cache,pipe" : "pipe",
      ...(raw ? ["-f", "s16le", "-ar", String(rate), "-ac", String(channels)] : []),
      ...(seek ? ["-read_ahead_limit", "-1", "-i", "cache:pipe:0"] : ["-i", "pipe:0"]),
      // Output-side seek works on a non-seekable input pipe. Never send tags or
      // normalize the levels of a blind comparison.
      ...(excerpt ? ["-map_metadata", "-1", "-map_metadata:s:a", "-1", "-ss", String(excerpt.offset),
        ...(excerpt.limit === undefined ? [] : ["-t", String(excerpt.limit)])] : []),
      "-map", "0:a:0", "-ac", "2", "-ar", "48000", "-fflags", "+bitexact",
      ...(decode ? ["-f", "s16le"] : ["-c:a", "libopus", "-b:a", bitrate, ...(stream || excerpt ? ["-vbr", "off"] : []), "-f", "ogg"]), "pipe:1"],
    { stdio: ["pipe", "pipe", "ignore"], timeout: 20000, killSignal: "SIGKILL", signal });
    let size = 0;
    const chunks = [];
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > max) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.stdout.once("error", reject);
    child.once("close", (code) => {
      if (code === 0 && size && size <= max) resolve(Buffer.concat(chunks));
      else if (size > max) reject(new Error(excerpt ? "Combined audio exceeds 10 MiB; use a shorter limit in seconds" : "Audio too long; use a shorter excerpt"));
      else reject(new Error("Cannot decode or encode audio; check file and ffmpeg/libopus"));
    });
    child.stdin.end(bytes);
  });
}

/** Where extensions/read-host.js leaves the running Pi's read factory; extensions share no modules. */
export const READ_HOST = Symbol.for("agent-utils.readHost");

// A linked extension need not have node_modules of its own. The Node CLI's
// dist/index.js exports the running host's tool factory; prefer that exact version.
async function loadReadHost() {
  // Compiled Pi maps only static imports of its packages (see pi-host.js): read-host.js has one.
  if (globalThis[READ_HOST]) return globalThis[READ_HOST];
  const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => undefined);
  if (entry && /[/\\]@earendil-works[/\\]pi-coding-agent[/\\]dist[/\\]cli\.js$/.test(entry)) {
    return import(new URL("./index.js", pathToFileURL(entry)).href);
  }
  return import("@earendil-works/pi-coding-agent");
}

/** Tell a model that hears or watches that `read` lets it. Pi declares tools in the input for models that take them there; those wait for the next Pi, which resends every prompt anyway. */
export function tellRead(payload, video, inInput) {
  const isRead = (tool) => tool?.type === "function" && tool.name === "read";
  const told = (tools) => Array.isArray(tools) && tools.some(isRead) ? tools.map((tool) => isRead(tool)
    ? { ...tool, description: tool.description + " Also reads audio files (WAV, MP3, Ogg/Opus, FLAC, M4A, WebA, .pcm s16le mono 24 kHz) as native audio." +
      (video ? " Video (MP4/MOV/MKV/WebM/AVI/MPEG): timed sampled frames and sound; offset and limit in seconds, default first 300s. Shorter excerpts give denser samples." : "") }
    : tool) : tools;
  if (!payload || typeof payload !== "object") return payload;
  const tools = told(payload.tools);
  const input = inInput && Array.isArray(payload.input) ? payload.input.map((item) => {
    const declared = item?.type === "additional_tools" ? told(item.tools) : item?.tools;
    return declared === item?.tools ? item : { ...item, tools: declared };
  }) : payload.input;
  if (tools === payload.tools && !input?.some?.((item, index) => item !== payload.input[index])) return payload;
  return { ...payload, ...(tools === undefined ? {} : { tools }), input };
}

// Override only an enabled built-in. Keep Pi's schema, rendering and ordinary read path.
export async function installAudioRead(pi, ctx, models, store, load = loadReadHost, videoStore = store) {
  if (ctx.chord || !pi.getActiveTools?.().includes("read")) return;
  const read = pi.getAllTools?.().find((tool) => tool.name === "read");
  if (read?.sourceInfo?.source !== "builtin") return;
  const { createReadToolDefinition } = await load();
  pi.registerTool({
    ...createReadToolDefinition(ctx.cwd),
    async execute(id, args, signal, update, active) {
      const current = active ?? ctx;
      if (VIDEO_FILE.test(args.path) && modelSupportsAudioInput(current.model, models)) {
        if (!supportsVideoInput(current.model)) throw new Error("This model does not take video. GPT-6.3 Astra does.");
        const result = await videoRange(audioPath(args.path, current.cwd), {
          start: args.offset, seconds: args.limit, signal,
        });
        const text = await result.save(localVideoPut(videoStore(current)));
        return { content: [{ type: "text", text }] };
      }
      const type = audioType(args.path);
      if (!type || !modelSupportsAudioInput(current.model, models)) {
        return createReadToolDefinition(current.cwd).execute(id, args, signal, update, current);
      }
      const path = audioPath(args.path, current.cwd);
      const bytes = await snapshotAudio(path, signal);
      const raw = type === "audio/pcm";
      // Decode unfamiliar headers rather than injecting malformed input on every future turn.
      // Copilot refuses a request that holds a FLAC (bd-f70d3c).
      const copy = !raw && type !== "audio/flac" && bytes.length <= MAX_VOICE_AUDIO_BYTES && hasHeader(bytes, type);
      const clip = copy ? bytes : await convertMusic(bytes, { raw, signal });
      const saved = await store(current).put(clip, copy ? type : "audio/ogg");
      return { content: [{ type: "text", text: localAudioMarkerText({ ...saved, label: basename(path) }) }] };
    },
  });
  return true;
}

function hasHeader(bytes, type) {
  const header = bytes.toString("latin1", 0, 12);
  switch (type) {
    case "audio/wav": return /^(RIFF|RF64)....WAVE/s.test(header) && bytes.length > 44;
    case "audio/ogg": return header.startsWith("OggS");
    case "audio/flac": return header.startsWith("fLaC");
    case "audio/mpeg": return header.startsWith("ID3") || (bytes[0] === 255 && (bytes[1] & 224) === 224);
    case "audio/mp4": return header.slice(4, 8) === "ftyp";
    case "audio/webm": return bytes.toString("hex", 0, 4) === "1a45dfa3";
    default: return false;
  }
}
