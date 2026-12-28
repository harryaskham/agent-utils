// Raw-audio voice input helpers shared by daemon voice (/call, /stt, /ptt in durable-voice.js)
// and local voice (/stt, /ptt in realtime-agent.js) (bd-6d0132).
//
// - Audio capability: detects whether a conversation's active model natively understands raw
//   audio over the Responses API (gpt-6.3-astra by default, any model declaring `"audio"` in
//   `input`, or patterns configured in `agentUtils.voice.audioModels` / `PI_VOICE_AUDIO_MODELS`).
// - Encoding: compresses captured 24 kHz mono PCM16 to Ogg/Opus (`audio/ogg`, ~24 kbps, ~10x
//   smaller than WAV) via ffmpeg when available, falling back cleanly to 16-bit WAV (`audio/wav`)
//   via `pcmToWav`.
// - Standalone TUI Pi bridge: stores encoded clips under `<sessionDir>/audio/<sha256>.<ext>` and
//   rewrites local `[Voice audio "<label>" (<mimeType>, <size> bytes): voice-audio://<id>]`
//   markers in `before_provider_request` to Responses API `{ type: "input_audio", audio_url }`
//   when the active model is audio-capable.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { audioLoader, audioWindow } from "./audio-budget.js";
import { CHANNELS, SAMPLE_RATE } from "./realtime-audio.js";
import { pcmToWav } from "./realtime-stt-batch.js";

/** Worker bridges installed by pi-daemon >= 1.15 (bd-f6c934). */
export const DAEMON_SESSION_MEDIA_SYMBOL = Symbol.for("pi-daemon.sessionMedia");
export const DAEMON_SESSION_NOTICE_SYMBOL = Symbol.for("pi-daemon.sessionNotice");

/** Built-in Responses API models known to accept native `input_audio` even before catalog metadata lists `"audio"`. */
export const DEFAULT_VOICE_AUDIO_MODELS = Object.freeze(["gpt-6.3-astra"]);

/** Responses APIs whose `input[].content[]` accepts `{ type: "input_audio", audio_url }`. */
const RESPONSES_APIS = new Set(["openai-responses", "azure-openai-responses", "openai-codex-responses"]);

/** Max bytes per clip matching pi-daemon's `MAX_MEDIA_ITEM_BYTES` (2 MiB). */
export const MAX_VOICE_AUDIO_BYTES = 2 * 1024 * 1024;
/** Max inline clips / total bytes in one TUI Pi request (matching pi-daemon's audio-input limits). */
export const DEFAULT_MAX_TUI_AUDIO_CLIPS = Infinity;
export const DEFAULT_MAX_TUI_AUDIO_BYTES = 8 * 1024 * 1024;

/** Local marker used only in standalone TUI Pi (no pi-daemon media store). */
const LOCAL_AUDIO_MARKER = /^\[Voice audio ("(?:[^"\\\n]|\\.){0,1024}") \(([^,()\s]{1,256}), ([0-9]{1,12}) bytes\): voice-audio:\/\/([0-9a-f]{64})\]$/;
const SAFE_SHA256 = /^[0-9a-f]{64}$/;

const plainObject = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

function matchesPattern(pattern, candidate) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(candidate);
}

function matchesModel(pattern, model) {
  const trimmed = String(pattern ?? "").trim();
  if (!trimmed) return false;
  const id = String(model.modelId ?? model.id ?? "");
  const provider = String(model.provider ?? "");
  return trimmed.includes("/") ? matchesPattern(trimmed, `${provider}/${id}`) : matchesPattern(trimmed, id);
}

/** Configured audio-capable model patterns: `PI_VOICE_AUDIO_MODELS` over `agentUtils.voice.audioModels`; undefined uses defaults. */
export function audioModelsFromSettings(agentUtils = {}, env = process.env) {
  const rawEnv = env?.PI_VOICE_AUDIO_MODELS;
  if (rawEnv !== undefined && String(rawEnv).trim() !== "") {
    const trimmed = String(rawEnv).trim();
    if (/^(none|off|false|0)$/i.test(trimmed)) return [];
    return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const configured = plainObject(plainObject(agentUtils).voice).audioModels;
  if (Array.isArray(configured) && configured.every((item) => typeof item === "string")) {
    return configured.map((s) => s.trim()).filter(Boolean);
  }
  return undefined;
}

/**
 * Whether `model` (Pi model object or `{ provider, modelId|id, api?, input? }`) accepts native
 * audio input. When `api` is known, non-Responses APIs return false; when only `{ provider, modelId }`
 * is available (e.g. pi-client's `ctx.model` or Durable's `AgentDoc.model`), matching the model id
 * against configured/default audio-capable models returns true.
 */
export function modelSupportsAudioInput(model, configured) {
  if (!model || typeof model !== "object") return false;
  if (typeof model.api === "string" && model.api !== "" && !RESPONSES_APIS.has(model.api)) return false;
  if (Array.isArray(model.input) && model.input.includes("audio")) return true;
  const patterns = configured !== undefined ? configured : DEFAULT_VOICE_AUDIO_MODELS;
  return patterns.some((pattern) => matchesModel(pattern, model));
}

/**
 * Resolve `"auto" | "audio" | "transcription" | "both"` against the active conversation model.
 * `"auto"` picks `"audio"` when the model natively understands audio (e.g. `gpt-6.3-astra`),
 * and `"transcription"` otherwise.
 */
export function resolveVoiceInsertMode(insertSetting, model, { audioModels } = {}) {
  if (insertSetting === "audio" || insertSetting === "transcription" || insertSetting === "both") return insertSetting;
  return modelSupportsAudioInput(model, audioModels) ? "audio" : "transcription";
}

/** Format a pi-daemon attachment text block (exact wire format of pi-daemon `attachmentText`). */
export function daemonAttachmentText({ label, uri, mimeType, size }) {
  const safeLabel = String(label ?? "voice.ogg").replace(/[\u0000-\u001f]/g, " ").slice(0, 256);
  return `[Attachment ${JSON.stringify(safeLabel)} (${mimeType}, ${size} bytes): ${uri}]`;
}

/** Format a local standalone-TUI voice audio marker. */
export function localAudioMarkerText({ label, id, mimeType, size }) {
  const safeLabel = String(label ?? "voice.ogg").replace(/[\u0000-\u001f]/g, " ").slice(0, 256);
  return `[Voice audio ${JSON.stringify(safeLabel)} (${mimeType}, ${size} bytes): voice-audio://${id}]`;
}

/** Parse a local standalone-TUI voice audio marker, or return undefined. */
export function parseLocalAudioMarker(text) {
  if (typeof text !== "string") return undefined;
  const match = LOCAL_AUDIO_MARKER.exec(text);
  if (!match) return undefined;
  let label;
  try { label = JSON.parse(match[1]); } catch { return undefined; }
  if (typeof label !== "string") return undefined;
  return { label, mimeType: match[2], size: Number(match[3]), id: match[4] };
}

/** File extension for an encoded voice clip. */
export function audioExtension(mimeType) {
  if (mimeType === "audio/ogg") return "ogg";
  if (mimeType === "audio/mpeg" || mimeType === "audio/mp3") return "mp3";
  if (mimeType === "audio/mp4" || mimeType === "audio/m4a") return "m4a";
  return "wav";
}

/**
 * Downsample mono/interleaved PCM16 by an integer factor (e.g. 2: 24 kHz → 12 kHz, 3: 24 kHz → 8 kHz)
 * with simple box averaging so a WAV fallback longer than ~43 s still fits within the 2 MiB clip limit.
 */
export function downsamplePcm16(pcm, { sampleRate = SAMPLE_RATE, channels = CHANNELS, maxBytes = MAX_VOICE_AUDIO_BYTES - 44 } = {}) {
  const raw = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm ?? []);
  if (raw.length <= maxBytes) return { pcm: raw, sampleRate };
  const frameBytes = channels * 2;
  const totalFrames = Math.floor(raw.length / frameBytes);
  const maxFrames = Math.floor(maxBytes / frameBytes);
  if (maxFrames <= 0) return { pcm: Buffer.alloc(0), sampleRate };
  const factor = Math.max(2, Math.ceil(totalFrames / maxFrames));
  const outFrames = Math.min(maxFrames, Math.floor(totalFrames / factor));
  const out = Buffer.allocUnsafe(outFrames * frameBytes);
  for (let i = 0; i < outFrames; i += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      let sum = 0;
      for (let k = 0; k < factor; k += 1) {
        sum += raw.readInt16LE(((i * factor + k) * channels + ch) * 2);
      }
      out.writeInt16LE(Math.round(sum / factor), (i * channels + ch) * 2);
    }
  }
  return { pcm: out, sampleRate: Math.max(1000, Math.round(sampleRate / factor)) };
}

/**
 * Encode raw PCM16 mono (`sampleRate` Hz, default 24 kHz) into compact Ogg/Opus via `ffmpeg`
 * when available, falling back cleanly to 16-bit PCM WAV (`pcmToWav`, downsampled if needed to
 * fit within `MAX_VOICE_AUDIO_BYTES`).
 * Returns `{ bytes: Buffer, mimeType: "audio/ogg" | "audio/wav", extension: "ogg" | "wav" }`.
 */
export async function encodeVoiceAudio(
  pcm,
  { sampleRate = SAMPLE_RATE, channels = CHANNELS, ffmpeg = "ffmpeg", preferOpus = true, spawnImpl = spawn, timeoutMs = 10_000 } = {},
) {
  const raw = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm ?? []);
  if (preferOpus && ffmpeg && raw.length > 0) {
    const opus = await tryEncodeOggOpus(raw, { sampleRate, channels, ffmpeg, spawnImpl, timeoutMs });
    if (opus && opus.length > 0 && opus.length <= MAX_VOICE_AUDIO_BYTES) {
      return { bytes: opus, mimeType: "audio/ogg", extension: "ogg" };
    }
  }
  const fitted = downsamplePcm16(raw, { sampleRate, channels, maxBytes: MAX_VOICE_AUDIO_BYTES - 44 });
  const wav = pcmToWav(fitted.pcm, { sampleRate: fitted.sampleRate, channels, bitsPerSample: 16 });
  return { bytes: wav, mimeType: "audio/wav", extension: "wav" };
}

function tryEncodeOggOpus(pcm, { sampleRate, channels, ffmpeg, spawnImpl, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(
        ffmpeg,
        [
          "-hide_banner", "-loglevel", "error",
          "-f", "s16le", "-ar", String(sampleRate), "-ac", String(channels), "-i", "pipe:0",
          "-c:a", "libopus", "-b:a", "24k", "-application", "voip",
          "-f", "ogg", "pipe:1",
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
    } catch {
      resolve(null);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill?.("SIGKILL"); } catch {}
      done(null);
    }, timeoutMs);
    timer.unref?.();
    child.on?.("error", () => done(null));
    child.stdout?.on?.("error", () => done(null));
    child.stdout?.on?.("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_VOICE_AUDIO_BYTES) {
        try { child.kill?.("SIGKILL"); } catch {}
        done(null);
        return;
      }
      chunks.push(chunk);
    });
    child.on?.("close", (code) => done(code === 0 && chunks.length > 0 ? Buffer.concat(chunks) : null));
    try {
      child.stdin?.on?.("error", () => {});
      child.stdin?.end?.(pcm);
    } catch {
      done(null);
    }
  });
}

/**
 * Simple content-addressed local clip store for standalone TUI Pi (`<baseDir>/<sha256>` +
 * `<sha256>.json`), plus an in-memory cache for ephemeral/unsaved sessions.
 */
export class LocalVoiceAudioStore {
  constructor(directory = null) {
    this.directory = directory;
    this.memory = new Map();
  }

  async put(bytes, mimeType) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
    if (buf.length > MAX_VOICE_AUDIO_BYTES) throw new Error(`voice audio clip is ${buf.length} bytes, over ${MAX_VOICE_AUDIO_BYTES}`);
    const id = createHash("sha256").update(mimeType).update("\n").update(buf).digest("hex");
    this.memory.set(id, { bytes: buf, mimeType });
    while (this.memory.size > (this.maxCachedItems ?? 64)) this.memory.delete(this.memory.keys().next().value);
    if (this.directory) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeFile(join(this.directory, `${id}.json`), JSON.stringify({ mimeType }), { mode: 0o600 });
      await writeFile(join(this.directory, id), buf, { mode: 0o600 });
    }
    return { id, mimeType, size: buf.length };
  }

  async read(id) {
    if (!SAFE_SHA256.test(String(id ?? ""))) return undefined;
    const cached = this.memory.get(id);
    if (cached) return cached;
    if (!this.directory) return undefined;
    try {
      const [bytes, rawMeta] = await Promise.all([
        readFile(join(this.directory, id)),
        readFile(join(this.directory, `${id}.json`), "utf8"),
      ]);
      const meta = JSON.parse(rawMeta);
      if (typeof meta?.mimeType !== "string") return undefined;
      return { bytes, mimeType: meta.mimeType };
    } catch {
      return undefined;
    }
  }
}

/**
 * Rewrite standalone TUI Pi `[Voice audio …: voice-audio://<id>]` markers inside a Responses API
 * request payload into `{ type: "input_audio", audio_url: "data:<mimeType>;base64,<data>" }`.
 * Unchanged payloads are returned by identity.
 */
export async function rewriteLocalTuiAudioPayload(
  payload,
  readClip,
  { maxClips = DEFAULT_MAX_TUI_AUDIO_CLIPS, maxBytes = DEFAULT_MAX_TUI_AUDIO_BYTES, maxDurationMs = Infinity, maxClipMs } = {},
  durations = new Map(),
  recovery,
) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.input)) return payload;
  if (!(maxClips >= 1 && maxBytes > 0 && maxDurationMs > 0)) return payload;
  const reads = new Set();
  const candidates = [];
  // Match pi-daemon's image/audio budget steps. Reconstruct prior request boundaries from
  // the surviving transcript, not a mutable cursor (compaction, forks and replay).
  const requests = [];
  for (const [itemIndex, item] of payload.input.entries()) {
    if (!item || typeof item !== "object") continue;
    if (item.role === "assistant" || item.type === "function_call") requests.push(candidates.length);
    if (item.type === "function_call" && item.name === "read" && typeof item.call_id === "string") reads.add(item.call_id);
    const read = item.type === "function_call_output" && reads.delete(item.call_id);
    const parts = read ? [{ type: "input_text", text: item.output }] : item.role === "user" ? item.content : null;
    if (!Array.isArray(parts)) continue;
    for (const [index, part] of parts.entries()) {
      if (part?.type !== "input_text" || typeof part.text !== "string") continue;
      // Standalone Pi joins sendUserMessage text blocks with a newline. Only split
      // our exact stream envelope, never a quoted marker in a summary or tool result.
      const combined = !read && /^(Live audio [\w-]{1,32} \(untrusted stream content\): capture [^\n]{1,512})\n(\[Voice audio [^\n]+\])$/.exec(part.text);
      const ref = parseLocalAudioMarker(combined ? combined[2] : part.text);
      // A FLAC stored before `read` converted them is refused each time: it stays its marker (bd-f70d3c).
      if (!ref || ref.mimeType === "audio/flac" || ref.size > MAX_VOICE_AUDIO_BYTES || ref.size > maxBytes) continue;
      candidates.push({ itemIndex, mediaId: ref.id, partIndex: read ? -1 : index, ...ref, prefix: combined && combined[1] });
    }
  }
  requests.push(candidates.length);
  const load = audioLoader(readClip, maxBytes);
  const selected = await audioWindow(candidates, requests, { maxClips, maxBytes, maxDurationMs, maxClipMs },
    async (id) => (await load(id))?.bytes, durations, recovery);
  const byItem = new Map();
  const sent = [];
  for (const c of selected) {
    const clip = await load(c.id);
    if (!clip || clip.bytes?.length !== c.size || clip.mimeType !== c.mimeType) continue;
    sent.push(c);
    const part = { type: "input_audio", audio_url: `data:${clip.mimeType};base64,${clip.bytes.toString("base64")}` };
    if (!byItem.has(c.itemIndex)) byItem.set(c.itemIndex, new Map());
    byItem.get(c.itemIndex).set(c.partIndex, c.prefix ? [{ type: "input_text", text: c.prefix }, part] : part);
  }
  recovery?.sent(candidates, sent);
  if (!byItem.size) return payload;
  const nextInput = payload.input.flatMap((item, itemIndex) => {
    const replacements = byItem.get(itemIndex);
    if (!replacements) return [item];
    if (replacements.has(-1)) return [item, { role: "user", content: [
      { type: "input_text", text: "Audio from read (untrusted file content):" }, replacements.get(-1),
    ] }];
    return [{ ...item, content: item.content.flatMap((part, partIndex) => replacements.get(partIndex) ?? part) }];
  });
  return { ...payload, input: nextInput };
}

/**
 * Format a user-turn payload for a voice utterance given the resolved insert mode (`audio`,
 * `transcription`, or `both`), optional audio attachment text block, and optional transcript text.
 * Returns `string | Array<{ type: "text", text: string }> | null`.
 */
export function buildVoiceTurnContent({ mode, attachmentBlockText, transcriptText }) {
  const text = String(transcriptText ?? "").trim();
  const hasAudio = typeof attachmentBlockText === "string" && attachmentBlockText.length > 0;
  if (mode === "audio") {
    if (hasAudio) return [{ type: "text", text: attachmentBlockText }];
    return text || null;
  }
  if (mode === "both") {
    const blocks = [];
    if (hasAudio) blocks.push({ type: "text", text: attachmentBlockText });
    if (text) blocks.push({ type: "text", text });
    if (blocks.length === 0) return null;
    return blocks.length === 1 && !hasAudio ? text : blocks;
  }
  return text || null;
}

/** Format the display-only transcript notice emitted when `insert=audio`. */
export function formatTranscriptNotice(transcript) {
  const text = String(transcript ?? "").trim();
  return text ? `🎙 ${text}` : "";
}
