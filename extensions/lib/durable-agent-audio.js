// Host-neutral agent audio core for Durable hosts such as pi-daemon (bd-832b7a).
//
// This module owns /tts, /narrate and choice-audio behaviour for a host that
// delivers read-only agent events and per-session durable JSON state. It never
// imports Pi TUI APIs: the TUI extension (extensions/tts-narration.js and
// extensions/choice.js) and the Durable adaptor (extensions/durable/tts.mjs) are
// thin adaptors over the same speech, routing and provider libraries.
//
// Host contract (pi-daemon extension modules):
//   commands.<name>.run(args, ctx)  ctx: { sessionId, conversationId?, notify(text), state? }
//   observe(event, ctx)             ctx: { sessionId, conversationId, state? }
//   state: { get(key) -> Promise<json|undefined>, set(key, json) -> Promise }
// A state handle may close with the session's store; each write uses its own call's handle.
// When a host does not provide `state` yet, an in-process map stands in so the
// commands still work; such settings last until the worker restarts.
//
// Playback is tied to agent events on the host where the session runs. It is
// never tied to whether a client is attached.

import { createPlaces } from "./speech-place.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseEnvStyleArgs, expandEnvReferences } from "./env-args.js";
import { createStyleAutoResolver, formatStyleHistory, isAutoStyle, resolveStyleAutoSettings } from "./tts-style-auto.js";
import { createSpeechRewriter, previewText, resolveRewriteSettings } from "./tts-rewrite.js";
import {
  applyAgentTtsConfig,
  assistantPlainText,
  assistantReasoningSummary,
  assistantToolCalls,
  buildNarrationRequest,
  createAgentSpeechController,
  normalizeNarrationText,
  resolveAgentTtsSettings,
  resolveChoiceSink,
  resolveNarrateSettings,
  resolveNarrationModel,
  speechSink,
  speechSinkShorthand,
  toolResultText,
} from "./tts-narration.js";
import { runPiTextTurn } from "./pi-inference.js";
import { createChoiceSpeaker, formatChoiceIntroduction, normalizeChoices } from "./choice.js";
import { createChoiceKeys, formatColourIntroduction } from "./choice-keys.js";
import { resolveSessionSpeechAssignment, resolveSessionSpeechPolicy } from "./tts-identity.js";
import { DEFAULT_TTS_EMBEDDING, DEFAULT_TTS_VOICE, isAzureSpeechProvider, usesDaemonPlayback, createInterruptiblePcmPlayer } from "./tts.js";
import { speechCredentialStatus } from "./tts-provider-config.js";
import { createSpeechOutputRouting, speechRoutingStatus } from "./speech-output-routing.js";
import { createAudioProviders, rejectSurfaceAuthKeys } from "./audio-providers.js";
import { createSpeechPriority } from "./tts-priority.js";
import { appendTtsFeed } from "./tts-feed.js";
import { ttsFeedEnabled } from "./privacy.js";
import { artifactIdentity } from "./artifact-state.js";
import { callOutput, callOutputFrom, callSpeechOverrides, describeCallOutput, isCallConversation, noteSpeechActivity, setCallOutput } from "./call-audio.js";
import { sessionLabel, speechStreamName } from "./stream-names.js";
import { END_QUIETLY_TOOL, endsQuietly } from "./quiet-turn.js";
import { spokenSessionName } from "./tts-prefix.js";

export const DURABLE_AUDIO_SETTINGS_KEY = "settings";
export const DURABLE_AUDIO_LEDGER_KEY = "spoken";
export const DURABLE_AUDIO_LEDGER_LIMIT = 256;
/** Ledger keys longer than this are stored as a prefix and a hash. */
const MAX_LEDGER_KEY_CHARS = 64;

/**
 * The key a once-only speech claim is stored under. A tool call's id can be hundreds of
 * characters (Copilot's carry an opaque suffix), and the ledger is written whole on each claim:
 * 256 such keys made each write about 115 KB.
 */
export function ledgerKey(key) {
  const text = String(key);
  if (text.length <= MAX_LEDGER_KEY_CHARS) return text;
  return `${text.slice(0, 32)}~${createHash("sha256").update(text).digest("base64url").slice(0, 22)}`;
}

/** The spoken ledger: a Set whose keys are stored short (ledgerKey), however they are asked. */
export class SpokenLedger extends Set {
  add(key) { return super.add(ledgerKey(key)); }
  has(key) { return super.has(ledgerKey(key)); }
  delete(key) { return super.delete(ledgerKey(key)); }
}
export const DURABLE_AUDIO_MAX_SESSIONS = 64;
export const DEFAULT_DURABLE_REPLAY_GRACE_MS = 60_000;
export const ASK_USER_TOOL = "ask_user";
export const NARRATE_PHASES = Object.freeze(["before", "after", "both"]);

const SECRET_KEY = /api_?key|token$|secret|password/i;
const ENV_REFERENCE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const PROVIDER_SPECIFIC_KEYS = ["voice", "model", "lang", "speed", "embedding", "speaker", "speakerprofileid", "speaker_profile_id", "style", "styledegree", "style_degree", "endpoint", "base_url", "baseurl", "api_key", "apikey", "instructions", "pitch", "volume", "role"];
const NARRATE_SPEECH_KEYS = new Set(["provider", "voice", "tts_model", "daemon_url", "daemon_provider", "daemon_sink", "token_file", "playback", "endpoint", "base_url", "lang", "embedding", "instructions", "role", "pitch", "volume", "timeout_ms", "pan", "interrupt", "auth", "az", "resource", "tenant", "subscription", "resource_id"]);
const NARRATE_OWN_KEYS = new Set(["enabled", "on", "model", "phases", "phase", "mode", "speed", "style", "styledegree", "style_degree", "reasoning", "reasoning_summaries", "reasoningsummaries", "prefix", "suffix", "sink", "device"]);

function boolValue(value, name) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} must be on or off`);
}

function optionalBool(value, fallback) {
  try { return value == null || String(value).trim() === "" ? fallback : boolValue(value, "value"); }
  catch { return fallback; }
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const SESSION_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** String variables from a host's per-session environment source. */
function sessionEnvValues(value) {
  return Object.fromEntries(Object.entries(plainObject(value)).filter(([key, entry]) => SESSION_ENV_NAME.test(key) && typeof entry === "string" && !entry.includes("\0")));
}

/** A stable identity for a session environment, without retaining another copy of its values. */
function sessionEnvKey(values) {
  const entries = Object.entries(values).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function persistedSlices(value = {}) {
  return { tts: plainObject(value.tts), narrate: plainObject(value.narrate), choice: plainObject(value.choice) };
}

function normalizePhases(value, name = "/narrate phases") {
  const phase = String(value ?? "").trim().toLowerCase();
  if (!NARRATE_PHASES.includes(phase)) throw new Error(`${name} must be before, after or both`);
  return phase;
}

function phaseEnabled(phases, phase) {
  return phases === "both" || phases === phase;
}

/** Keep only environment references for secrets; literal keys never become durable. */
export function durableSpeechValues(values = {}) {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => !SECRET_KEY.test(key) || ENV_REFERENCE.test(String(value))));
}

/** Short, deterministic spoken description of a tool batch. Never reads arguments aloud. */
export function describeToolBatch(names = [], phase = "before", { failed = [] } = {}) {
  const unique = [...new Set(names.map((name) => String(name || "tool").replace(/[_-]+/g, " ").trim()).filter(Boolean))];
  if (!unique.length) return "";
  const list = unique.length <= 3
    ? unique.length === 1 ? unique[0] : `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}`
    : `${unique.slice(0, 2).join(", ")} and ${unique.length - 2} more tools`;
  if (phase === "before") return `Running ${list}.`;
  const failedNames = [...new Set(failed.map((name) => String(name || "tool").replace(/[_-]+/g, " ").trim()))];
  if (failedNames.length) return `${failedNames.length === 1 ? failedNames[0] : `${failedNames.length} tools`} failed.`;
  return `Finished ${list}.`;
}

/** The assistant message of a message_end event: Durable's `entry.model` or the coding agent's `message`. */
export function eventAssistantMessage(event) {
  if (event?.message?.role === "assistant") return event.message;
  const model = Array.isArray(event?.entry?.model) ? event.entry.model : [];
  for (let i = model.length - 1; i >= 0; i -= 1) if (model[i]?.role === "assistant") return model[i];
  return null;
}

/** A tool_execution_end's result content, for both event shapes (Durable's `entry.model`). */
export function eventToolResult(event) {
  if (event?.result !== undefined) return event.result;
  const model = Array.isArray(event?.entry?.model) ? event.entry.model : [];
  return model.find((message) => message?.role === "toolResult") ?? null;
}

/** Whether a tool_execution_end reported an error, for both event shapes. */
export function eventToolFailed(event) {
  if (event?.isError === true) return true;
  const model = Array.isArray(event?.entry?.model) ? event.entry.model : [];
  if (model.some((message) => message?.isError === true)) return true;
  // Durable omits the entry when the tool task faulted or was orphaned.
  return event?.type === "tool_execution_end" && "entry" in (event || {}) && event.entry == null;
}

function textHash(text) {
  let hash = 0;
  for (const ch of String(text)) hash = (Math.imul(hash, 31) + ch.codePointAt(0)) | 0;
  return (hash >>> 0).toString(36);
}

function messageKey(event, message, text) {
  return String(event?.entry?.id ?? message?.responseId ?? `${message?.timestamp ?? ""}:${textHash(text)}`);
}

function askUserQuestion(args = {}) {
  let choices = [];
  try { choices = normalizeChoices(args?.choices ?? []); } catch {}
  return { question: String(args?.question ?? "").trim(), choices };
}

function askUserIntroduction({ question, choices }) {
  return choices.length ? formatChoiceIntroduction(question, choices, 0) : question;
}

/** Resolve an executable on PATH (or an absolute override) without spawning it. */
export function findExecutable(command, { env = process.env, overrides = {} } = {}) {
  const candidate = overrides[command] || command;
  const check = (path) => { try { accessSync(path, fsConstants.X_OK); return true; } catch { return false; } };
  if (isAbsolute(candidate)) return check(candidate) ? candidate : null;
  for (const dir of String(env.PATH || "").split(delimiter).filter(Boolean)) {
    const full = join(dir, candidate);
    if (check(full)) return full;
  }
  return null;
}

function playbackCommand(config) {
  const backend = String(config.backend || "pulse").trim().toLowerCase();
  if (["pulse", "pulseaudio", "pacat", "paplay", "auto"].includes(backend)) return "pacat";
  if (["sox", "play"].includes(backend)) return "play";
  if (["coreaudio", "ffplay", "ffmpeg"].includes(backend)) return "ffplay";
  return null;
}

/** Problems that would stop speech on this host, as short phrases. Empty when ready. */
export function speechReadiness(config, { env = process.env, executables = {}, which = findExecutable } = {}) {
  const problems = [];
  let credentials = "";
  try { credentials = speechCredentialStatus(config, env); } catch (error) { credentials = `invalid (${error?.message || error})`; }
  if (/missing|invalid/.test(credentials)) problems.push(`credentials ${credentials}`);
  if (["command", "local"].includes(config.provider)) {
    if (!String(config.command || "").trim()) problems.push("provider=command has no command");
  } else if (!usesDaemonPlayback(config)) {
    const command = playbackCommand(config);
    if (command && !which(command, { env, overrides: executables })) problems.push(`playback needs ${command} on PATH`);
  }
  return problems;
}

/** A spawn that maps bare playback commands to packaged absolute paths. */
export function spawnWithExecutables(spawnImpl, executables = {}) {
  return (command, args, options) => spawnImpl(executables[command] || command, args, options);
}

function memoryStateStore(map, sessionId) {
  return {
    async get(key) { const value = map.get(`${sessionId}\0${key}`); return value === undefined ? undefined : JSON.parse(value); },
    async set(key, value) { map.set(`${sessionId}\0${key}`, JSON.stringify(value)); },
  };
}

/**
 * Create the agent audio core for one host process.
 *
 * Options are injection points for tests and adaptors:
 * - `createSpeech({ sessionId, config, env, routing })` returns a controller shaped like
 *   createAgentSpeechController (speak/interrupt/apply/getConfig/setConfig/dispose).
 * - `createChoiceSpeech({ sessionId, env, persisted, routing })` returns { speak, interrupt, dispose }.
 * - `createKeys({ url })` returns { on, ask, tell } (createChoiceKeys): the lit keys that answer a
 *   spoken question, from settings' `choice.keys`, the dash's address. Off without one.
 * - `createRouting({ sessionId, env })` returns a session's speech output routing
 *   (createSpeechOutputRouting): its /tts focus and /tts solo, overlaid on each utterance.
 * - `persistedSettings` is the immutable startup `{ tts, narrate, choice }` slice.
 * - `sessionEnv(ctx)` optionally returns a session's host-owned variables, such as
 *   pi-daemon `sessionEnvFiles`; they overlay `env` for that session only.
 * - `readPersistedSettings(env)` rereads settings special forms with that session environment.
 * - `settingsStamp()` says which version of the settings file is there now. When it changes, each
 *   session reads its defaults again at its next event, so a changed default needs no restart.
 */
const ROUTING_MODES = ["focus", "solo"];

/** A session's saved routing: focus and solo, each on or off. */
function savedRouting(value) {
  const saved = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return { focus: saved.focus === true, solo: saved.solo === true };
}

export function createDurableAgentAudio({
  env = process.env,
  persistedSettings = {},
  createSpeech,
  createChoiceSpeech,
  createKeys = createChoiceKeys,
  createRouting = ({ env: routingEnv = env } = {}) => createSpeechOutputRouting({ env: routingEnv }),
  executables = {},
  spawnImpl,
  which = findExecutable,
  now = Date.now,
  loadedAt = now(),
  replayGraceMs,
  memoryState = new Map(),
  maxSessions = DURABLE_AUDIO_MAX_SESSIONS,
  log = (line) => { try { process.stderr.write(`${line}\n`); } catch {} },
  appendFeed = appendTtsFeed,
  runTextTurn = runPiTextTurn,
  sessionEnv,
  readPersistedSettings,
  settingsStamp = () => "",
} = {}) {
  const startupPersisted = persistedSlices(persistedSettings);
  const graceMs = Number.isFinite(Number(replayGraceMs ?? env.PI_DURABLE_AUDIO_REPLAY_GRACE_MS))
    ? Number(replayGraceMs ?? env.PI_DURABLE_AUDIO_REPLAY_GRACE_MS)
    : DEFAULT_DURABLE_REPLAY_GRACE_MS;
  const audioProviders = createAudioProviders({});
  const playerSpawn = spawnImpl || Object.keys(executables).length ? spawnWithExecutables(spawnImpl || spawn, executables) : undefined;
  // What is known of a server (speech-place.js) is every session's, not asked for each.
  const places = playerSpawn && createPlaces({ spawnImpl: playerSpawn });
  const makePlayer = () => createInterruptiblePcmPlayer({ queue: true, ...(playerSpawn ? { spawnImpl: playerSpawn, places } : {}) });
  // Each session routes its own speech (/tts focus, /tts solo): the worker's environment
  // (PULSE_SERVER, PULSE_SINK) is every session's default, and a session's routing overlays
  // the output of each of its utterances.
  const speechFactory = createSpeech || (({ config, routing, env: speechEnv = env, resolveStyle, rewrite }) => createAgentSpeechController({ env: speechEnv, initialConfig: config, routing, player: makePlayer(), resolveStyle, rewrite }));
  const choiceFactory = createChoiceSpeech || (({ routing, env: choiceEnv = env, persisted = startupPersisted }) => createChoiceSpeaker({ env: choiceEnv, persisted: plainObject(persisted.tts), routing, audioProviders, player: makePlayer() }));

  /** sessionId -> runtime record; bounded, least recently used first. */
  const sessions = new Map();
  const pending = new Set();
  let disposed = false;

  const stamp = () => { try { return String(settingsStamp() ?? ""); } catch { return ""; } };
  const startupStamp = stamp();

  const sessionEnvironment = async (ctx) => {
    const settings = stamp();
    if (typeof sessionEnv !== "function") return { env, persisted: settings === startupStamp ? startupPersisted : persistedFor(env), key: settings };
    let overlay = {};
    try { overlay = sessionEnvValues(await sessionEnv(ctx)); }
    catch (error) { log(`agent-utils durable audio: session environment unavailable: ${error?.message || error}`); }
    return { overlay, key: `${settings} ${sessionEnvKey(overlay)}` };
  };

  const persistedFor = (sessionEnvValue) => {
    if (typeof readPersistedSettings !== "function") return startupPersisted;
    try { return persistedSlices(readPersistedSettings(sessionEnvValue)); }
    catch (error) {
      log(`agent-utils durable audio: session settings unavailable: ${error?.message || error}`);
      return startupPersisted;
    }
  };

  const defaults = (sessionEnvValue, persisted) => {
    const tts = resolveAgentTtsSettings({ env: sessionEnvValue, persisted: persisted.tts, audioProviders });
    const narrate = resolveNarrateSettings({ env: sessionEnvValue, persisted: persisted.narrate });
    let phases = "before";
    try { phases = normalizePhases(sessionEnvValue.PI_NARRATE_PHASES ?? persisted.narrate.phases ?? "before", "PI_NARRATE_PHASES"); } catch {}
    return {
      config: tts.config,
      // Narration's and spoken choices' own sinks from settings; a session's /narrate sink= and
      // /tts choices_sink= are saved over them, so a later settings change still reaches sessions
      // that never set their own.
      sinks: { narrate: narrate.sink, choices: resolveChoiceSink(sessionEnvValue, persisted.choice) },
      // Don't freeze the shared speaker label when saving a voice, sink or priority.
      ttsPrefix: { separator: tts.prefix, named: tts.prefixWithSessionName },
      tts: { enabled: tts.enabled, suffix: tts.suffix, choices: optionalBool(sessionEnvValue.PI_CHOICE_SPEECH_ENABLED, optionalBool(persisted.choice.speechEnabled, true)), speech: {} },
      narrate: { enabled: narrate.enabled, phases, model: narrate.model, speed: narrate.speed, style: narrate.style, styleDegree: narrate.styleDegree, reasoningSummaries: narrate.reasoningSummaries, prefix: narrate.prefix, suffix: narrate.suffix },
    };
  };

  const stateFor = (ctx) => {
    const store = ctx?.state;
    if (store && typeof store.get === "function" && typeof store.set === "function") return { store, durable: true };
    return { store: memoryStateStore(memoryState, String(ctx?.sessionId ?? "default")), durable: false };
  };

  /**
   * The store a call writes through: its own ctx's durable state, else the session's latest.
   * A host's state handle is bound to the session's current store (pi-daemon: its Harness),
   * which closes when the session idles out and reopens as a new one. A handle kept from an
   * earlier call then fails with "Session is closed" (bd-963c23), so a write never reuses it
   * when the call at hand brings its own.
   */
  const storeFor = (session, ctx) => {
    const current = stateFor(ctx);
    return current.durable ? current.store : session.store;
  };

  const disposeEntry = (record) => {
    void Promise.resolve(record.loading).then((loaded) => {
      loaded?.priority.cancel();
      try { loaded?.speech?.dispose?.(); loaded?.choices?.dispose?.(); } catch {}
      void Promise.resolve(loaded?.routing?.shutdown?.()).catch(() => {});
    }).catch(() => {});
  };

  const evict = () => {
    while (sessions.size > maxSessions) {
      const [oldest, record] = sessions.entries().next().value;
      sessions.delete(oldest);
      disposeEntry(record);
    }
  };

  const loadSession = async (ctx, knownEnvironment) => {
    const sessionId = String(ctx?.sessionId ?? "default");
    const environment = knownEnvironment ?? await sessionEnvironment(ctx);
    let entry = sessions.get(sessionId);
    if (entry) {
      sessions.delete(sessionId);
      // A rewritten session environment, or changed settings, change that session's defaults and voice.
      if (entry.envKey !== environment.key) {
        disposeEntry(entry);
        return loadSession(ctx, environment);
      }
      sessions.set(sessionId, entry);
      const session = await entry.loading;
      // A host may begin passing durable state after the first event; prefer it.
      const current = stateFor(ctx);
      if (!session.durable && current.durable) { sessions.delete(sessionId); return loadSession(ctx, environment); }
      // The newest handle for writes without a ctx of their own; the one kept may be closed.
      if (current.durable) session.store = current.store;
      if (typeof ctx?.cwd === "string" && ctx.cwd) session.cwd = ctx.cwd;
      if (ctx?.modelRegistry && session.styleRef) session.styleRef.registry = ctx.modelRegistry;
      if (typeof ctx?.env?.all === "function" && session.styleRef) session.styleRef.variables = ctx.env;
      refreshLabel(session, ctx);
      return session;
    }
    entry = { envKey: environment.key, loading: (async () => {
      const { store, durable } = stateFor(ctx);
      const sessionEnvValue = environment.overlay ? { ...env, ...environment.overlay } : environment.env;
      const persisted = environment.overlay ? persistedFor(sessionEnvValue) : environment.persisted;
      const base = defaults(sessionEnvValue, persisted);
      let saved = {};
      let ledger = [];
      try { saved = plainObject(await store.get(DURABLE_AUDIO_SETTINGS_KEY)); } catch (error) { log(`agent-utils durable audio: state read failed: ${error?.message || error}`); }
      try { const value = await store.get(DURABLE_AUDIO_LEDGER_KEY); ledger = Array.isArray(value) ? value.map(String) : Array.isArray(value?.ids) ? value.ids.map(String) : []; } catch {}
      const tts = { ...base.tts, ...plainObject(saved.tts) };
      // Older workers copied the fleet separator on every save. Keep custom
      // introductions (including explicit silence) but inherit a copied default.
      if (tts.prefix === ": " && tts.prefixWithSessionName === undefined && base.ttsPrefix.named) delete tts.prefix;
      tts.speech = durableSpeechValues(plainObject(saved.tts?.speech));
      tts.routing = savedRouting(saved.tts?.routing);
      const narrate = { ...base.narrate, ...plainObject(saved.narrate) };
      if (!NARRATE_PHASES.includes(narrate.phases)) narrate.phases = base.narrate.phases;
      let config = base.config;
      try { if (Object.keys(tts.speech).length) config = applyAgentTtsConfig(config, tts.speech, sessionEnvValue); }
      catch (error) { log(`agent-utils durable audio: saved speech settings ignored: ${error?.message || error}`); }
      config = assignSessionVoice(config, sessionId, tts.speech, resolveSessionSpeechPolicy(persisted.tts, sessionEnvValue));
      const routing = createRouting({ sessionId, env: sessionEnvValue });
      // style=auto: a classifier picks each line's style with the models of the latest event's
      // ctx (pi-daemon's info.modelRegistry with classify; tts-style-auto.js).
      // Rich delivery's ssml runs as the session's own tools would: with its variables (pi-daemon's
      // ctx.env.all(): the profile's env files and the session's own), where the classifier's keys
      // are; the worker's environment has none.
      const styleRef = { registry: ctx?.modelRegistry, variables: typeof ctx?.env?.all === "function" ? ctx.env : undefined, session: null };
      const childEnv = async () => {
        let variables = {};
        try { variables = styleRef.variables ? sessionEnvValues(await styleRef.variables.all()) : {}; }
        catch (error) { log(`agent-utils durable audio: session variables unavailable for speech commands: ${error?.message || error}`); }
        return { ...sessionEnvValue, ...variables };
      };
      const styleAuto = createStyleAutoResolver({
        settings: resolveStyleAutoSettings(persisted.tts?.styleAuto, sessionEnvValue),
        env: childEnv,
        getRegistry: () => styleRef.registry,
        onIssue: (reason) => { if (styleRef.session) report(styleRef.session, "style=auto", new Error(`${reason.replace(/^style=auto: /, "")}; speaking in the voice's own manner`)); },
      });
      // The session's rewrite profile (tts-rewrite.js; /tts rewrite=NAME): each line rewritten
      // before its style is decided, run with the session's variables as ssml is, in its directory.
      const rewriter = createSpeechRewriter({
        settings: resolveRewriteSettings(persisted.tts?.rewrite, sessionEnvValue),
        env: childEnv,
        vars: () => ({ PI_TTS_SESSION_NAME: styleRef.session ? spokenName(styleRef.session) : "" }),
        cwd: () => styleRef.session?.cwd,
        initial: typeof tts.rewrite === "string" ? tts.rewrite : undefined,
        onIssue: (reason) => { if (styleRef.session) report(styleRef.session, "tts rewrite", new Error(reason)); },
      });
      const session = {
        sessionId,
        cwd: typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : undefined,
        env: sessionEnvValue,
        persisted,
        store,
        durable,
        tts,
        narrate,
        // What the session saved, and what that and the defaults gave: saveSettings keeps the rest out.
        own: {
          tts: { saved: Object.fromEntries(Object.entries(plainObject(saved.tts)).filter(([key]) => key in tts)), loaded: { ...tts } },
          narrate: { saved: plainObject(saved.narrate), loaded: { ...narrate } },
        },
        sinks: base.sinks,
        ttsPrefix: base.ttsPrefix,
        routing,
        speech: speechFactory({ sessionId, config, env: sessionEnvValue, routing, resolveStyle: (text, speechConfig, options) => styleAuto.resolve(text, speechConfig, options), rewrite: (text, options) => rewriter.rewrite(text, options) }),
        styleRef,
        styleAuto,
        rewriter,
        priority: createSpeechPriority({ settings: persisted.tts?.priority, initial: tts.priority, keepContext: rewriter.usesContext, getRegistry: () => styleRef.registry }),
        choices: null,
        ledger: new SpokenLedger(ledger.slice(-DURABLE_AUDIO_LEDGER_LIMIT)),
        batches: new Map(),
        // Side completions narrating tool batches: a newer batch (or the final answer)
        // supersedes older ones, as in TUI narration.
        generation: 0,
        inflight: new Set(),
        lastError: null,
        reported: new Set(),
      };
      styleRef.session = session;
      // Its name (or a short id) in the Pulse names of its speech: /tts:harbour.
      session.label = sessionLabel({ sessionId });
      try { session.name = String(await ctx?.getSessionName?.() ?? "").trim(); session.label = sessionLabel({ name: session.name, sessionId }); session.labelAt = now(); } catch {}
      // The session's saved focus and solo, as before the worker restarted.
      for (const mode of ROUTING_MODES) {
        if (!tts.routing[mode]) continue;
        try { await routing.setMode(mode, true, routingOptions(session)); }
        catch (error) {
          session.lastError = `/tts ${mode}: ${error?.message || error}`;
          log(`agent-utils durable audio: /tts ${mode} not restored: ${error?.message || error}`);
        }
      }
      return session;
    })() };
    sessions.set(sessionId, entry);
    evict();
    try { return await entry.loading; }
    catch (error) { if (sessions.get(sessionId) === entry) sessions.delete(sessionId); throw error; }
  };

  /** Re-read a session's name now and then (a rename shows in its next speech). */
  const refreshLabel = (session, ctx) => {
    if (typeof ctx?.getSessionName !== "function" || now() - (session.labelAt ?? 0) < 60_000) return;
    session.labelAt = now();
    Promise.resolve()
      .then(() => ctx.getSessionName())
      .then((name) => { session.name = String(name ?? "").trim(); session.label = sessionLabel({ name, sessionId: session.sessionId }); }, () => {});
  };

  /** How a rewrite profile names the session (PI_TTS_SESSION_NAME): its name, else its directory. */
  const spokenName = (session) => spokenSessionName(session.name) || (session.cwd ? basename(session.cwd) : "") || session.label || "";

  const replyPrefix = (session, callReply = false) => {
    const { prefix, prefixWithSessionName } = session.tts;
    const named = prefixWithSessionName ?? (prefix === undefined && session.ttsPrefix.named);
    const separator = prefix ?? session.ttsPrefix.separator;
    if (!named) return separator;
    // Calls already identify the speaker. The optional prefix rewrite also
    // supplies the name itself. Never read the mixer's fallback session id.
    if (callReply || session.rewriter.current().name === "prefix") return "";
    const env = session.env;
    const agent = env.CACO_AGENT_NAME || env.CACO_SHORT_NAME || env.CACOPHONY_AGENT_NAME;
    // Only fall back to a directory for an agent worktree or managed
    // agent, never announce a personal working directory or home address.
    const worktree = session.cwd && (env.CACO_AGENT_ID || env.CACOPHONY_AGENT_ID || env.CACOPHONY_AGENT
      || session.cwd.includes("/pi-daemon/worktrees/")
      || /\/\.(?:herdr|pi)\/worktrees\/[^/]+\/[^/]+\/?$/.test(session.cwd));
    const name = spokenSessionName(session.name) || agent || (worktree && session.cwd !== env.HOME ? basename(session.cwd) : "");
    return name ? name + separator : "";
  };

  const assignSessionVoice = (config, sessionId, speechValues, speechPolicy) => {
    const assignment = resolveSessionSpeechAssignment(sessionId, speechPolicy);
    const explicitVoice = ["voice", "embedding", "speaker", "speakerprofileid", "speaker_profile_id"].some((key) => Object.hasOwn(speechValues, key));
    return {
      ...config,
      // As TUI /tts: the session's pool voice over the configured default (settings or
      // PI_TTS_VOICE), so concurrent sessions sound apart; a voice chosen for the session wins.
      ...(isAzureSpeechProvider(config.provider) && assignment.voice && !explicitVoice ? { voice: assignment.voice, embedding: null } : {}),
      pan: config.pan !== undefined ? config.pan : assignment.pan,
      panSource: config.pan !== undefined ? config.panSource || "explicit" : "session",
    };
  };

  /** What a session's routing needs to switch focus or solo on. */
  const routingOptions = (session) => ({
    base: { ...(session.speech.getConfig?.() ?? {}), env: session.env },
    focus: plainObject(session.persisted.tts.focus),
    identity: { session: session.sessionId },
  });

  /**
   * One group's settings to save: what was saved before, what a command changed, and what it named
   * (`/tts off` is the session's own even where that is the default today). The rest follows
   * settings.json: choosing a voice does not keep that day's narration model too.
   */
  const ownSettings = ({ saved, loaded }, current, named) => Object.fromEntries(Object.entries(current)
    .filter(([key, value]) => value !== undefined && (key in saved || named.includes(key) || !isDeepStrictEqual(value, loaded[key]))));

  const saveSettings = async (session, ctx, named = {}) => {
    const narrate = ownSettings(session.own.narrate, session.narrate, named.narrate ?? []);
    const tts = { ...ownSettings(session.own.tts, session.tts, named.tts ?? []), speech: durableSpeechValues(session.tts.speech), routing: session.tts.routing };
    await storeFor(session, ctx).set(DURABLE_AUDIO_SETTINGS_KEY, { version: 1, tts, narrate });
    session.own = { tts: { saved: tts, loaded: { ...session.tts } }, narrate: { saved: narrate, loaded: { ...session.narrate } } };
  };

  /** The names `/tts default` and `/narrate default` take, and the settings each lets go of. */
  const LET_GO = {
    tts: { on: ["enabled"], voice: ["voice", "embedding", "speaker", "speakerprofileid", "speaker_profile_id"], style: ["style", "styledegree", "style_degree"], choices: ["choices"], choices_sink: ["choicesSink"], prefix: ["prefix", "prefixWithSessionName"], suffix: ["suffix"], priority: ["priority"], rewrite: ["rewrite"] },
    narrate: { on: ["enabled"], phases: ["phases"], model: ["model"], speed: ["speed"], style: ["style", "styleDegree"], reasoning: ["reasoningSummaries"], sink: ["sink"], prefix: ["prefix"], suffix: ["suffix"] },
  };

  /**
   * `/tts default [NAME…]`, `/narrate default [NAME…]`: the session lets go of its own settings and
   * follows settings.json again. Focus and solo are not settings: they stay. A name under /tts that
   * is not listed is one of the voice's own (sink, speed, style, volume, pan …).
   */
  const letGo = async (session, group, names, ctx) => {
    const known = LET_GO[group];
    const saved = { tts: { ...session.own.tts.saved }, narrate: { ...session.own.narrate.saved } };
    const speech = { ...plainObject(saved.tts.speech) };
    if (!names.length) {
      if (group === "narrate") saved.narrate = {};
      else saved.tts = { routing: saved.tts.routing };
    }
    for (const name of names) {
      const keys = known[name] ?? (group === "tts" && Object.hasOwn(speech, name) ? [name] : undefined);
      if (!keys && !(group === "tts" && /^[a-z_]+$/.test(name))) throw new Error(`default: unknown setting '${name}': ${Object.keys(known).join(", ")}`);
      for (const key of keys ?? []) { delete saved[group][key]; if (group === "tts") delete speech[key]; }
    }
    saved.tts.speech = names.length || group === "narrate" ? speech : {};
    await storeFor(session, ctx).set(DURABLE_AUDIO_SETTINGS_KEY, { version: 1, ...saved });
    // Load it again from what is left: its defaults, its pool voice.
    const entry = sessions.get(session.sessionId);
    if (entry) { sessions.delete(session.sessionId); disposeEntry(entry); }
    return loadSession(ctx);
  };

  /** Claim a once-only speech key. Persisted before speaking: at most once across restarts. */
  const claim = async (session, key, ctx) => {
    if (session.ledger.has(key)) return false;
    session.ledger.add(key);
    while (session.ledger.size > DURABLE_AUDIO_LEDGER_LIMIT) session.ledger.delete(session.ledger.values().next().value);
    try { await storeFor(session, ctx).set(DURABLE_AUDIO_LEDGER_KEY, [...session.ledger]); }
    catch (error) { log(`agent-utils durable audio: ledger write failed: ${error?.message || error}`); }
    return true;
  };

  const report = (session, kind, error) => {
    const message = error?.message || String(error);
    session.lastError = { kind, message, at: now() };
    if (session.reported.has(kind)) return;
    session.reported.add(kind);
    log(`agent-utils durable audio (${session.sessionId}) ${kind}: ${message}`);
  };

  const track = (promise) => {
    const tracked = Promise.resolve(promise).finally(() => pending.delete(tracked));
    pending.add(tracked);
    return tracked;
  };

  /** sessionId -> speech requests queued or playing; voice input mutes while any are (bd-6ffaf9). */
  const speaking = new Map();
  const whileSpeaking = (session, promise) => {
    const id = session.sessionId;
    speaking.set(id, (speaking.get(id) ?? 0) + 1);
    // A call's hang-up timer counts the agent's speech as activity (voice.mjs reads it).
    noteSpeechActivity(id, now());
    return Promise.resolve(promise).finally(() => {
      noteSpeechActivity(id, now());
      const left = (speaking.get(id) ?? 1) - 1;
      if (left > 0) speaking.set(id, left); else speaking.delete(id);
    });
  };
  /** Speech while a /call asks for it: its sink and pan, and on even if /tts is off. */
  const callSpeaks = (session) => callOutput(session.sessionId)?.tts === true;

  // The node's speech feed (~/.local/state/agent-utils/tts/speech.jsonl), as
  // interactive Pi writes it: `ag tts` and ag dash's TTS panel read it. One
  // record per candidate, even when priority filters it or playback fails.
  const recordFeed = (session, kind, text, decision) => {
    if (!ttsFeedEnabled(session.env)) return;
    // Named as the session's media shares are (durable-media): a configured agent
    // name, else `pi-daemon-<directory>`, so ag shows one agent per session.
    const place = session.cwd ? basename(session.cwd) : "";
    const identity = artifactIdentity(null, {
      cwd: session.cwd,
      sessionManager: { getSessionId: () => session.sessionId, getSessionName: () => (place ? `pi-daemon-${place}` : undefined) },
    }, session.env);
    track(Promise.resolve()
      .then(() => appendFeed({ ...identity, text, kind, ...decision }, { env: session.env }))
      .catch((error) => report(session, "tts feed", error)));
  };

  /** A line of `kind`, its prefix and suffix said around it once it is rewritten (tts-rewrite.js). */
  const speak = (session, kind, text, overrides = {}, conversationId) => {
    const body = String(text ?? "");
    if (disposed || !body.trim()) return;
    const own = kind === "tts" ? session.tts : session.narrate;
    const callReply = kind === "tts" && isCallConversation(session.sessionId, conversationId);
    const affix = { prefix: kind === "tts" ? replyPrefix(session, callReply) : own.prefix || "", suffix: own.suffix || "" };
    const record = metadata => recordFeed(session, kind, `${affix.prefix}${body}${affix.suffix}`, metadata);
    const play = context => {
      if (disposed) return;
      const rewriteInfo = session.rewriter.plan(context);
      track(whileSpeaking(session, Promise.resolve()
        .then(() => session.speech.speak(body, { ...(rewriteInfo && { rewriteInfo }), ...overrides, ...callSpeechOverrides(callOutput(session.sessionId)), affix, speechKind: kind, streamName: speechStreamName(kind, session.label) })))
        .then((result) => { for (const warning of result?.warnings || []) report(session, `${kind} daemon`, new Error(warning)); })
        .catch((error) => report(session, kind, error)));
    };
    const decision = session.priority.submit(kind, body, record, play, { callReply, matchPriority: session.rewriter.matchesPriority() });
    if (decision) track(decision.catch(error => report(session, "priority", error)));
  };

  /**
   * A sentence about a tool batch from a side completion with the narration model, as TUI
   * narration makes (bd-06d998), when the host offers the profile's models (pi-daemon's
   * `info.modelRegistry`). Empty when it cannot, failed or was superseded: callers fall back.
   */
  const inferNarration = async (session, ctx, phase, calls, results = []) => {
    const registry = ctx?.modelRegistry;
    if (!registry || typeof registry.find !== "function" || typeof registry.complete !== "function") return "";
    let model;
    try { model = resolveNarrationModel(registry, session.narrate.model); }
    catch (error) { report(session, "narrate model", error); return ""; }
    const controller = new AbortController();
    session.inflight.add(controller);
    try {
      const request = buildNarrationRequest({ phase, calls, results });
      const response = await runTextTurn(ctx, { model, ...request, signal: controller.signal, abortedMessage: "narration superseded" });
      return controller.signal.aborted ? "" : normalizeNarrationText(response?.text, phase, response?.stopReason);
    } catch (error) {
      if (!controller.signal.aborted) report(session, "narrate inference", error);
      return "";
    } finally {
      session.inflight.delete(controller);
    }
  };

  const supersedeNarration = (session) => {
    session.generation += 1;
    for (const controller of session.inflight) { try { controller.abort(); } catch {} }
    session.inflight.clear();
  };

  // One per dash address, so that all sessions know when it can't be reached.
  const keysAt = new Map();
  const keysFor = (session) => {
    const url = String(session.env.PI_CHOICE_KEYS ?? session.persisted?.choice?.keys ?? "").trim();
    if (!url) return null;
    if (!keysAt.has(url)) keysAt.set(url, createKeys({ url }));
    const keys = keysAt.get(url);
    return keys.on ? keys : null;
  };

  /** Read a question, by colour where its keys can light. */
  const speakQuestion = async (session, asked, intro) => {
    const keys = asked.choices.length ? keysFor(session) : null;
    const lit = keys ? await keys.ask(session.sessionId, asked.choices) : null;
    if (!lit) return speakChoice(session, intro);
    const spoken = formatColourIntroduction(asked.question, asked.choices, lit.colours);
    let began = false;
    const onPlay = (ms) => {
      began = true;
      track(keys.tell(lit.id, { at: spoken.at(ms ?? 0) }));
    };
    const heard = await speakChoice(session, spoken.text, { onPlay });
    // Muted, or it failed before a word: nobody knows the colours.
    if (!began) await keys.tell(lit.id, { stop: true });
    return heard;
  };

  const speakChoice = (session, text, call = {}) => {
    if (disposed || !String(text || "").trim()) return;
    recordFeed(session, "choices", String(text));
    session.choices ||= choiceFactory({ sessionId: session.sessionId, env: session.env, persisted: session.persisted, routing: session.routing });
    try { session.choices.assignSession?.({ sessionManager: { getSessionId: () => session.sessionId } }); } catch {}
    const sink = choicesSink(session);
    return track(whileSpeaking(session, Promise.resolve().then(() => session.choices.speak(text, { ...call, ...(sink ? { device: sink } : {}), ...callSpeechOverrides(callOutput(session.sessionId)), streamName: speechStreamName("choices", session.label) }))).catch((error) => report(session, "choices", error)));
  };

  // A kind's own sink: the session's (/narrate sink=, /tts choices_sink=; "tts" plays where /tts
  // plays), else settings'. A live call's output still wins (speak, speakChoice).
  const ownSink = (session, saved, kind) => (saved !== undefined ? speechSink(saved) : session.sinks?.[kind]);
  const narrateSink = (session) => { try { return ownSink(session, session.narrate.sink, "narrate"); } catch { return undefined; } };
  const choicesSink = (session) => { try { return ownSink(session, session.tts.choicesSink, "choices"); } catch { return undefined; } };
  const sinkNote = (session, saved, kind) => {
    const sink = kind === "narrate" ? narrateSink(session) : choicesSink(session);
    return `${sink ?? "as /tts"}${saved === undefined && sink !== undefined ? " (settings)" : ""}`;
  };

  const narrateOverrides = (session) => ({
    ...(narrateSink(session) ? { device: narrateSink(session) } : {}),
    ...(session.narrate.speed ? { speed: session.narrate.speed } : {}),
    ...(session.narrate.style ? { style: session.narrate.style } : {}),
    ...(session.narrate.styleDegree ? { styleDegree: session.narrate.styleDegree } : {}),
  });

  const stale = (message) => {
    const timestamp = Number(message?.timestamp);
    return graceMs >= 0 && Number.isFinite(timestamp) && timestamp > 0 && timestamp < loadedAt - graceMs;
  };

  const onMessageEnd = async (session, event, ctx) => {
    session.priority.conversation(ctx.conversationId ?? event.entry?.conversationId);
    for (const item of Array.isArray(event.entry?.model) ? event.entry.model : [event.message]) session.priority.observeUser(item);
    const message = eventAssistantMessage(event);
    if (!message) return;
    const calls = assistantToolCalls(message);
    // Nothing to report: neither this reply nor a line still being made for the turn is spoken.
    if (endsQuietly(calls)) return supersedeNarration(session);
    const text = assistantPlainText(message);
    const key = messageKey(event, message, text);
    const narratedCalls = calls.filter((call) => call.name !== ASK_USER_TOOL);
    let batch;
    if (session.narrate.enabled && narratedCalls.length) {
      supersedeNarration(session);
      batch = { key, calls: narratedCalls, results: new Map(), generation: session.generation, before: null };
      for (const call of narratedCalls) session.batches.set(call.id, batch);
    } else if (session.narrate.enabled && text) {
      supersedeNarration(session); // the final answer wins over stale narration
    }
    const speakTts = (session.tts.enabled || callSpeaks(session)) && text && !(session.narrate.enabled && narratedCalls.length);
    const narrateBefore = session.narrate.enabled && narratedCalls.length && phaseEnabled(session.narrate.phases, "before");
    if (!speakTts && !narrateBefore) return;
    // Tool starts covered by this message's line are marked with the same write.
    if (narrateBefore) for (const call of narratedCalls) session.ledger.add(`start:${call.id}`);
    if (stale(message)) { await claim(session, `message:${key}`, ctx); return; }
    if (!await claim(session, `message:${key}`, ctx)) return;
    if (speakTts) speak(session, "tts", text, {}, ctx.conversationId ?? event.entry?.conversationId);
    if (narrateBefore) {
      // The main model's own words first (reasoning summary, preamble); else a side completion
      // describes the batch; the deterministic sentence only when that is unavailable.
      const reasoning = session.narrate.reasoningSummaries ? normalizeNarrationText(assistantReasoningSummary(message), "before") : "";
      const native = reasoning || normalizeNarrationText(text, "before");
      if (native) {
        speak(session, "narrate", native, narrateOverrides(session));
        return;
      }
      const fallback = describeToolBatch(narratedCalls.map((call) => call.name), "before");
      const generation = session.generation;
      // Never awaited: the observer holds the session's event stream.
      const before = track(inferNarration(session, ctx, "before", narratedCalls).then((line) => {
        if (generation !== session.generation) return;
        speak(session, "narrate", line || fallback, narrateOverrides(session));
      }));
      if (batch) batch.before = before;
    }
  };

  const onToolStart = async (session, event, ctx) => {
    const id = String(event?.toolCallId ?? "");
    const name = String(event?.toolName ?? "");
    if (name === ASK_USER_TOOL) {
      if (!session.tts.choices) return;
      const asked = askUserQuestion(event?.args);
      const intro = askUserIntroduction(asked);
      if (!intro || !await claim(session, `ask:${id}`, ctx)) return;
      track(speakQuestion(session, asked, intro));
      return;
    }
    // A script can emit many nested starts at once. Its batch already
    // owns narration; children aren't missing top-level assistant turns.
    if (event.parentToolCallId || name === END_QUIETLY_TOOL) return;
    // A tool whose assistant message was coalesced away still gets a before line.
    if (!session.narrate.enabled || !phaseEnabled(session.narrate.phases, "before") || !id) return;
    if (session.batches.has(id) || session.ledger.has(`start:${id}`)) return;
    if (!await claim(session, `start:${id}`, ctx)) return;
    speak(session, "narrate", describeToolBatch([name], "before"), narrateOverrides(session));
  };

  const onToolEnd = async (session, event, ctx) => {
    const id = String(event?.toolCallId ?? "");
    const batch = session.batches.get(id);
    if (!batch) return;
    const failed = eventToolFailed(event);
    batch.results.set(id, {
      name: String(event?.toolName ?? batch.calls.find((call) => call.id === id)?.name ?? "tool"),
      failed,
      isError: failed,
      text: toolResultText(eventToolResult(event)),
    });
    if (batch.results.size < batch.calls.length) return;
    for (const call of batch.calls) session.batches.delete(call.id);
    if (!session.narrate.enabled || !phaseEnabled(session.narrate.phases, "after")) return;
    if (!await claim(session, `after:${batch.key}`, ctx)) return;
    const results = [...batch.results.values()];
    const fallback = describeToolBatch(results.map((result) => result.name), "after", { failed: results.filter((result) => result.failed).map((result) => result.name) });
    const generation = batch.generation ?? session.generation;
    // After the batch's before line, a side completion summarizes the outcome; never awaited.
    track(Promise.resolve(batch.before).catch(() => {}).then(async () => {
      if (generation !== session.generation) return;
      const line = await inferNarration(session, ctx, "after", batch.calls, results);
      if (generation !== session.generation) return;
      speak(session, "narrate", line || fallback, narrateOverrides(session));
    }));
  };

  async function observe(event, ctx = {}) {
    if (disposed || !event || typeof event !== "object") return;
    const type = event.type;
    if (!["message_end", "tool_execution_start", "tool_execution_end"].includes(type)) return;
    let session;
    try { session = await loadSession(ctx); } catch (error) { log(`agent-utils durable audio: session load failed: ${error?.message || error}`); return; }
    if (!session.tts.enabled && !callSpeaks(session) && !session.narrate.enabled && !(type === "tool_execution_start" && event.toolName === ASK_USER_TOOL && session.tts.choices)) return;
    if (type === "message_end") return onMessageEnd(session, event, ctx);
    if (type === "tool_execution_start") return onToolStart(session, event, ctx);
    return onToolEnd(session, event, ctx);
  }

  const optional = (value) => value == null || value === "" ? "none" : String(value);

  const readinessNote = (session) => {
    const problems = speechReadiness(session.speech.getConfig(), { env: session.env, executables, which });
    return problems.length ? ` · warning: speech unavailable on this host (${problems.join("; ")}); events will be skipped quietly` : "";
  };

  const lastErrorNote = (session) => session.lastError ? ` · last-error:${session.lastError.kind}: ${session.lastError.message}` : "";
  const scopeNote = (session) => `scope:session${session.durable ? "" : " (in-memory: host has no durable state)"}`;

  const ttsStatus = (session, { check = false, conversationId } = {}) => {
    const config = session.speech.getConfig();
    let credentials = "";
    try { credentials = speechCredentialStatus(config, session.env, { includeInterrupt: !session.speech.playbackStatus }); } catch {}
    return [
      `tts:${session.tts.enabled ? "on" : "off"}`,
      `provider:${config.providerName && config.providerName !== config.provider ? `${config.providerName}(${config.provider})` : config.provider}`,
      `voice:${optional(config.voice)}`,
      `speed:${optional(config.speed)}`,
      `rewrite:${session.rewriter.describe()}`,
      session.priority.describe(),
      isCallConversation(session.sessionId, conversationId) ? "call replies:all" : "",
      ...(isAutoStyle(config.style) ? [`style:${session.styleAuto?.describe() ?? "auto"}`] : config.style ? [`style:${config.style}`] : []),
      `pan:${optional(config.pan == null ? null : Number(config.pan).toFixed(2))}`,
      credentials,
      session.speech.playbackStatus?.(),
      `output:${usesDaemonPlayback(config) ? `daemon/${config.daemonSink || "server-default"}` : `${config.backend}/${optional(config.device)}`}`,
      `choices:${session.tts.choices ? "on" : "off"}`,
      `choices_sink:${sinkNote(session, session.tts.choicesSink, "choices")}`,
      // A live /call's output wins over the settings above until the call ends; a client's
      // (pi-client /stt or /ptt, through /tts overlay) until it stops.
      callOutput(session.sessionId, "call") ? `call:${describeCallOutput(callOutput(session.sessionId, "call"))} (until the call ends)` : "",
      callOutput(session.sessionId, "client") ? `overlay:${describeCallOutput(callOutput(session.sessionId, "client"))} (until /tts overlay off)` : "",
      `prefix:${replyPrefix(session, isCallConversation(session.sessionId, conversationId)) ? "set" : "none"}`,
      `suffix:${session.tts.suffix ? "set" : "none"}`,
      scopeNote(session),
    ].filter(Boolean).join(" · ") + (check ? readinessNote(session) : "") + lastErrorNote(session);
  };

  const narrateStatus = (session, { check = false } = {}) => [
    `narrate:${session.narrate.enabled ? "on" : "off"}`,
    `phases:${session.narrate.phases}`,
    `model:${session.narrate.model || "default"}`,
    `speed:${session.narrate.speed ?? "tts"}`,
    `style:${isAutoStyle(session.narrate.style) ? session.styleAuto?.describe() ?? "auto" : session.narrate.style ?? "tts"}`,
    `styledegree:${session.narrate.styleDegree ?? "tts"}`,
    `reasoning-summaries:${session.narrate.reasoningSummaries ? "prefer" : "off"}`,
    `prefix:${session.narrate.prefix ? "set" : "none"}`,
    `suffix:${session.narrate.suffix ? "set" : "none"}`,
    `sink:${sinkNote(session, session.narrate.sink, "narrate")}`,
    "lines:agent preamble, else the narration model (when the host offers models), else tool names",
    scopeNote(session),
  ].join(" · ") + (check ? readinessNote(session) : "") + lastErrorNote(session);

  const reply = (ctx, text) => {
    try { ctx?.notify?.(text); } catch {}
    return text;
  };

  const applySpeechValues = (session, values, surface) => {
    if (!Object.keys(values).length) return;
    rejectSurfaceAuthKeys(values, surface, session.speech.getConfig());
    const before = session.speech.getConfig();
    session.speech.apply(values);
    const after = session.speech.getConfig();
    const providerOf = (config) => config.providerName || config.provider;
    if (providerOf(before) !== providerOf(after)) for (const key of PROVIDER_SPECIFIC_KEYS) delete session.tts.speech[key];
    session.tts.speech = durableSpeechValues({ ...session.tts.speech, ...values });
  };

  // Save only explicit session overrides, so default follows settings across restarts.
  const choosePriority = (session, value) => {
    const own = session.priority.choose(value);
    if (own === undefined) delete session.tts.priority; else session.tts.priority = own;
  };

  const chooseRewrite = (session, name) => {
    session.rewriter.choose(name);
    const own = session.rewriter.own();
    if (own === undefined) delete session.tts.rewrite; else session.tts.rewrite = own;
  };

  const useHarryVoice = (session) => {
    session.speech.setConfig({ ...session.speech.getConfig(), voice: DEFAULT_TTS_VOICE, embedding: DEFAULT_TTS_EMBEDDING });
    session.tts.speech = { ...session.tts.speech, voice: DEFAULT_TTS_VOICE, embedding: DEFAULT_TTS_EMBEDDING };
  };

  async function runTts(args, ctx = {}) {
    const session = await loadSession(ctx);
    const raw = String(args ?? "").trim();
    const simple = raw.toLowerCase();
    try {
      if (/^(focus|solo)(?:\s|$)/.test(simple)) {
        // This session's speech only: the focus sink, or a sink of its own.
        const [mode, action, ...extra] = simple.split(/\s+/);
        if (extra.length || (action && !["on", "off", "toggle", "status"].includes(action))) throw new Error(`Usage: /tts ${mode} [on|off|toggle|status]`);
        if (action === "status") return reply(ctx, speechRoutingStatus(session.routing.snapshot()));
        const state = await session.routing.setMode(mode, action === "on" ? true : action === "off" ? false : undefined, routingOptions(session));
        session.tts.routing = { focus: !!state.focus, solo: !!state.solo };
        await saveSettings(session, ctx);
        return reply(ctx, speechRoutingStatus(state));
      }
      if (simple === "status") return reply(ctx, ttsStatus(session, { check: true, conversationId: ctx.conversationId }));
      if (/^default(?:\s|$)/.test(simple)) return reply(ctx, ttsStatus(await letGo(session, "tts", simple.split(/\s+/).slice(1), ctx), { conversationId: ctx.conversationId }));
      if (simple === "styles") return reply(ctx, formatStyleHistory(session.styleAuto?.history() ?? []));
      if (/^preview(?:\s|$)/i.test(raw)) {
        // What the session's rewrite profile makes of a line, without speaking it.
        const sample = raw.replace(/^preview\s*/i, "");
        if (!sample.trim()) throw new Error("Usage: /tts preview TEXT");
        return reply(ctx, previewText(session.rewriter, sample, await session.rewriter.rewrite(sample, session.priority.context())));
      }
      if (/^priority(?:\s|$)/i.test(raw)) {
        if (simple === "priority") return reply(ctx, session.priority.list());
        choosePriority(session, simple.replace(/^priority\s+/, ""));
        await saveSettings(session, ctx);
        return reply(ctx, session.priority.describe());
      }
      if (/^rewrite(?:\s|$)/i.test(raw)) {
        // /tts rewrite: the profiles; /tts rewrite NAME: the session's own (default: settings').
        // Whether the session speaks stays as it was.
        const parts = raw.split(/\s+/).slice(1);
        if (parts.length > 1) throw new Error("Usage: /tts rewrite [NAME|default]");
        if (!parts.length) return reply(ctx, session.rewriter.list());
        chooseRewrite(session, parts[0]);
        await saveSettings(session, ctx);
        return reply(ctx, `rewrite:${session.rewriter.describe()} · ${scopeNote(session)}`);
      }
      if (/^overlay(?:\s|$)/.test(simple)) {
        // A client's speech output while its own voice input runs (pi-client's local /stt and
        // /ptt with sink=, pan= or an alias): `/tts overlay sink=… pan=… tts=on|off`, `/tts overlay off`.
        // Sent by pi-client at each start and stop: not kept as a chat entry (pi-daemon #598).
        ctx.keep?.(false);
        const parsed = parseEnvStyleArgs(raw.replace(/^overlay\s*/i, ""));
        const verb = String(parsed.positionals[0] ?? "").toLowerCase();
        if (parsed.positionals.length > 1 || (verb && verb !== "off")) throw new Error("Usage: /tts overlay sink=NAME pan=-1..1 tts=on|off, or /tts overlay off");
        const unknown = Object.keys(parsed.values).find((key) => !["sink", "pan", "tts"].includes(key));
        if (unknown) throw new Error(`overlay: unknown setting '${unknown}'`);
        const output = verb === "off" ? null : callOutputFrom(parsed.values, "overlay");
        if (verb !== "off" && !output) throw new Error("Usage: /tts overlay sink=NAME pan=-1..1 tts=on|off, or /tts overlay off");
        setCallOutput(session.sessionId, output, "client");
        return reply(ctx, output ? `overlay:${describeCallOutput(output)} (until /tts overlay off)` : "overlay:off");
      }
      if (simple === "off") {
        session.tts.enabled = false;
        session.priority.cancel("tts");
        await saveSettings(session, ctx, { tts: ["enabled"] });
        await session.speech.interrupt({ kind: "tts" });
        return reply(ctx, `tts:off · ${scopeNote(session)}`);
      }
      // /tts p0 … p3: /tts sink=vsink_agent_tts_p0 … p3.
      const shorthand = speechSinkShorthand(simple);
      // What the command says of /tts itself, so that it is kept though it is the default.
      const named = !raw || simple === "on" ? ["enabled"] : [];
      if (simple === "harry" || simple === "--harry") useHarryVoice(session);
      else if (shorthand !== undefined) applySpeechValues(session, { sink: shorthand }, "/tts");
      else if (raw && simple !== "on") {
        const parsed = parseEnvStyleArgs(raw);
        if (parsed.positionals.length) throw new Error(`/tts: unexpected argument '${parsed.positionals[0]}'`);
        const { prefix, suffix, choices, choices_sink, rewrite, priority, prefix_with_session_name, prefixwithsessionname, ...speechValues } = parsed.values;
        if (priority !== undefined) choosePriority(session, priority);
        if (rewrite !== undefined) chooseRewrite(session, rewrite);
        if (choices_sink !== undefined) {
          // Empty: settings' again; "tts": where /tts plays.
          if (String(choices_sink).trim() === "") delete session.tts.choicesSink;
          else { speechSink(choices_sink, "choices_sink"); session.tts.choicesSink = String(choices_sink).trim(); }
        }
        const nameAsked = prefix_with_session_name ?? prefixwithsessionname;
        const useName = nameAsked === undefined ? undefined : boolValue(nameAsked, "/tts prefix_with_session_name");
        for (const [key, value] of Object.entries({ prefix, suffix, choices })) if (value !== undefined) named.push(key);
        if (useName !== undefined || prefix !== undefined) named.push("prefixWithSessionName");
        if (prefix !== undefined) {
          session.tts.prefix = expandEnvReferences(prefix, session.env, "/tts prefix");
          // A literal introduction replaces the shared one, never doubles it.
          session.tts.prefixWithSessionName = false;
        }
        if (useName !== undefined) session.tts.prefixWithSessionName = useName;
        if (suffix !== undefined) session.tts.suffix = expandEnvReferences(suffix, session.env, "/tts suffix");
        if (choices !== undefined) session.tts.choices = boolValue(choices, "/tts choices");
        applySpeechValues(session, speechValues, "/tts");
      }
      session.tts.enabled = true;
      session.reported.clear();
      session.lastError = null;
      await saveSettings(session, ctx, { tts: named });
      // A live /call's sink wins until hang-up: say so, and how to move the call's speech.
      const call = callOutput(session.sessionId, "call");
      const output = (shorthand !== undefined || /(?:^|\s)(?:sink|device)=/.test(raw)) && call?.sink !== undefined
        ? `\nThis session is on a call: its speech stays on ${call.sink} until hang-up. /call sink=NAME moves it for the call; this /tts setting applies after.`
        : "";
      return reply(ctx, ttsStatus(session, { check: true, conversationId: ctx.conversationId }) + output);
    } catch (error) {
      return reply(ctx, `/tts: ${String(error?.message || error).replace(/^\/tts:\s*/, "")}`);
    }
  }

  async function runNarrate(args, ctx = {}) {
    const session = await loadSession(ctx);
    const raw = String(args ?? "").trim();
    const simple = raw.toLowerCase();
    // What the command says, so that it is kept though it is the default.
    let named = ["enabled"];
    try {
      if (simple === "status") return reply(ctx, narrateStatus(session, { check: true }));
      if (/^default(?:\s|$)/.test(simple)) return reply(ctx, narrateStatus(await letGo(session, "narrate", simple.split(/\s+/).slice(1), ctx)));
      if (simple === "off") {
        session.narrate.enabled = false;
        session.batches.clear();
        supersedeNarration(session);
        session.priority.cancel("narrate");
        await saveSettings(session, ctx, { narrate: ["enabled"] });
        await session.speech.interrupt({ kind: "narrate" });
        return reply(ctx, narrateStatus(session));
      }
      if (simple === "harry" || simple === "--harry") { useHarryVoice(session); session.narrate.enabled = true; }
      else if (NARRATE_PHASES.includes(simple)) { session.narrate.phases = simple; session.narrate.enabled = true; named.push("phases"); }
      else if (!raw || simple === "on") session.narrate.enabled = true;
      else {
        const parsed = parseEnvStyleArgs(raw);
        if (parsed.positionals.length) throw new Error(`/narrate: unexpected argument '${parsed.positionals[0]}'`);
        const values = parsed.values;
        for (const key of Object.keys(values)) {
          if (key === "text" || key === "text_enabled") throw new Error(`/narrate: ${key}= is not available in Durable sessions`);
          if (!NARRATE_SPEECH_KEYS.has(key) && !NARRATE_OWN_KEYS.has(key)) throw new Error(`/narrate: unknown setting '${key}'`);
        }
        const next = {};
        const phases = values.phases ?? values.phase ?? values.mode;
        if (phases !== undefined) next.phases = normalizePhases(phases);
        if (values.speed !== undefined) {
          const speed = Number(values.speed);
          if (!Number.isFinite(speed) || speed <= 0) throw new Error("/narrate: speed must be greater than zero");
          next.speed = speed;
        }
        if (values.model !== undefined) {
          const model = String(values.model).trim();
          if (!/^[^/\s]+\/\S+$/.test(model)) throw new Error("/narrate: model must be provider/id");
          next.model = model;
        }
        if (values.style !== undefined) next.style = String(values.style).trim() || undefined;
        const degreeRaw = values.styledegree ?? values.style_degree;
        if (degreeRaw !== undefined) {
          const degree = Number(degreeRaw);
          if (!Number.isFinite(degree) || degree < 0.01 || degree > 2) throw new Error("/narrate: styledegree must be between 0.01 and 2");
          next.styleDegree = degree;
        }
        const reasoning = values.reasoning_summaries ?? values.reasoningsummaries ?? values.reasoning;
        if (reasoning !== undefined) next.reasoningSummaries = boolValue(reasoning, "/narrate reasoning_summaries");
        const sinkValue = values.sink ?? values.device;
        if (sinkValue !== undefined) {
          // Empty: settings' again; "tts": where /tts plays.
          if (String(sinkValue).trim() === "") next.sink = undefined;
          else { speechSink(sinkValue, "sink"); next.sink = String(sinkValue).trim(); }
        }
        if (values.prefix !== undefined) next.prefix = expandEnvReferences(values.prefix, session.env, "/narrate prefix");
        if (values.suffix !== undefined) next.suffix = expandEnvReferences(values.suffix, session.env, "/narrate suffix");
        named = Object.keys(next);
        if (values.enabled !== undefined || values.on !== undefined) named.push("enabled");
        next.enabled = values.enabled !== undefined ? boolValue(values.enabled, "/narrate enabled")
          : values.on !== undefined ? boolValue(values.on, "/narrate on") : true;
        const speechValues = Object.fromEntries(Object.entries(values).filter(([key]) => NARRATE_SPEECH_KEYS.has(key)).map(([key, value]) => [key === "tts_model" ? "model" : key, value]));
        applySpeechValues(session, speechValues, "/narrate");
        session.narrate = { ...session.narrate, ...next };
        if (session.narrate.sink === undefined) delete session.narrate.sink;
      }
      if (!session.narrate.enabled) { session.priority.cancel("narrate"); session.batches.clear(); await session.speech.interrupt({ kind: "narrate" }); }
      session.reported.clear();
      session.lastError = null;
      await saveSettings(session, ctx, { narrate: named });
      return reply(ctx, narrateStatus(session, { check: session.narrate.enabled }));
    } catch (error) {
      return reply(ctx, `/narrate: ${String(error?.message || error).replace(/^\/narrate:\s*/, "")}`);
    }
  }

  const commands = {
    tts: {
      description: "Speak this session's final assistant messages on the daemon host. /tts [on|off|status|default [NAME…]|styles|priority [p0…p3|default]|rewrite [NAME]|preview TEXT|harry|key=value …]; rewrite=NAME picks the session's rewrite profile (a pipe, model or priority map from settings: tts-friendly, summary, …; default: settings'); /tts preview TEXT shows what a line becomes; /tts default lets go of the session's own settings (or only the named: on, voice, speed, style, sink, choices, prefix, suffix, priority, rewrite); style=auto lets a classifier pick each line's style (/tts styles: what the latest lines got); sink= plays it there (/tts p0 … p3: sink=vsink_agent_tts_p0 … p3); choices=on|off speaks ask_user questions, choices_sink= on a sink of their own (\"tts\": as /tts; empty: settings'); prefix=/suffix= wrap speech; /tts focus|solo [on|off|toggle|status] routes this session's speech to the focus sink, or a sink of its own; /tts overlay sink= pan= tts= | off is a client's output while its voice input runs.",
      run: runTts,
    },
    narrate: {
      description: "Speak short lines about this session's tool work on the daemon host. /narrate [on|off|status|default [NAME…]|before|after|both|key=value …] (phases=, speed=, style= (auto: a classifier picks each line's), styledegree=, reasoning_summaries=, prefix=, suffix=, sink= its own Pulse sink: \"tts\" plays where /tts plays, empty returns to settings'; /narrate default lets go of the session's own settings, or only the named).",
      run: runNarrate,
    },
  };

  return {
    commands,
    observe,
    memoryState,
    loadedAt,
    /** Settle every in-flight speech request (tests and orderly shutdown). */
    async idle() { while (pending.size) await Promise.allSettled([...pending]); },
    // Only share route information with the call mixer, never provider configuration.
    async speechRoute(sessionId) {
      const session = await sessions.get(String(sessionId))?.loading;
      if (!session) return;
      const { device, server } = session.speech.getConfig();
      const routing = session.routing.snapshot();
      const route = routing.soloOutput ?? routing.focusOutput;
      return { server, device, routed: route?.sink ?? route?.device };
    },
    /** Whether a session's speech is queued or playing (voice input mutes meanwhile). */
    isSpeaking(sessionId) { return (speaking.get(String(sessionId)) ?? 0) > 0; },
    /** Stop what a session says and is about to say: a person holds push-to-talk. Its settings stay. */
    async hush(sessionId) {
      const session = await sessions.get(String(sessionId))?.loading;
      if (!session) return;
      session.priority.cancel();
      session.batches.clear();
      await Promise.all([session.speech.interrupt(), session.choices?.interrupt?.()]);
    },
    async dispose() {
      disposed = true;
      const loaded = await Promise.allSettled([...sessions.values()].map((entry) => entry.loading));
      sessions.clear();
      for (const result of loaded) {
        if (result.status !== "fulfilled") continue;
        result.value.priority.cancel();
        try { await result.value.speech?.dispose?.(); } catch {}
        try { await result.value.choices?.dispose?.(); } catch {}
        try { await result.value.routing?.shutdown?.(); } catch {}
      }
    },
  };
}

