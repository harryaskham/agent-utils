// Shared native text-to-speech primitives for agent-utils.
//
// This module deliberately owns the fast path end to end:
//   text -> Azure/OpenAI/Tools daemon -> raw PCM16/24kHz/mono -> playback child.
// Daemon-owned playback is separate from raw synthesis. No `tts` CLI hop. Callers such as /read, realtime speak-replies, and cascade
// share the same defaults, timeout behavior, and SSML builder. Each caller
// owns its enable/default policy; synthesis must not veto explicit /tts or
// /narrate activation based on the unrelated cascade auto-speech environment.

import { isAutoStyle } from "./tts-style-auto.js";
import { createPlaces, PLACE_PROPERTY } from "./speech-place.js";
import { spawn } from "node:child_process";
import { speechKind, withSpeechControl } from "./speech-control.js";
import { sharedTtsQueueEnabled } from "./privacy.js";
import { synthesizeOpenAiSpeech } from "./tts-openai.js";
import { requestDaemonTts } from "./speech-daemon.js";
import { speechHttp } from "./speech-http.js";
import { azureAuthHeaders } from "./azure-speech-auth.js";
import { withAudioConnection, builtinProviderType, selectTtsProvider } from "./audio-providers.js";
import { combineTimeoutSignal } from "./bounded-exec.js";
export { usesDaemonPlayback, playDaemonSpeech } from "./speech-daemon.js";

export const DEFAULT_TTS_PROVIDER = "azure";
export const AZURE_SPEECH_PROVIDER = "azure-speech"; // accepted legacy alias
export const DEFAULT_TTS_VOICE = "MAI-Voice-2.1-Flash";
export const DEFAULT_TTS_LANG = "en-GB";
export const DEFAULT_TTS_SPEED = 2;
export const DEFAULT_TTS_EMBEDDING = "0daec43c-911f-4529-820a-16dab73630d3";
export const DEFAULT_TTS_TIMEOUT_MS = 30000;
export const DEFAULT_TTS_BATCH_TIMEOUT_MS = DEFAULT_TTS_TIMEOUT_MS; // compatibility
export const DEFAULT_AZURE_SPEECH_ENDPOINT = "https://eastus.tts.speech.microsoft.com";
export const DEFAULT_AZURE_SPEECH_OUTPUT_FORMAT = "raw-24khz-16bit-mono-pcm";
export const DEFAULT_TTS_BACKEND = "pulse";
// Pulse playback targets sinks, not sources. @DEFAULT_SINK@ is portable; callers
// can override it with device= or PULSE_SINK. (A source such as source.default is
// rejected by pacat --playback with "No such entity".)
export const DEFAULT_TTS_DEVICE = "@DEFAULT_SINK@";
export const DEFAULT_TTS_STREAM_NAME = "/read";
export const CASCADE_DEFAULT_VOICE_SENTINEL = "embedding:default";

const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

export function resolveBatchTtsTimeoutMs(env = process.env) {
  const raw = env.PI_RT_TTS_TIMEOUT_MS ?? env.AGENT_UTILS_TTS_TIMEOUT_MS;
  if (raw == null || String(raw).trim() === "") return DEFAULT_TTS_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_TTS_TIMEOUT_MS;
}

export function isAzureSpeechProvider(provider) {
  const value = String(provider ?? DEFAULT_TTS_PROVIDER).trim().toLowerCase();
  return value === "azure" || value === "azure-speech" || value === "direct-azure";
}

export function resolveCascadeTtsVoice(voice) {
  const value = String(voice ?? "").trim();
  if (!value || value === CASCADE_DEFAULT_VOICE_SENTINEL) return undefined;
  return value;
}

export function cascadeSpeechEnabled({ env = process.env } = {}) {
  const raw = env?.PI_CASCADE_SPEECH_ENABLED;
  if (raw == null || String(raw).trim() === "") return true;
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}

function xmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

// A supplied speed always becomes an explicit Azure prosody percentage.
// Missing/null speed omits <prosody>; speed=1 intentionally emits +0.00%.
export function speedToProsodyRate(speed) {
  if (speed == null || speed === "") return undefined;
  const multiplier = Number(speed);
  if (!Number.isFinite(multiplier) || multiplier <= 0) return undefined;
  const percentage = (multiplier - 1) * 100;
  return `${percentage >= 0 ? "+" : ""}${percentage.toFixed(2)}%`;
}

export function normalizeStyleDegree(value) {
  if (value == null || value === "") return undefined;
  const degree = Number(value);
  if (!Number.isFinite(degree) || degree < 0.01 || degree > 2) {
    throw new Error("azure-speech: styledegree must be between 0.01 and 2");
  }
  return String(degree);
}

/**
 * The elements a delivery fragment (`ssml --tag --fragment`, tts-style-auto.js) may hold: per-segment
 * language, style, prosody, pauses, emphasis and readings. Never a voice, speak, embedding or audio
 * element, so a fragment cannot change who speaks (Harry's rule: the agent's configured voice only).
 */
const FRAGMENT_ELEMENTS = new Set(["lang", "mstts:express-as", "prosody", "break", "emphasis", "say-as", "sub", "mstts:silence", "s", "p"]);

/** `fragment` if it holds only delivery elements; otherwise throws. */
export function assertSpeechFragment(fragment) {
  const text = String(fragment ?? "");
  if (!text.trim()) throw new Error("azure-speech: empty SSML fragment");
  if (/<!|<\?/.test(text)) throw new Error("azure-speech: SSML fragment has a declaration or processing instruction");
  for (const match of text.matchAll(/<\/?\s*([A-Za-z][\w:.-]*)/g)) {
    if (!FRAGMENT_ELEMENTS.has(match[1].toLowerCase())) throw new Error(`azure-speech: SSML fragment may not hold <${match[1]}>`);
  }
  return text;
}

// Build SSML without silently rewriting any operator-provided setting. In
// particular, voice=MAI-Voice-2 stays MAI-Voice-2 even when an embedding is set.
// Optional wrappers are emitted only when their corresponding setting exists.
export function buildAzureSpeechSsml({
  text,
  voice = DEFAULT_TTS_VOICE,
  lang = DEFAULT_TTS_LANG,
  speed = DEFAULT_TTS_SPEED,
  speakerProfileId,
  embedding,
  style,
  styleDegree,
  styledegree,
  pitch,
  volume,
  role,
  // A delivery fragment (`ssml --tag --fragment`): the line already rendered with its own
  // <lang>, styles, prosody (the speed, pitch and volume above included), pauses and emphasis.
  // It goes inside this voice and embedding as it is; nothing else wraps it.
  fragment,
} = {}) {
  const body = String(text ?? "");
  const selectedVoice = String(voice ?? "").trim();
  if (!selectedVoice) throw new Error("azure-speech: voice is required");

  const selectedLang = lang == null ? undefined : String(lang).trim() || undefined;
  const outerLang = selectedLang || DEFAULT_TTS_LANG;
  const selectedEmbedding = speakerProfileId ?? embedding;
  if (fragment != null) {
    let inner = assertSpeechFragment(fragment);
    if (selectedEmbedding) inner = `<mstts:ttsembedding speakerProfileId='${xmlEscape(selectedEmbedding)}'>${inner}</mstts:ttsembedding>`;
    return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xmlns:mstts='http://www.w3.org/2001/mstts' xml:lang='${xmlEscape(outerLang)}'>`
      + `<voice name='${xmlEscape(selectedVoice)}'>${inner}</voice></speak>`;
  }
  // An unresolved style=auto is the voice's own manner (tts-style-auto.js).
  const selectedStyle = style == null || isAutoStyle(style) ? undefined : String(style).trim() || undefined;
  const selectedStyleDegree = selectedStyle
    ? normalizeStyleDegree(styleDegree ?? styledegree)
    : undefined;
  const rate = speedToProsodyRate(speed);

  let inner = xmlEscape(body);
  const prosody = [];
  if (rate) prosody.push(`rate='${xmlEscape(rate)}'`);
  if (pitch != null) {
    if (!Number.isFinite(pitch) || pitch < -50 || pitch > 50) throw new Error("azure-speech: pitch must be between -50 and 50");
    prosody.push(`pitch='${pitch >= 0 ? "+" : ""}${pitch}%'`);
  }
  if (volume != null) {
    if (!Number.isFinite(volume) || volume < 0 || volume > 100) throw new Error("azure-speech: volume must be between 0 and 100");
    prosody.push(`volume='${volume}'`);
  }
  if (prosody.length) inner = `<prosody ${prosody.join(" ")}>${inner}</prosody>`;
  if (role && !selectedStyle) throw new Error("azure-speech: role requires style");
  if (selectedStyle) {
    const degreeAttr = selectedStyleDegree ? ` styledegree='${xmlEscape(selectedStyleDegree)}'` : "";
    const roleAttr = role ? ` role='${xmlEscape(role)}'` : "";
    inner = `<mstts:express-as style='${xmlEscape(selectedStyle)}'${degreeAttr}${roleAttr}>${inner}</mstts:express-as>`;
  }
  if (selectedLang) inner = `<lang xml:lang='${xmlEscape(selectedLang)}'>${inner}</lang>`;
  if (selectedEmbedding) {
    inner = `<mstts:ttsembedding speakerProfileId='${xmlEscape(selectedEmbedding)}'>${inner}</mstts:ttsembedding>`;
  }

  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xmlns:mstts='http://www.w3.org/2001/mstts' xml:lang='${xmlEscape(outerLang)}'>`
    + `<voice name='${xmlEscape(selectedVoice)}'>${inner}</voice></speak>`;
}

export function resolveAzureSpeechCreds({ env = process.env, endpoint, baseUrl, apiKey } = {}) {
  const selectedEndpoint = own(arguments[0], "endpoint") || own(arguments[0], "baseUrl")
    ? endpoint ?? baseUrl
    : env.AZURE_SPEECH_ENDPOINT ?? env.PI_RT_AZURE_SPEECH_ENDPOINT ?? DEFAULT_AZURE_SPEECH_ENDPOINT;
  const selectedKey = own(arguments[0], "apiKey")
    ? apiKey
    : env.AZURE_SPEECH_API_KEY ?? env.PI_RT_AZURE_SPEECH_API_KEY ?? "";
  return {
    endpoint: selectedEndpoint == null ? "" : String(selectedEndpoint).trim().replace(/\/+$/, ""),
    apiKey: selectedKey == null ? "" : String(selectedKey).trim(),
  };
}

export function resolveSpeakToolParams(params = {}, { env = process.env, persisted = {} } = {}) {
  const resolveOptional = (key, envKeys, persistedKeys, fallback) => {
    if (own(params, key)) return params[key] == null || params[key] === "" ? undefined : params[key];
    for (const envKey of envKeys) {
      if (env[envKey] != null && String(env[envKey]).trim() !== "") return env[envKey];
    }
    for (const persistedKey of persistedKeys) {
      if (persisted[persistedKey] !== undefined && persisted[persistedKey] !== "") return persisted[persistedKey];
    }
    return fallback;
  };
  const text = String(params.text ?? "").trim();
  const voice = resolveCascadeTtsVoice(resolveOptional("voice", ["PI_CASCADE_SPEAK_VOICE", "PI_CASCADE_VOICE", "PI_TTS_VOICE"], ["voice"], DEFAULT_TTS_VOICE))
    ?? DEFAULT_TTS_VOICE;
  const speakerProfileId = resolveOptional("speaker", ["PI_CASCADE_SPEAKER", "PI_CASCADE_SPEAKER_PROFILE_ID", "PI_TTS_EMBEDDING"], ["embedding"],
    own(params, "speakerProfileId") && params.speakerProfileId !== undefined
      ? params.speakerProfileId
      : DEFAULT_TTS_EMBEDDING);
  const lang = resolveOptional("lang", ["PI_CASCADE_LANG", "PI_TTS_LANG"], ["lang"], DEFAULT_TTS_LANG);
  const speedSource = resolveOptional("speed", ["PI_CASCADE_SPEED", "PI_TTS_SPEED"], ["speed"], DEFAULT_TTS_SPEED);
  const speedNumber = speedSource == null ? undefined : Number(speedSource);
  const speed = Number.isFinite(speedNumber) && speedNumber > 0 ? speedNumber : undefined;
  const style = resolveOptional("style", ["PI_CASCADE_STYLE", "PI_TTS_STYLE"], ["style"], undefined);
  const styleDegree = resolveOptional("styleDegree", ["PI_CASCADE_STYLEDEGREE", "PI_TTS_STYLEDEGREE"], ["styleDegree"], params.styledegree);
  return { text, voice, speakerProfileId, lang, speed, style, styleDegree };
}

export function azureSpeechUrl(endpoint) {
  let url;
  try { url = new URL(String(endpoint)); } catch { throw new Error("azure-speech: invalid endpoint"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("azure-speech: endpoint must be HTTP(S) without credentials, query or fragment");
  // Resource-specific Speech endpoints use /tts; regional endpoints don't.
  // Keep already-qualified paths (including explicit proxy routes) intact.
  const path = url.pathname.replace(/\/+$/, "");
  if (!/\/cognitiveservices\/v1$/i.test(path)) {
    const prefix = !path && /\.(?:cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/i.test(url.hostname) ? "/tts" : path;
    url.pathname = `${prefix}/cognitiveservices/v1`;
  }
  return url.toString();
}

export async function synthesizeAzureSpeechDirect({
  text,
  voice,
  lang,
  speed,
  speakerProfileId,
  embedding,
  style,
  styleDegree,
  styledegree,
  pitch,
  volume,
  role,
  instructions,
  model,
  ssmlFragment,
  endpoint,
  baseUrl,
  apiKey,
  outputFormat = DEFAULT_AZURE_SPEECH_OUTPUT_FORMAT,
  fetchImpl,
  timeoutMs,
  signal,
  env = process.env,
} = {}) {
  const body = String(text ?? "");
  if (!body.trim()) throw new Error("azure-speech: refusing to synthesize empty text");
  if (instructions) throw new Error("azure-speech: instructions are OpenAI-only; use style and role");

  const resolved = resolveSpeakToolParams({
    text: body,
    ...(own(arguments[0], "voice") ? { voice } : model ? { voice: model } : {}),
    ...(own(arguments[0], "lang") ? { lang } : {}),
    ...(own(arguments[0], "speed") ? { speed } : {}),
    ...(own(arguments[0], "speakerProfileId") ? { speakerProfileId } : {}),
    ...(own(arguments[0], "embedding") ? { speakerProfileId: embedding } : {}),
    ...(own(arguments[0], "style") ? { style } : {}),
    ...(own(arguments[0], "styleDegree") ? { styleDegree } : {}),
    ...(own(arguments[0], "styledegree") ? { styleDegree: styledegree } : {}),
  }, { env });
  const creds = resolveAzureSpeechCreds({
    env,
    ...(own(arguments[0], "endpoint") ? { endpoint } : {}),
    ...(own(arguments[0], "baseUrl") ? { baseUrl } : {}),
    ...(own(arguments[0], "apiKey") ? { apiKey } : {}),
  });
  if (!creds.endpoint) throw new Error("azure-speech: no endpoint (set AZURE_SPEECH_ENDPOINT)");

  const doFetch = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== "function") throw new Error("azure-speech: no fetch implementation available");
  const embeddingExplicit = own(arguments[0], "speakerProfileId") || own(arguments[0], "embedding");
  const embeddingValue = own(arguments[0], "speakerProfileId") ? speakerProfileId : embedding;
  const ssml = buildAzureSpeechSsml({
    text: resolved.text,
    voice: own(arguments[0], "voice") && voice === null ? null : resolved.voice,
    lang: own(arguments[0], "lang") && lang === null ? null : resolved.lang,
    speed: own(arguments[0], "speed") && speed === null ? null : resolved.speed,
    speakerProfileId: embeddingExplicit && embeddingValue === null ? null : resolved.speakerProfileId,
    style: resolved.style,
    styleDegree: resolved.styleDegree,
    pitch, volume, role,
    ...(ssmlFragment == null ? {} : { fragment: ssmlFragment }),
  });

  const timeout = timeoutMs == null ? resolveBatchTtsTimeoutMs(env) : Number(timeoutMs);
  const url = azureSpeechUrl(creds.endpoint);
  // One deadline covers credential acquisition plus HTTP/body consumption.
  const bound = combineTimeoutSignal(signal, timeout);
  let credential;
  try {
    credential = await azureAuthHeaders({ ...arguments[0], apiKey: creds.apiKey, env, signal: bound.signal }, { keyHeader: "Ocp-Apim-Subscription-Key", speechResource: true });
    return await speechHttp(url, {
      fetchImpl: doFetch, timeoutMs: 0, signal: bound.signal, label: "azure-speech",
      method: "POST",
      headers: {
        ...credential.headers,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": String(outputFormat || DEFAULT_AZURE_SPEECH_OUTPUT_FORMAT),
        "User-Agent": "agent-utils-tts",
      },
      body: ssml,
    });
  } catch (error) {
    if (/HTTP 401\b/.test(error.message)) credential?.invalidate();
    if (bound.isTimeout()) throw new Error(`azure-speech timed out after ${timeout}ms`);
    if (bound.signal.aborted) throw new DOMException("Speech request aborted", "AbortError");
    throw error;
  } finally { bound.cleanup(); }
}

export function normalizeTtsProvider(provider = DEFAULT_TTS_PROVIDER) {
  const value = String(provider).trim().toLowerCase();
  if (isAzureSpeechProvider(value)) return "azure";
  if (value === "local") return "command";
  if (["command", "openai", "daemon"].includes(value)) return value;
  throw new Error("tts: unsupported provider; use azure, openai, daemon or command");
}

export async function synthesizeSpeechDirect(text, options = {}) {
  const name = options.providerName ?? options.provider ?? (options.env ?? process.env).PI_TTS_PROVIDER ?? DEFAULT_TTS_PROVIDER;
  if (!options.providerName && !builtinProviderType(name)) options = { ...options, ...selectTtsProvider(name, { audioProviders: options.audioProviders }) };
  options = withAudioConnection(options, { kind: "tts" });
  const provider = normalizeTtsProvider(options.provider ?? (options.env ?? process.env).PI_TTS_PROVIDER);
  if (provider === "openai") return synthesizeOpenAiSpeech(text, options);
  if (provider === "daemon") return (await requestDaemonTts(text, options, { raw: true })).pcm;
  if (provider === "azure") return synthesizeAzureSpeechDirect({ ...options, text });
  throw new Error("tts: command provider has no raw synthesis; use its playback controller");
}

export function panMonoPcm16le(buffer, pan = 0) {
  const input = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const position = Math.max(-1, Math.min(1, Number(pan) || 0));
  const left = Math.cos((position + 1) * Math.PI / 4);
  const right = Math.sin((position + 1) * Math.PI / 4);
  const output = Buffer.allocUnsafe(Math.floor(input.length / 2) * 4);
  for (let src = 0, dst = 0; src + 1 < input.length; src += 2, dst += 4) {
    const sample = input.readInt16LE(src);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * left))), dst);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * right))), dst + 2);
  }
  return output;
}

export function buildPcmPlaybackSpec({
  backend = DEFAULT_TTS_BACKEND,
  server = process.env.PULSE_SERVER,
  device = DEFAULT_TTS_DEVICE,
  streamName = DEFAULT_TTS_STREAM_NAME,
  channels = 1,
  place,
  env = process.env,
} = {}) {
  let selected = String(backend || DEFAULT_TTS_BACKEND).trim().toLowerCase();
  if (selected === "auto") {
    // TTS auto prefers the configured Pulse graph (including remote Pulse on
    // macOS); without Pulse routing, use local CoreAudio on macOS and Pulse on
    // other hosts. Never leave `auto` as an unsupported playback backend.
    selected = server || env.PULSE_SERVER || env.PULSE_SINK
      ? "pulse"
      : process.platform === "darwin" ? "coreaudio" : "pulse";
  }
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (/^(?:(?:TTS|STT)_(?:DAEMON|DAMEON)_TOKEN|OPENAI_API_KEY|(?:PI_RT_)?AZURE_.*(?:KEY|TOKEN))$/i.test(key)) delete childEnv[key];
  }
  if (server == null || server === "") delete childEnv.PULSE_SERVER;
  else childEnv.PULSE_SERVER = String(server);

  if (["pulse", "pulseaudio", "pacat", "paplay"].includes(selected)) {
    const args = ["--playback", "--raw", "--format=s16le", "--rate=24000", `--channels=${channels}`];
    if (server) args.push(`--server=${String(server)}`);
    if (device) args.push(`--device=${String(device)}`);
    // One channel, placed between left and right by the server (speech-place.js).
    if (place != null) args.push(`--property=${PLACE_PROPERTY}=${Number(place)}`);
    if (streamName) {
      args.push(`--client-name=${String(streamName)}`, `--stream-name=${String(streamName)}`);
    }
    return { command: "pacat", args, env: childEnv };
  }
  if (["sox", "play"].includes(selected)) {
    return { command: "play", args: ["-q", "-t", "raw", "-b", "16", "-e", "signed-integer", "-r", "24000", "-c", String(channels), "-"], env: childEnv };
  }
  if (["coreaudio", "ffplay", "ffmpeg"].includes(selected)) {
    return { command: "ffplay", args: ["-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ch_layout", channels === 2 ? "stereo" : "mono", "-i", "-"], env: childEnv };
  }
  throw new Error(`tts playback: unsupported backend '${backend}'`);
}

/** Processes share what is known of a server; a player with a spawn of its own asks through it. */
const sharedPlaces = createPlaces();

export function createInterruptiblePcmPlayer({ spawnImpl = spawn, killDelayMs = 250, queue = false,
  places = spawnImpl === spawn ? sharedPlaces : createPlaces({ spawnImpl }) } = {}) {
  let current = null;
  let queued = null;
  let pendingControl = null;

  const settle = (record, error, result) => {
    if (!record || record.settled) return;
    record.settled = true;
    if (current === record) current = null;
    if (record.killTimer) clearTimeout(record.killTimer);
    record.cleanup?.();
    if (error) record.reject(error);
    else record.resolve(result);
  };

  const interrupt = () => {
    const pending = pendingControl;
    pendingControl = null;
    pending?.abort();
    if (queued) {
      try { globalThis[Symbol.for("agent-utils.tts-queue.v1")]?.cancel?.(queued.jobId); } catch {}
      queued = null;
      return true;
    }
    const record = current;
    if (!record) return !!pending;
    current = null;
    record.interrupted = true;
    try { record.proc.stdin?.destroy?.(); } catch {}
    try { record.proc.kill?.("SIGTERM"); } catch {}
    // Resolve the superseded play immediately, but still reap a child that ignores
    // SIGTERM. Process exit/close flips record.exited and suppresses SIGKILL.
    settle(record, null, { interrupted: true });
    if (killDelayMs > 0) {
      record.killTimer = setTimeout(() => {
        if (!record.exited) { try { record.proc.kill?.("SIGKILL"); } catch {} }
      }, killDelayMs);
      record.killTimer.unref?.();
    }
    return true;
  };

  const playRaw = (buffer, options = {}) => {
    if (options.signal?.aborted) return Promise.resolve({ interrupted: true });
    const provider = queue && sharedTtsQueueEnabled(options.env) ? globalThis[Symbol.for("agent-utils.tts-queue.v1")] : null;
    if (provider?.enqueue) {
      const pending = provider.enqueue(buffer, options);
      queued = pending;
      const cancel = () => { if (queued === pending) { provider.cancel?.(pending.jobId); queued = null; } };
      options.signal?.addEventListener("abort", cancel, { once: true });
      if (options.signal?.aborted) cancel();
      return Promise.resolve(pending).finally(() => {
        options.signal?.removeEventListener("abort", cancel);
        if (queued === pending) queued = null;
      });
    }
    let pcm = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    const pan = Number(options.pan);
    if (pcm.length === 0) return Promise.resolve({ interrupted: false, empty: true });
    let spec;
    if (options.pan != null && Number.isFinite(pan)) {
      const place = Math.max(-1, Math.min(1, pan));
      const placed = buildPcmPlaybackSpec({ ...options, channels: 1, place });
      if (placed.command === "pacat" && places(options.server, placed.env)) spec = placed;
      else {
        pcm = panMonoPcm16le(pcm, pan);
        spec = buildPcmPlaybackSpec({ ...options, channels: 2 });
      }
    } else spec = buildPcmPlaybackSpec(options);
    return new Promise((resolve, reject) => {
      let proc;
      try {
        proc = spawnImpl(spec.command, spec.args, { stdio: ["pipe", "ignore", "pipe"], env: spec.env });
      } catch (error) {
        reject(error);
        return;
      }
      const record = { proc, resolve, reject, settled: false, exited: false, interrupted: false, killTimer: null, stderr: "", stdinError: null };
      // A pipe finish is the parent's last write, not an acknowledgement
      // from the sound server. A Pulse drain timeout can follow a full write.
      let writtenAt;
      proc.stdin?.once?.("finish", () => { writtenAt = performance.now(); });
      current = record;
      const abort = () => { if (current === record) interrupt(); };
      record.cleanup = () => options.signal?.removeEventListener("abort", abort);
      options.signal?.addEventListener("abort", abort, { once: true });
      proc.on?.("error", (error) => settle(record, error));
      proc.stderr?.on?.("data", (chunk) => { record.stderr = `${record.stderr}${String(chunk)}`.slice(-500); });
      const done = (code = 0, signal = null) => {
        record.exited = true;
        if (record.killTimer) clearTimeout(record.killTimer);
        if (record.interrupted) return settle(record, null, { interrupted: true });
        if (signal || (code && code !== 0)) {
          const detail = record.stderr.trim() || record.stdinError?.message || "";
          const error = new Error(`tts playback exited ${signal || code}${detail ? `: ${detail}` : ""}`);
          error.playback = {
            reason: signal || (/Failed to drain stream: Timeout/i.test(detail) ? "drain-timeout"
              : /Connection failure:/i.test(detail) ? "connection-failure"
              : /Stream error:/i.test(detail) ? "stream-error" : `exit-${code}`),
            afterWriteMs: writtenAt == null ? undefined : Math.round(performance.now() - writtenAt),
          };
          return settle(record, error);
        }
        if (record.stdinError) return settle(record, record.stdinError);
        return settle(record, null, { interrupted: false, code, signal });
      };
      proc.once?.("exit", done);
      proc.once?.("close", done);
      proc.stdin?.on?.("error", (error) => {
        // EPIPE usually follows a useful pacat/ffplay diagnostic. Wait for the
        // child exit so the caller gets that stderr rather than a bare EPIPE.
        if (!record.interrupted) record.stdinError = error;
      });
      if (options.signal?.aborted) { abort(); return; }
      try {
        proc.stdin.write(pcm);
        proc.stdin.end();
      } catch (error) {
        settle(record, error);
      }
    });
  };

  const play = (buffer, options = {}) => {
    interrupt();
    if (!speechKind(options) && !options.speechControl) return playRaw(buffer, options);
    const control = new AbortController();
    pendingControl = control;
    const abort = () => control.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    return withSpeechControl({ ...options, signal: control.signal }, (controlled) => {
      if (pendingControl !== control || control.signal.aborted) return { interrupted: true };
      return playRaw(buffer, controlled);
    }).finally(() => {
      options.signal?.removeEventListener("abort", abort);
      if (pendingControl === control) pendingControl = null;
    });
  };

  return {
    play,
    interrupt,
    dispose: interrupt,
    isPlaying: () => !!current || !!queued || !!pendingControl,
    currentProcess: () => current?.proc ?? null,
  };
}
