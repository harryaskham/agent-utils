// Audio snapshots for standalone read and /audio loop. ffmpeg never gets a path or URL;
// even a mislabelled playlist cannot make it open other files or a network connection.
import { VIDEO_FILE } from "./video.js";
import { videoRange, localVideoPut } from "./video-watch.js";
import { spawn } from "node:child_process";
import { open, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";
import { localAudioMarkerText, MAX_VOICE_AUDIO_BYTES, modelSupportsAudioInput } from "./voice-audio-input.js";

const MAX_FILE = 64 * 1024 * 1024;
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
    if (!before.isFile() || !before.size || before.size > MAX_FILE) throw new Error("Use a non-empty, regular audio file of at most 64 MiB.");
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
export function convertMusic(bytes, { ffmpeg = "ffmpeg", raw = false, rate = 24000, channels = 1, decode = false, stream = false, signal } = {}) {
  return new Promise((resolve, reject) => {
    const max = decode ? MAX_FILE : MAX_VOICE_AUDIO_BYTES;
    if (raw && bytes.length % (2 * channels)) throw new Error("Incomplete s16le frame");
    const child = spawn(ffmpeg, ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "pipe",
      ...(raw ? ["-f", "s16le", "-ar", String(rate), "-ac", String(channels)] : []), "-i", "pipe:0",
      "-map", "0:a:0", "-ac", "2", "-ar", "48000", "-fflags", "+bitexact",
      ...(decode ? ["-f", "s16le"] : ["-c:a", "libopus", "-b:a", stream ? "48k" : "72k", ...(stream ? ["-vbr", "off"] : []), "-f", "ogg"]), "pipe:1"],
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
      else reject(new Error(size > max ? "Audio too long; use a shorter excerpt" : "Cannot decode or encode audio; check file and ffmpeg/libopus"));
    });
    child.stdin.end(bytes);
  });
}

// A linked extension need not have node_modules of its own. The Node CLI's
// dist/index.js exports the running host's tool factory; prefer that exact version.
async function loadReadHost() {
  const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => undefined);
  if (entry && /[/\\]@earendil-works[/\\]pi-coding-agent[/\\]dist[/\\]cli\.js$/.test(entry)) {
    return import(new URL("./index.js", pathToFileURL(entry)).href);
  }
  return import("@earendil-works/pi-coding-agent");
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
      if (VIDEO_FILE.test(args.path) && current.model?.input?.includes("image") && modelSupportsAudioInput(current.model, models)) {
        const result = await videoRange(audioPath(args.path, current.cwd), {
          start: args.offset, seconds: args.limit, signal, maxImages: current.model.inputLimits?.images?.maxPerRequest,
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
      const copy = !raw && bytes.length <= MAX_VOICE_AUDIO_BYTES && hasHeader(bytes, type);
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
