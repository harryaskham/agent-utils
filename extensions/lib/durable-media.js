// Durable media core: image_share, audio_share and audio_describe as pi-daemon
// Durable tools. (Agents take pictures of a screen with Tendril's own MCP tools.)
//
// A Durable tool shares media with the operator by returning
// `details.media: [{ path?, data?, mimeType, title?, description? }]`. pi-daemon
// stores each item with the session, shows it to clients as an AHP `contentRef`
// (ACP `resource_link`) and gives the model only the tool's text. Image content
// blocks in a result reach both the model and clients.
//
// The archive receipts are the ones the TUI tools write: images through
// lib/shared-images.js, audio through lib/shared-audio.js, so `ag gallery`,
// `ag audio` and `ag sync` see Durable shares too. Optional host playback goes
// through the audio reel's playback engine.
//
// This module never imports a Pi TUI API. Tools receive pi-daemon's
// `(args, api, context)`: `api.callId`, `api.conversationId` and `api.env`
// (the session's ExecutionEnv: `cwd` and `exec`), and `context.abortSignal`.
import { audioDescribeTool, describeAudio, readSessionAudio } from "./audio-describe.js";
import { nextTools } from "./next-tools.js";
import { describeVideo, videoDescribeTool, withSessionVideo } from "./video-describe.js";
import { audioModelsFromSettings, DAEMON_SESSION_MEDIA_SYMBOL } from "./voice-audio-input.js";
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { artifactIdentity, expandStatePath, sharedAudioRoot, sharedImagesRoot } from "./artifact-state.js";
import { sharedAudioEnabled, sharedImagesEnabled } from "./privacy.js";
import { archiveSharedImage, readSharedImageFile, sniffImageMime } from "./shared-images.js";
import {
  archiveSharedAudio, decodeInlineAudio, materializeAudio, parseWavHeader, sniffAudio,
  MAX_SHARED_AUDIO_BYTES, PCM_ENCODINGS,
} from "./shared-audio.js";
import { AUDIO_BACKENDS, AudioPlayback, describeAudioOutput, normalizeOutputPatch, resolveAudioOutput } from "../audio-reel/playback.js";

export const DURABLE_MEDIA_EXTENSION_NAME = "agent-utils-media";

const MAX_TITLE = 512;
const MAX_DESCRIPTION = 4096;

const text = (lines) => [{ type: "text", text: lines.filter(Boolean).join("\n") }];
const optionalText = (value, max) => typeof value === "string" && value.trim() ? value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").trim().slice(0, max) : undefined;
const errorText = (error) => String(error?.message || error).slice(0, 300);
const formatBytes = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MiB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KiB` : `${bytes} B`;
const formatDuration = (ms) => {
  if (!Number.isFinite(ms)) return undefined;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** Absolute path of `input` (`~`, `~/…` and a leading `@` accepted) from the session's cwd. */
export function resolveSharePath(input, cwd, env = process.env) {
  let value = String(input || "").trim().replace(/^@/, "");
  if (value === "~" || value.startsWith("~/")) value = expandStatePath(value, env);
  return path.resolve(cwd || process.cwd(), value);
}

/** Strict base64 from base64, base64url or a `data:` URL, plus the URL's declared type. */
export function normalizeBase64(data) {
  if (typeof data !== "string" || !data.trim()) throw new Error("data must be a nonempty base64 string");
  let payload = data.trim(), declared;
  const url = /^data:([^;,]*)(?:;[^,]*)?;base64,/i.exec(payload);
  if (url) { declared = url[1] || undefined; payload = payload.slice(url[0].length); }
  payload = payload.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(payload) || payload.length % 4 === 1) throw new Error("data is not valid base64");
  return { data: payload + "=".repeat((4 - (payload.length % 4)) % 4), declared };
}

function requireOneSource(params) {
  const hasPath = typeof params.path === "string" && params.path.trim() !== "";
  const hasData = typeof params.data === "string" && params.data.trim() !== "";
  if (hasPath === hasData) throw new Error("Provide exactly one of path or data");
  return hasPath;
}

/** Read up to `limit` leading bytes of a regular file and its size. */
async function readPrefix(file, limit, maxBytes, kind) {
  const handle = await open(file, "r");
  try {
    const meta = await handle.stat();
    if (!meta.isFile()) throw new Error(`${kind} path is not a regular file`);
    if (!meta.size || meta.size > maxBytes) throw new Error(`Shared ${kind.toLowerCase()} must be 1 byte–${Math.round(maxBytes / 1048576)} MiB`);
    const prefix = Buffer.alloc(Math.min(meta.size, limit));
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    return { prefix: prefix.subarray(0, bytesRead), size: meta.size };
  } finally { await handle.close(); }
}

function receiptsFor(root) {
  return { root, count: 0, stored: [], errors: [] };
}

async function storeReceipt(receipts, archive) {
  try {
    const stored = await archive();
    if (stored) { receipts.count += 1; receipts.stored.push({ id: stored.id, path: stored.path, sha256: stored.sha256 }); }
  } catch (error) { receipts.errors.push(errorText(error)); }
  return receipts;
}

function archiveLine(receipts, disabledHint, synced) {
  if (receipts.stored[0]) return `Archived as ${receipts.stored[0].id} (${synced}).`;
  if (receipts.errors[0]) return `Archive failed: ${receipts.errors[0]}`;
  return receipts.root === null ? `Archive disabled (incognito or ${disabledHint}=0).` : "";
}

/** The session's models, as audio_describe and video_describe ask them. */
function sessionRegistry({ models }) {
  const bridge = globalThis[DAEMON_SESSION_MEDIA_SYMBOL];
  return {
    find(provider, id) {
      const model = models?.getModel(provider, id);
      return model && bridge?.supportsAudio?.(model) !== false ? model : undefined;
    },
    complete: (model, input, options) => models.completeSimple(model, input, options),
  };
}

/**
 * The Durable media tools over injected effects. `playback` is an AudioPlayback-like
 * `{ play(item, options), dispose() }`; `executables` maps playback program
 * names (pacat, play, ffplay, ffmpeg) to absolute paths.
 */
export function createDurableMedia({
  env = process.env,
  archiveImage = archiveSharedImage,
  archiveAudio = archiveSharedAudio,
  playback,
  executables = {},
  spawnImpl = nodeSpawn,
  platform = process.platform,
  scratchRoot = path.join(os.tmpdir(), "pi-durable-media"),
} = {}) {
  let player = playback;
  const getPlayer = () => {
    if (player) return player;
    const spawnPackaged = (command, args, options) => spawnImpl(executables[command] || command, args, options);
    player = new AudioPlayback({ spawnImpl: spawnPackaged, env: () => env, ffmpeg: executables.ffmpeg || "ffmpeg" });
    return player;
  };

  function call(api = {}, context) {
    const cwd = api.env?.cwd || process.cwd();
    const conversation = String(api.conversationId || "conversation");
    // pi-daemon does not tell a tool its session; every session's root chat is
    // conversation "1". Name the session by its directory and conversation, and
    // (without a configured agent name) the agent by its directory, so
    // different sessions' shares do not all land in one `session-1` folder.
    const place = path.basename(cwd) || "root";
    const session = `${place}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}:${conversation}`;
    const identity = artifactIdentity(null, { cwd, sessionManager: { getSessionId: () => session, getSessionName: () => `pi-daemon-${place}` } }, env);
    const eventId = String(api.callId || `${conversation}:${Date.now()}`);
    return {
      cwd,
      identity,
      eventId,
      signal: context?.abortSignal,
      // Tools are not told their session, so the session's cwd and conversation
      // keep one session's scratch files apart from another's.
      scratch: path.join(scratchRoot, `${createHash("sha256").update(cwd).digest("hex").slice(0, 12)}-${conversation.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80)}`),
    };
  }

  // ---- image_share ----------------------------------------------------------
  async function shareImage(params = {}, api, context) {
    const at = call(api, context);
    const hasPath = requireOneSource(params);
    let item, archived, name, mimeType, size;
    if (hasPath) {
      const file = resolveSharePath(params.path, at.cwd, env);
      const bytes = await readSharedImageFile(file);
      mimeType = sniffImageMime(bytes, params.mimeType, file);
      size = bytes.length;
      name = path.basename(file);
      item = { path: file, mimeType };
      archived = { path: file, label: params.label };
    } else {
      const { data, declared } = normalizeBase64(params.data);
      const bytes = Buffer.from(data, "base64");
      if (!bytes.length) throw new Error("Image data is empty");
      mimeType = sniffImageMime(bytes, params.mimeType || declared);
      size = bytes.length;
      name = `image.${mimeType.split("/")[1].replace("svg+xml", "svg").replace("jpeg", "jpg")}`;
      item = { data, mimeType };
      archived = { data, mimeType, label: params.label };
    }
    const title = optionalText(params.title, MAX_TITLE) || optionalText(params.label, MAX_TITLE) || name;
    const description = optionalText(params.description, MAX_DESCRIPTION);
    // The gallery's caption: the label, else the title the agent gave.
    archived.label = optionalText(params.label, MAX_TITLE) || optionalText(params.title, MAX_TITLE);
    const receipts = receiptsFor(sharedImagesEnabled(env) ? sharedImagesRoot(env) : null);
    if (receipts.root !== null) {
      await storeReceipt(receipts, () => archiveImage(archived, {
        ...at.identity, kind: "tool", tool: "image_share", eventId: at.eventId, index: 0, sourcePath: item.path,
      }, { env }));
    }
    return {
      content: text([
        `Shared image ${JSON.stringify(title)} (${mimeType}, ${formatBytes(size)}) with the operator.`,
        archiveLine(receipts, "PI_SHARED_IMAGES_ENABLED", "synced by ag gallery / ag sync"),
      ]),
      details: { media: [{ ...item, title, ...(description ? { description } : {}) }], sharedImages: receipts },
    };
  }

  // ---- audio_share ----------------------------------------------------------
  async function shareAudio(params = {}, api, context) {
    const at = call(api, context);
    const hasPath = requireOneSource(params);
    let item, archived, name, mimeType, size, info = {}, playPath;
    if (hasPath) {
      const file = resolveSharePath(params.path, at.cwd, env);
      const { prefix, size: fileSize } = await readPrefix(file, 1024 * 1024, MAX_SHARED_AUDIO_BYTES, "Audio");
      mimeType = sniffAudio(prefix, params.mimeType, file).mimeType;
      const wav = mimeType === "audio/wav" ? parseWavHeader(prefix, fileSize) : null;
      if (wav) info = { durationMs: wav.durationMs, sampleRate: wav.sampleRate, channels: wav.channels };
      size = fileSize;
      name = path.basename(file);
      item = { path: file, mimeType };
      archived = { path: file };
      playPath = file;
    } else {
      const inline = decodeInlineAudio({ data: params.data, mimeType: params.mimeType, pcm: params.pcm });
      mimeType = inline.mimeType;
      size = inline.bytes.length;
      const wav = mimeType === "audio/wav" ? parseWavHeader(inline.bytes.subarray(0, 1024 * 1024), inline.bytes.length) : null;
      if (wav) info = { durationMs: wav.durationMs, sampleRate: wav.sampleRate, channels: wav.channels };
      name = `${inline.pcm ? "pcm" : "clip"}.${inline.extension}`;
      // PCM arrives as WAV, so clients receive a playable container.
      item = { data: inline.bytes.toString("base64"), mimeType };
      archived = { bytes: inline.bytes, mimeType };
      if (params.play) playPath = await materializeAudio(inline.bytes, inline.extension, at.scratch);
    }
    const title = optionalText(params.title, MAX_TITLE) || optionalText(params.label, MAX_TITLE) || name;
    const description = optionalText(params.description, MAX_DESCRIPTION);
    const durationMs = info.durationMs ?? (Number.isFinite(params.durationMs) ? Math.round(params.durationMs) : undefined);
    const receipts = receiptsFor(sharedAudioEnabled(env) ? sharedAudioRoot(env) : null);
    if (receipts.root !== null) {
      await storeReceipt(receipts, () => archiveAudio({
        ...archived, label: params.label || name, title: params.title, description, mimeType, durationMs,
        sampleRate: info.sampleRate ?? params.pcm?.sampleRate, channels: info.channels ?? params.pcm?.channels,
      }, {
        ...at.identity, kind: "tool", tool: "audio_share", eventId: at.eventId, index: 0, sourcePath: hasPath ? playPath : undefined,
      }, { env }));
    }
    let playing = null, playError = null;
    if (params.play) {
      try {
        const output = normalizeOutputPatch(params.output || {});
        const snapshot = await getPlayer().play({ key: at.eventId, path: playPath, label: title, durationMs }, { output, label: title });
        playing = describeAudioOutput(snapshot?.output || resolveAudioOutput(output, env, platform));
      } catch (error) { playError = errorText(error); }
    }
    const detail = [formatDuration(durationMs), mimeType, formatBytes(size)].filter(Boolean).join(", ");
    const share = { ...item, title, ...(description ? { description } : {}) };
    // Only opt in when our archive succeeded. The worker verifies the hash
    // against the bytes it actually reads (the render path may have changed).
    const digest = receipts.stored[0]?.sha256;
    if (digest) Object.defineProperty(share, Symbol.for("pi-daemon.archivedAudio"), { value: digest });
    return {
      content: text([
        `Shared audio ${JSON.stringify(title)} (${detail}) with the operator.`,
        archiveLine(receipts, "PI_SHARED_AUDIO_ENABLED", "synced by ag audio / ag sync"),
        playError ? `Host playback failed: ${playError}` : playing ? `Playing on the host via ${playing}.` : "",
      ]),
      details: {
        media: [share],
        sharedAudio: receipts,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(playing ? { playing } : {}),
        ...(playError ? { playError } : {}),
      },
    };
  }

  const tools = [
    {
      name: "image_share",
      description: "Intentionally share an image (a diagram, chart, render or photo you made or found) with the operator. Accepts a file path or base64 data. The operator's clients show it inline in the session; you see only a confirmation. It is also archived for ag gallery / ag sync.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Image file path, relative to the session's directory (~ and leading @ accepted)." },
          data: { type: "string", description: "Base64 (or data: URL) image bytes." },
          mimeType: { type: "string", description: "Declared type when sniffing is ambiguous, e.g. image/svg+xml." },
          label: { type: "string", description: "Short label; the title when title is omitted." },
          title: { type: "string", description: "Title shown with the image. Defaults to the label or file name." },
          description: { type: "string", description: "Optional context shown with the image." },
        },
        additionalProperties: false,
      },
      execute: shareImage,
    },
    {
      name: "audio_share",
      description: "Intentionally share an audio clip (a song you made, an example sound, a recording) with the operator. Accepts a file path (WAV/MP3/OGG/Opus/FLAC/M4A/AAC/WebM/AIFF/MIDI) or base64 data: encoded file bytes, or raw PCM when pcm is set (wrapped as WAV). The operator's clients can play it from the session; it is archived for ag audio / ag sync. Plays on the host only when play=true. Not for speech.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Audio file path, relative to the session's directory (~ and leading @ accepted)." },
          data: { type: "string", description: "Base64 (or data: URL) audio. Encoded file bytes, or raw PCM when pcm is set." },
          mimeType: { type: "string", description: "Declared type when sniffing is ambiguous, e.g. audio/mpeg. audio/L16 implies raw PCM." },
          pcm: {
            type: "object",
            description: "Treat data as raw interleaved PCM and wrap it as WAV.",
            properties: {
              sampleRate: { type: "number", description: "Samples per second. Default 24000." },
              channels: { type: "number", description: "Interleaved channels 1–8. Default 1." },
              encoding: { type: "string", enum: [...PCM_ENCODINGS], description: "Little-endian sample format. Default s16le." },
            },
            additionalProperties: false,
          },
          label: { type: "string", description: "Short label; the title when title is omitted." },
          title: { type: "string", description: "Optional human title, e.g. a song name." },
          description: { type: "string", description: "Optional context shown with the clip and archived." },
          durationMs: { type: "number", description: "Known duration when it cannot be probed." },
          play: { type: "boolean", description: "Also play it on the session's host now. Defaults to false." },
          output: {
            type: "object",
            description: "One-off host output routing for play=true.",
            properties: {
              backend: { type: "string", enum: [...AUDIO_BACKENDS], description: "auto, pulse, sox or ffplay." },
              server: { type: "string", description: "Pulse server, e.g. tcp:host:4713. Empty string = local default instead of PULSE_SERVER." },
              sink: { type: "string", description: "Pulse sink / sox device name. Empty string = default sink instead of PULSE_SINK." },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      execute: shareAudio,
    },
    {
      ...audioDescribeTool,
      execute(args, api, context) {
        return describeAudio(args, {
          registry: sessionRegistry(api),
          read: (path) => readSessionAudio(path, api.env, context),
          audioModels: audioModelsFromSettings({}, env),
          ffmpeg: executables.ffmpeg,
          signal: context?.abortSignal,
        });
      },
    },
  ];

  // Last, and only from the next Pi update on, so no open conversation's tools change before.
  if (nextTools("durable", { env })) tools.push({
    ...videoDescribeTool,
    execute: (args, api, context) => describeVideo(args, {
      registry: sessionRegistry(api),
      withFile: (path, use, stop) => withSessionVideo(path, use, stop, api.env, context),
      audioModels: audioModelsFromSettings({}, env),
      ffmpeg: executables.ffmpeg, ffprobe: executables.ffprobe,
      signal: context?.abortSignal,
    }),
  });

  return {
    tools,
    extension: { name: DURABLE_MEDIA_EXTENSION_NAME, tools },
    dispose() { try { player?.dispose?.(); } catch {} },
  };
}
