// /read — direct, interruptible editor-to-speech mode (bd-098274).
//
// `/read [key=value ...]` enables the mode. While enabled, the whole editor
// buffer is spoken after a quiet debounce and again when the user submits it.
// Native Azure/OpenAI/daemon synthesis shares one provider path. Local PCM is
// interruptible; daemon-owned playback uses the server queue. No `tts` CLI hop.

import { playTtsCommand } from "./lib/tts-command.js";
import { ttsProviderDefaults, ttsSynthesisOptions, speechCredentialStatus, speechPan } from "./lib/tts-provider-config.js";
import { createSpeechRequests } from "./lib/speech-requests.js";
import { bindSpeechOutputRouting, withSpeechOutputRouting } from "./lib/speech-output-routing.js";
import { normalizeTtsProvider, usesDaemonPlayback, playDaemonSpeech } from "./lib/tts.js";
import { withSpeechControl } from "./lib/speech-control.js";
import { parseEnvStyleArgs } from "./lib/env-args.js";
import { leaveNamedVoice, namedConnection, namedVoice, ownDelivery, withNamedVoice } from "./lib/named-voices.js";
import { azureAuthSettings, normalizeAzureAuth } from "./lib/azure-speech-auth.js";
import { selectTtsProvider, rejectSurfaceAuthKeys, bindAudioProviders } from "./lib/audio-providers.js";
import {
  DEFAULT_TTS_PROVIDER,
  DEFAULT_TTS_SPEED,
  DEFAULT_TTS_BACKEND,
  DEFAULT_TTS_DEVICE,
  DEFAULT_TTS_STREAM_NAME,
  synthesizeSpeechDirect,
  createInterruptiblePcmPlayer,
} from "./lib/tts.js";
import { audioDurationMs } from "./lib/realtime-audio.js";
import { markAssistantSpeaking } from "./lib/half-duplex-state.js";
import {
  readPersistedReadSettings,
  readPersistedTtsSettings,
} from "./lib/tts-settings.js";

export const DEFAULT_READ_DELAY_MS = 2000;

const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const NONE = /^(none|null|unset)$/i;

export function defaultReadConfig(env = process.env, persisted = {}, persistedRead = {}, audioProviders) {
  let source = persisted;
  const configured = (key, fallback) => source[key] !== undefined ? source[key] : fallback;
  const readConfigured = (key, fallback) => persistedRead[key] !== undefined ? persistedRead[key] : fallback;
  const bool = (value, fallback) => {
    if (value == null || String(value).trim() === "") return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
    return fallback;
  };
  const nonNegative = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : fallback;
  };
  const positive = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
  };
  const { provider, providerName } = selectTtsProvider(env.PI_TTS_PROVIDER || (env.PI_TTS_COMMAND ? "command" : configured("provider", persisted.command ? "command" : DEFAULT_TTS_PROVIDER)), { audioProviders });
  const defaults = ttsProviderDefaults(provider, env);
  if (env.PI_TTS_PROVIDER && String(env.PI_TTS_PROVIDER).trim().toLowerCase() !== String(persisted.provider || DEFAULT_TTS_PROVIDER).trim().toLowerCase()) {
    source = { ...persisted };
    for (const key of ["voice", "model", "lang", "speed", "embedding", "endpoint", "instructions", "pitch", "volume", "role", "style", "styleDegree"]) delete source[key];
  }
  return {
    provider,
    providerName,
    ...(audioProviders ? { audioProviders } : {}),
    ...(provider === "azure" ? azureAuthSettings({ env, persisted }) : {}),
    model: env.PI_TTS_MODEL || configured("model", defaults.model),
    daemonUrl: env.PI_TTS_DAEMON_URL || env.TTS_DAEMON_URL || configured("daemonUrl", undefined),
    daemonProvider: env.PI_TTS_DAEMON_PROVIDER || configured("daemonProvider", undefined),
    tokenFile: env.TTS_TOKEN_FILE || configured("tokenFile", undefined),
    daemonSink: env.PI_TTS_DAEMON_SINK || configured("daemonSink", undefined),
    playback: env.PI_TTS_PLAYBACK || configured("playback", "daemon"),
    interrupt: bool(env.PI_TTS_INTERRUPT, configured("interrupt", undefined)),
    pan: speechPan(env.PI_TTS_PAN || configured("pan", undefined)),
    panSource: "explicit",
    instructions: env.PI_TTS_INSTRUCTIONS ?? configured("instructions", undefined),
    timeoutMs: env.PI_TTS_TIMEOUT_MS != null ? Number(env.PI_TTS_TIMEOUT_MS) : configured("timeoutMs", undefined),
    pitch: configured("pitch", undefined), volume: configured("volume", undefined), role: configured("role", undefined),
    command: env.PI_TTS_COMMAND ?? configured("command", null),
    voice: env.PI_TTS_VOICE || configured("voice", defaults.voice),
    lang: env.PI_TTS_LANG || configured("lang", defaults.lang),
    speed: env.PI_READ_SPEED != null
      ? positive(env.PI_READ_SPEED, DEFAULT_TTS_SPEED)
      : persistedRead.speed != null
        ? positive(persistedRead.speed, DEFAULT_TTS_SPEED)
        : env.PI_TTS_SPEED != null ? positive(env.PI_TTS_SPEED, defaults.speed) : configured("speed", defaults.speed),
    embedding: env.PI_TTS_EMBEDDING || configured("embedding", defaults.embedding),
    style: env.PI_TTS_STYLE ?? configured("style", provider === "daemon" ? undefined : null),
    styleDegree: env.PI_TTS_STYLEDEGREE != null ? Number(env.PI_TTS_STYLEDEGREE) : configured("styleDegree", provider === "daemon" ? undefined : null),
    endpoint: provider === "azure"
      ? env.PI_TTS_AZURE_ENDPOINT || configured("endpoint", persisted.providers?.azure?.endpoint) || defaults.endpoint
      : defaults.endpoint || configured("endpoint", undefined),
    apiKey: undefined,
    backend: env.PI_TTS_BACKEND || configured("backend", DEFAULT_TTS_BACKEND),
    server: env.PULSE_SERVER || configured("server", undefined),
    device: env.PULSE_SINK || configured("device", DEFAULT_TTS_DEVICE),
    streamName: DEFAULT_TTS_STREAM_NAME,
    delay: env.PI_READ_DELAY_MS != null ? nonNegative(env.PI_READ_DELAY_MS, DEFAULT_READ_DELAY_MS) : nonNegative(readConfigured("delayMs", DEFAULT_READ_DELAY_MS), DEFAULT_READ_DELAY_MS),
    onDelay: bool(env.PI_READ_ON_DELAY, bool(readConfigured("onDelay", true), true)),
    onSend: bool(env.PI_READ_ON_SEND, bool(readConfigured("onSend", true), true)),
  };
}

export function resolveReadEnvValue(value, env = process.env) {
  const raw = String(value ?? "");
  const match = raw.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/)
    || raw.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (!match) return raw;
  const name = match[1];
  if (env[name] == null) throw new Error(`/read: environment variable ${name} is not set`);
  return String(env[name]);
}

function nullableString(value, env) {
  if (NONE.test(String(value).trim())) return null;
  return resolveReadEnvValue(value, env).trim();
}

function positiveNumber(value, name, { allowZero = false } = {}) {
  if (NONE.test(String(value).trim())) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || (allowZero ? number < 0 : number <= 0)) {
    throw new Error(`/read: ${name} must be ${allowZero ? "zero or greater" : "greater than zero"}`);
  }
  return number;
}

function booleanValue(value, name) {
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  if (NONE.test(normalized)) return true;
  throw new Error(`/read: ${name} must be true or false`);
}

export function applyReadConfigValues(current, values = {}, env = process.env, { voices } = {}) {
  const typed = values;
  const next = own(values, "voice") ? leaveNamedVoice(current) : { ...current };
  const named = own(values, "voice") ? namedVoice(values.voice, { env, list: voices }) : undefined;
  if (named) { next.beforeVoice = ownDelivery(next); values = withNamedVoice(values, named, next); }
  const known = new Set([
    "provider", "command", "voice", "lang", "speed", "style", "styledegree", "style_degree",
    "embedding", "speaker", "speakerprofileid", "speaker_profile_id",
    "base_url", "baseurl", "endpoint", "api_key", "apikey",
    "backend", "server", "device", "sink", "delay", "on_delay", "ondelay",
    "on_send", "onsend", "model", "instructions", "pitch", "volume", "role",
    "daemon_url", "daemon_provider", "token_file", "daemon_sink", "playback", "timeout_ms", "pan", "interrupt",
    "auth", "az", "resource", "tenant", "subscription", "resource_id",
  ]);
  for (const key of Object.keys(values)) {
    if (!known.has(key)) throw new Error(`/read: unknown setting '${key}'`);
  }

  if (own(values, "provider")) {
    const provider = nullableString(values.provider, env);
    const selected = selectTtsProvider(provider == null ? DEFAULT_TTS_PROVIDER : provider.toLowerCase(), { audioProviders: current.audioProviders });
    next.provider = selected.provider;
    next.providerName = selected.providerName;
    if (next.provider !== current.provider || (current.providerName && next.providerName !== current.providerName)) {
      Object.assign(next, { auth: undefined, az: undefined, resource: undefined, tenant: undefined, subscription: undefined, resourceId: undefined }, ttsProviderDefaults(next.provider, env), { apiKey: undefined, instructions: undefined, pitch: undefined, volume: undefined, role: undefined, style: next.provider === "daemon" ? undefined : null, styleDegree: next.provider === "daemon" ? undefined : null });
    }
  }
  // Another voice's server and key must not stay behind, nor its missing key.
  if (named) Object.assign(next, { endpoint: ttsProviderDefaults(next.provider, env).endpoint, apiKey: undefined }, namedConnection(named, env));
  if (own(values, "command")) {
    // Preserve shell variables for expansion at playback, not configuration.
    next.command = String(values.command ?? "");
    if (!own(values, "provider")) { next.provider = "command"; next.providerName = "command"; }
  }
  for (const [key, field] of Object.entries({ model: "model", instructions: "instructions", role: "role", daemon_url: "daemonUrl", daemon_provider: "daemonProvider", token_file: "tokenFile", daemon_sink: "daemonSink" })) {
    if (own(values, key)) next[field] = nullableString(values[key], env);
  }
  if (own(values, "auth")) next.auth = normalizeAzureAuth(values.auth);
  for (const [key, field] of Object.entries({ az: "az", resource: "resource", tenant: "tenant", subscription: "subscription", resource_id: "resourceId" })) {
    if (own(values, key)) next[field] = nullableString(values[key], env);
  }
  if (next.provider === "azure") Object.assign(next, azureAuthSettings({ env, options: next }));
  if (next.daemonProvider && !["azure", "openai"].includes(next.daemonProvider)) throw new Error("/read: daemon_provider must be azure, openai or none");
  if (own(values, "pan")) { next.pan = speechPan(values.pan); next.panSource = "explicit"; }
  if (own(values, "interrupt")) next.interrupt = values.interrupt == null || NONE.test(String(values.interrupt)) ? undefined : booleanValue(values.interrupt, "interrupt");
  if (own(values, "playback")) {
    if (!["local", "daemon"].includes(values.playback)) throw new Error("/read: playback must be local or daemon");
    next.playback = values.playback;
  }
  for (const [key, field, min, max] of [["pitch", "pitch", -50, 50], ["volume", "volume", 0, 100], ["timeout_ms", "timeoutMs", 1, 600000]]) {
    if (own(values, key)) {
      const value = Number(values[key]);
      if (!Number.isFinite(value) || value < min || value > max) throw new Error(`/read: invalid ${key}`);
      next[field] = value;
    }
  }
  if (own(values, "model") && next.provider === "azure" && !own(values, "voice")) next.voice = next.model;
  if (own(values, "voice")) next.voice = nullableString(values.voice, env);
  if (own(values, "lang")) next.lang = nullableString(values.lang, env);
  if (own(values, "speed")) next.speed = positiveNumber(values.speed, "speed");
  if (own(values, "style")) next.style = nullableString(values.style, env);
  const styleDegreeKey = own(values, "styledegree") ? "styledegree" : (own(values, "style_degree") ? "style_degree" : null);
  if (styleDegreeKey) {
    const degree = positiveNumber(values[styleDegreeKey], "styledegree");
    if (degree != null && (degree < 0.01 || degree > 2)) throw new Error("/read: styledegree must be between 0.01 and 2");
    next.styleDegree = degree;
  }
  const embeddingKey = ["embedding", "speaker", "speakerprofileid", "speaker_profile_id"].find((key) => own(values, key));
  if (embeddingKey) next.embedding = nullableString(values[embeddingKey], env);
  const endpointKey = ["base_url", "baseurl", "endpoint"].find((key) => own(values, key));
  if (endpointKey) next.endpoint = nullableString(values[endpointKey], env);
  const apiKeyKey = ["api_key", "apikey"].find((key) => own(values, key));
  if (apiKeyKey) next.apiKey = nullableString(values[apiKeyKey], env);
  if (own(values, "backend")) next.backend = nullableString(values.backend, env) || DEFAULT_TTS_BACKEND;
  if (own(values, "server")) next.server = nullableString(values.server, env);
  const deviceKey = own(values, "device") ? "device" : (own(values, "sink") ? "sink" : null);
  if (deviceKey) next.device = nullableString(values[deviceKey], env);
  if (own(values, "delay")) {
    const delay = positiveNumber(values.delay, "delay", { allowZero: true });
    next.delay = delay == null ? DEFAULT_READ_DELAY_MS : Math.trunc(delay);
  }
  const onDelayKey = own(values, "on_delay") ? "on_delay" : (own(values, "ondelay") ? "ondelay" : null);
  if (onDelayKey) next.onDelay = booleanValue(values[onDelayKey], "on_delay");
  const onSendKey = own(values, "on_send") ? "on_send" : (own(values, "onsend") ? "onsend" : null);
  if (onSendKey) next.onSend = booleanValue(values[onSendKey], "on_send");
  if (next.beforeVoice) next.beforeVoice = { ...next.beforeVoice, ...ownDelivery(next, typed) };
  return next;
}

export function isReadControlText(text) {
  return /^\s*\/read(?:\s|$)/i.test(String(text || ""));
}

function sourceLabel(value, envName, env) {
  if (value === null) return "none";
  if (value !== undefined) return "override";
  return env[envName] ? "env" : "missing";
}

export function formatReadStatus(enabled, config, env = process.env) {
  const optional = (value) => value == null || value === "" ? "none" : String(value);
  return [
    `read:${enabled ? "on" : "off"}`,
    `provider:${config.providerName && config.providerName !== config.provider ? `${config.providerName}(${config.provider})` : config.provider}`,
    `command:${config.command ? "set" : "none"}`,
    `voice:${optional(config.voice)}`,
    `pan:${optional(config.pan)}`,
    `lang:${optional(config.lang)}`,
    `speed:${optional(config.speed)}`,
    `style:${optional(config.style)}`,
    `styledegree:${optional(config.styleDegree)}`,
    `embedding:${config.embedding ? "set" : "none"}`,
    `endpoint:${sourceLabel(config.endpoint, "AZURE_SPEECH_ENDPOINT", env)}`,
    speechCredentialStatus(config, env),
    `delay:${config.delay}ms`,
    `on-delay:${config.onDelay ? "on" : "off"}`,
    `on-send:${config.onSend ? "on" : "off"}`,
    `output:${usesDaemonPlayback(config) ? `daemon/${config.daemonSink || "server-default"}` : `${config.backend}/${optional(config.device)}`}`,
    `stream:${config.streamName}`,
  ].join(" · ");
}

export function createReadModeController({
  env = process.env,
  synthesize = synthesizeSpeechDirect,
  player = createInterruptiblePcmPlayer(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  defer = queueMicrotask,
  persistedTts = {},
  persistedRead = {},
  audioProviders,
  routing,
} = {}) {
  let config = defaultReadConfig(env, persistedTts, persistedRead, audioProviders);
  const enabledFrom = env.PI_READ_ENABLED ?? persistedRead.enabled;
  let enabled = ["1", "true", "yes", "on"].includes(String(enabledFrom ?? "").trim().toLowerCase());
  let timer = null;
  const requests = createSpeechRequests({ interruptPlayback: () => player.interrupt?.() });
  let lastObservedText = "";
  let lastCtx = null;

  const editorText = (ctx = lastCtx) => {
    try { return String(ctx?.ui?.getEditorText?.() ?? ""); }
    catch { return ""; }
  };
  const setStatus = (ctx, text) => {
    try { ctx?.ui?.setStatus?.("read", text); } catch {}
  };
  const notify = (ctx, message, level = "info") => {
    try { ctx?.ui?.notify?.(message, level); } catch {}
  };
  const clearDebounce = () => {
    if (timer != null) clearTimer(timer);
    timer = null;
  };
  const cancelCurrent = () => requests.cancel();

  const speak = async (text, reason = "manual", ctx = lastCtx) => {
    const body = String(text ?? "").trim();
    if (!body || isReadControlText(body)) return false;
    lastCtx = ctx || lastCtx;
    clearDebounce();
    const effective = { ...config };
    let request;
    try { routing?.assertPlayable(effective); request = requests.start(effective); }
    catch (error) { notify(ctx, error.message, "warning"); return false; }
    setStatus(ctx, `/read · synthesizing (${reason})`);
    try {
      const result = await withSpeechControl({ ...effective, speechKind: "read", signal: request.signal, env }, async (controlled) => {
        if (["command", "local"].includes(effective.provider)) {
          setStatus(ctx, `/read · speaking (${reason})`);
          return withSpeechOutputRouting(routing, controlled, output => playTtsCommand(body, output));
        }
        const synthesisOptions = ttsSynthesisOptions(effective, { signal: controlled.signal, env });
        if (usesDaemonPlayback(effective)) { routing?.assertPlayable(effective); return playDaemonSpeech(body, synthesisOptions); }
        const pcm = await synthesize(body, synthesisOptions);
        if (controlled.signal.aborted) return { interrupted: true };
        markAssistantSpeaking(audioDurationMs(pcm));
        setStatus(ctx, `/read · speaking (${reason})`);
        return withSpeechOutputRouting(routing, {
          backend: effective.backend,
          server: effective.server,
          device: effective.device,
          streamName: effective.streamName,
          pan: effective.pan,
          speechKind: controlled.speechKind,
          speechControl: controlled.speechControl,
          signal: controlled.signal,
          env,
        }, output => player.play(pcm, output));
      });
      if (request.signal.aborted) return false;
      if (request.isLatest()) setStatus(ctx, result?.muted ? "/read · muted" : "/read · on");
      for (const warning of result?.warnings || []) notify(ctx, warning, "warning");
      return !result?.interrupted;
    } catch (error) {
      if (request.signal.aborted) return false;
      if (request.isLatest()) setStatus(ctx, "/read · error");
      notify(ctx, `/read failed: ${error?.message || String(error)}`, "warning");
      return false;
    } finally { request.finish(); }
  };

  const scheduleCurrentEditor = (ctx = lastCtx) => {
    clearDebounce();
    if (!enabled || !config.onDelay) return;
    const expected = editorText(ctx).trim();
    if (!expected || isReadControlText(expected)) return;
    timer = setTimer(() => {
      timer = null;
      if (!enabled) return;
      const latest = editorText(ctx).trim();
      if (!latest || latest !== expected || isReadControlText(latest)) return;
      void speak(latest, "delay", ctx);
    }, config.delay);
    timer?.unref?.();
  };

  const handleTerminalInput = (data, ctx = lastCtx) => {
    if (!enabled) return undefined;
    lastCtx = ctx || lastCtx;
    const isEnter = data === "\r" || data === "\n";
    if (isEnter) {
      // The Pi `input` event carries the authoritative pre-clear submitted text.
      // Only cancel the pending delayed copy here; handleSubmittedText speaks it.
      clearDebounce();
      lastObservedText = "";
      return undefined;
    }
    defer(() => {
      if (!enabled) return;
      const current = editorText(ctx);
      if (current === lastObservedText) return;
      lastObservedText = current;
      scheduleCurrentEditor(ctx);
    });
    return undefined;
  };

  return {
    enable(ctx) {
      enabled = true;
      lastCtx = ctx || lastCtx;
      lastObservedText = editorText(ctx);
      setStatus(ctx, "/read · on");
      return { ...config };
    },
    disable(ctx = lastCtx) {
      enabled = false;
      clearDebounce();
      const stopped = cancelCurrent();
      setStatus(ctx, undefined);
      return stopped;
    },
    dispose(ctx = lastCtx) { const stopped = this.disable(ctx); player.dispose?.(); return stopped; },
    isEnabled: () => enabled,
    getConfig: () => ({ ...config }),
    setConfig(next) { config = { ...next }; return { ...config }; },
    updateConfig(values, ctx = lastCtx) {
      config = applyReadConfigValues(config, values, env);
      if (enabled) setStatus(ctx, "/read · on");
      return { ...config };
    },
    status: () => formatReadStatus(enabled, config, env),
    speak,
    handleSubmittedText(text, ctx = lastCtx) {
      if (!enabled || !config.onSend) return false;
      const submitted = String(text ?? "").trim();
      clearDebounce();
      lastObservedText = "";
      if (!submitted || isReadControlText(submitted)) return false;
      void speak(submitted, "send", ctx);
      return true;
    },
    handleTerminalInput,
    scheduleCurrentEditor,
    cancelCurrent,
  };
}

export function createReadAloudExtension({ settingsPath, persistedTts, persistedRead } = {}) {
  return function readAloudExtension(pi) {
  const outputBinding = bindSpeechOutputRouting(pi);
  const audioBinding = bindAudioProviders(pi, { settingsPath });
  const controller = createReadModeController({
    routing: outputBinding.routing,
    audioProviders: audioBinding.providers,
    persistedTts: persistedTts ?? readPersistedTtsSettings(settingsPath),
    persistedRead: persistedRead ?? readPersistedReadSettings(settingsPath),
  });
  let terminalInputUnsubscribe = null;
  let sessionCtx = null;

  pi.on("session_start", (_event, ctx) => {
    sessionCtx = ctx;
    try { terminalInputUnsubscribe?.(); } catch {}
    terminalInputUnsubscribe = ctx?.ui?.onTerminalInput?.((data) => controller.handleTerminalInput(data, ctx)) || null;
  });

  pi.on("input", (event, ctx) => {
    controller.handleSubmittedText(event?.text, ctx);
    return { action: "continue" };
  });

  pi.on("session_shutdown", async () => {
    try { terminalInputUnsubscribe?.(); } catch {}
    terminalInputUnsubscribe = null;
    await controller.dispose(sessionCtx);
    await outputBinding.release();
    audioBinding.release();
    sessionCtx = null;
  });

  pi.registerCommand("read", {
    description: "Editor-to-speech. /read [on|off|status|text] [provider=azure|openai|daemon|command voice=... daemon_url=helsinki playback=daemon|local pan=-1..1 interrupt=true|false delay=2000 on_delay=true on_send=true]. Daemon playback queues by default; explicit stop cancels owned jobs when supported.",
    handler: async (args, ctx) => {
      try {
        const parsed = parseEnvStyleArgs(String(args || ""));
        rejectSurfaceAuthKeys(parsed.values, "/read", controller.getConfig());
        controller.updateConfig(parsed.values, ctx);
        const action = String(parsed.positionals[0] || "").toLowerCase();
        if (["off", "stop", "disable"].includes(action)) {
          await controller.disable(ctx);
          ctx.ui.notify(`/read off (runtime; startup setting unchanged)${usesDaemonPlayback(controller.getConfig()) ? "; scoped cancellation requested (older daemons may continue)" : ""}`, "info");
          return;
        }
        if (action === "status") {
          ctx.ui.notify(controller.status(), "info");
          return;
        }
        controller.enable(ctx);
        if (["on", "start", "enable"].includes(action) || parsed.positionals.length === 0) {
          ctx.ui.notify(controller.status(), "info");
          return;
        }
        // Compatibility with the original one-shot contract: `/read some words`
        // enables the mode and speaks the positional text immediately.
        await controller.speak(parsed.positionals.join(" "), "command", ctx);
      } catch (error) {
        ctx?.ui?.notify?.(error?.message || String(error), "warning");
      }
    },
  });

  try { pi.readAloud = controller; } catch {}
  };
}

export default createReadAloudExtension();
