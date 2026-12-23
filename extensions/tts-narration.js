// /tts + /narrate automatic voice output (bd-93503c).
//
// /tts speaks every finalized plain assistant text block verbatim through the
// shared direct-Azure path. /narrate asynchronously summarizes complete tool
// batches before/after with a cheap model and queues tagged custom context for
// the next user turn without triggering or steering the active agent.

import { expandEnvReferences, parseEnvStyleArgs } from "./lib/env-args.js";
import { createStyleAutoResolver, formatStyleHistory, isAutoStyle, resolveStyleAutoSettings } from "./lib/tts-style-auto.js";
import { createSpeechRewriter, previewText, resolveRewriteSettings } from "./lib/tts-rewrite.js";
import { runPiTextTurn } from "./lib/pi-inference.js";
import {
  DEFAULT_NARRATION_MODEL,
  TOOL_SUMMARY_CUSTOM_TYPE,
  assistantPlainText,
  assistantReasoningSummary,
  assistantToolCalls,
  buildNarrationRequest,
  createAgentSpeechController,
  normalizeNarrationText,
  resolveAgentTtsSettings,
  resolveNarrateSettings,
  resolveNarrationModel,
  speechSink,
  speechSinkShorthand,
  toolResultText,
} from "./lib/tts-narration.js";
import { callOutput, callSpeechOverrides, describeCallOutput } from "./lib/call-audio.js";
import { LOCAL_VOICE_OUTPUT_KEY } from "./lib/voice-settings.js";
import { sessionLabel, speechStreamName } from "./lib/stream-names.js";
import {
  readPersistedNarrateSettings,
  readPersistedTtsSettings,
} from "./lib/tts-settings.js";
import { createSessionRuntimeSettings } from "./lib/session-runtime-settings.js";
import { rejectSurfaceAuthKeys, bindAudioProviders } from "./lib/audio-providers.js";
import { resolveSessionSpeechAssignment, resolveSessionSpeechPolicy, sessionSpeechIdentity } from "./lib/tts-identity.js";
import { fallbackSessionLabel, speechPrefix, spokenSessionName } from "./lib/tts-prefix.js";
import { DEFAULT_TTS_EMBEDDING, DEFAULT_TTS_VOICE, isAzureSpeechProvider, usesDaemonPlayback } from "./lib/tts.js";
import { speechCredentialStatus } from "./lib/tts-provider-config.js";
import { bindSpeechOutputRouting, speechRoutingStatus } from "./lib/speech-output-routing.js";
import { createSpeechPriority } from "./lib/tts-priority.js";
import { appendTtsFeed } from "./lib/tts-feed.js";
import { endsQuietly } from "./lib/quiet-turn.js";
import { ttsFeedEnabled } from "./lib/privacy.js";
import { artifactIdentity } from "./lib/artifact-state.js";

function boolValue(value, name) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} must be on or off`);
}

function source(value, envKey, env) {
  if (value !== undefined && value !== null && value !== "") return "override";
  return env[envKey] ? "env" : "missing";
}

function formatTtsStatus(enabled, speech, env, enabledSource = "runtime", { prefix = "", suffix = "", styleAuto, rewriter } = {}) {
  const config = speech.getConfig();
  const optional = (value) => value == null || value === "" ? "none" : String(value);
  return [
    `tts:${enabled ? "on" : "off"}`,
    `enabled-source:${enabledSource}`,
    `provider:${config.providerName && config.providerName !== config.provider ? `${config.providerName}(${config.provider})` : config.provider}`,
    `command:${config.command ? "set" : "none"}`,
    `voice:${optional(config.voice)}`,
    `pan:${optional(config.pan == null ? null : Number(config.pan).toFixed(2))}`,
    `lang:${optional(config.lang)}`,
    `speed:${optional(config.speed)}`,
    `rewrite:${rewriter ? rewriter.describe() : "off"}`,
    `style:${isAutoStyle(config.style) && styleAuto ? styleAuto.describe() : optional(config.style)}`,
    `styledegree:${optional(config.styleDegree)}${isAutoStyle(config.style) ? " (auto's strongest)" : ""}`,
    `embedding:${config.embedding ? "set" : "none"}`,
    `endpoint:${source(config.endpoint, "AZURE_SPEECH_ENDPOINT", env)}`,
    speechCredentialStatus(config, env, { includeInterrupt: !speech.playbackStatus }),
    ...(speech.playbackStatus ? [speech.playbackStatus()] : []),
    `output:${usesDaemonPlayback(config) ? `daemon/${config.daemonSink || "server-default"}` : `${config.backend}/${optional(config.device)}`}`,
    // Local /stt or /ptt with sink=, pan= or an alias: its output wins until it stops.
    ...(callOutput(LOCAL_VOICE_OUTPUT_KEY) ? [`voice:${describeCallOutput(callOutput(LOCAL_VOICE_OUTPUT_KEY))} (until /stt or /ptt stops)`] : []),
    `prefix:${prefix ? "set" : "none"}`,
    `suffix:${suffix ? "set" : "none"}`,
    "stream:/tts",
    ...(speech.routingStatus?.() ? [speechRoutingStatus(speech.routingStatus())] : []),
  ].join(" · ");
}

export function createTtsNarrationExtension({
  env = process.env,
  speech,
  runTextTurn = runPiTextTurn,
  settingsPath,
  persistedSettings,
  runtimeSettings,
  appendFeed = appendTtsFeed,
} = {}) {
  return function ttsNarrationExtension(pi) {
    pi.registerFlag?.("harry", { description: "Use Harry's TTS embedding while retaining deterministic session pan", type: "boolean", default: false });
    const harryFlag = pi.getFlag?.("harry") === true;
    const persistedTts = persistedSettings?.tts ?? readPersistedTtsSettings(settingsPath);
    const persistedNarrate = persistedSettings?.narrate ?? readPersistedNarrateSettings(settingsPath);
    const audioBinding = bindAudioProviders(pi, { settingsPath });
    const resolvedTts = resolveAgentTtsSettings({ env, persisted: persistedTts, audioProviders: audioBinding.providers });
    const resolvedNarrate = resolveNarrateSettings({ env, persisted: persistedNarrate });
    const outputBinding = bindSpeechOutputRouting(pi, { env });
    // style=auto (/tts or /narrate): a classifier picks each line's style, with the models of the
    // latest ctx that spoke (tts-style-auto.js).
    let styleRegistry;
    let styleCtx;
    const styleAuto = createStyleAutoResolver({
      settings: resolveStyleAutoSettings(persistedTts.styleAuto, env),
      env,
      getRegistry: () => styleRegistry,
      onIssue: (reason) => { try { styleCtx?.ui?.notify?.(`${reason}; speaking in the voice's own manner`, "warning"); } catch {} },
    });
    // The session's rewrite profile (tts-rewrite.js; /tts rewrite=NAME): each line rewritten before
    // its style is decided, in the session's directory, with its name as PI_TTS_SESSION_NAME.
    const fallbackNames = new Map();
    const spokenName = () => {
      const named = spokenSessionName(pi.getSessionName?.());
      if (named) return named;
      const cwd = styleCtx?.cwd || process.cwd();
      if (!fallbackNames.has(cwd)) fallbackNames.set(cwd, fallbackSessionLabel(cwd));
      return fallbackNames.get(cwd);
    };
    const rewriter = createSpeechRewriter({
      settings: resolveRewriteSettings(persistedTts.rewrite, env),
      env,
      vars: () => ({ PI_TTS_SESSION_NAME: spokenName() }),
      cwd: () => styleCtx?.cwd,
      onIssue: (reason) => { try { styleCtx?.ui?.notify?.(reason, "warning"); } catch {} },
    });
    const priority = createSpeechPriority({ settings: persistedTts.priority, keepContext: rewriter.usesContext, getRegistry: () => styleRegistry });
    const speechController = speech || createAgentSpeechController({ env, initialConfig: resolvedTts.config, routing: outputBinding.routing, resolveStyle: (text, config, options) => styleAuto.resolve(text, config, options), rewrite: (text, options) => rewriter.rewrite(text, options) });
    const setRoutingMode = (mode, enabled, ctx) => outputBinding.routing.setMode(mode, enabled, {
      base: { ...speechController.getConfig(), env }, focus: persistedTts.focus ?? {}, identity: artifactIdentity(pi, ctx, env),
    });
    const sessionSpeechPolicy = resolveSessionSpeechPolicy(persistedTts, env);
    let sessionSpeechAssignment = null;
    let ttsEnabled = resolvedTts.enabled;
    let ttsEnabledSource = resolvedTts.enabledSource;
    let ttsPrefix = expandEnvReferences(resolvedTts.prefix, env, "/tts prefix");
    let ttsPrefixWithSessionName = resolvedTts.prefixWithSessionName;
    let ttsSuffix = expandEnvReferences(resolvedTts.suffix, env, "/tts suffix");
    let narrateEnabled = resolvedNarrate.enabled;
    let narrateEnabledSource = resolvedNarrate.enabledSource;
    let narrationModel = resolvedNarrate.model;
    let narrationModelSource = resolvedNarrate.modelSource;
    let narrationSpeed = resolvedNarrate.speed;
    let narrationSpeedSource = resolvedNarrate.speedSource;
    let narrationStyle = resolvedNarrate.style;
    let narrationStyleSource = resolvedNarrate.styleSource;
    let narrationStyleDegree = resolvedNarrate.styleDegree;
    let narrationStyleDegreeSource = resolvedNarrate.styleDegreeSource;
    let narrationTextEnabled = resolvedNarrate.textEnabled;
    let narrationTextEnabledSource = resolvedNarrate.textEnabledSource;
    let narrationReasoningSummaries = resolvedNarrate.reasoningSummaries;
    let narrationReasoningSummariesSource = resolvedNarrate.reasoningSummariesSource;
    let narrationPrefix = expandEnvReferences(resolvedNarrate.prefix, env, "/narrate prefix");
    let narrationPrefixWithSessionName = resolvedNarrate.prefixWithSessionName;
    let narrationSuffix = expandEnvReferences(resolvedNarrate.suffix, env, "/narrate suffix");
    // Narration's own sink: the session's (/narrate sink=, "tts" for where /tts plays), else settings'.
    let narrationSinkSetting;
    const narrationSink = () => {
      if (narrationSinkSetting === undefined) return resolvedNarrate.sink;
      try { return speechSink(narrationSinkSetting); } catch { return undefined; }
    };
    const localVoiceOutput = () => callOutput(LOCAL_VOICE_OUTPUT_KEY);

    const effectivePrefix = (configuredPrefix, enabled, ctx) => speechPrefix({
      enabled,
      configuredPrefix,
      sessionName: pi.getSessionName?.(),
      cwd: ctx?.cwd,
    });

    // Session-durable runtime overrides (bd-4dd60f). `/tts on` is scoped to this
    // session, not written to settings.json — but a `/restart` does not end the
    // session, so the toggle has to survive one. Accumulated k=v speech values
    // are stored raw and replayed through the same `apply()` the command uses,
    // so restore cannot drift from the live path.
    const durable = runtimeSettings || createSessionRuntimeSettings(pi);
    let ttsSpeechValues = {};
    const providerIdentity = () => { const c = speechController.getConfig(); return c.providerName || c.provider; };
    let rememberedProvider = providerIdentity();

    const rememberTts = (patch) => { try { durable.merge("tts", patch); } catch {} };
    const rememberNarrate = (patch) => { try { durable.merge("narrate", patch); } catch {} };

    const rememberTtsSpeechValues = (values) => {
      if (!values || Object.keys(values).length === 0) return;
      const provider = providerIdentity();
      if (provider !== rememberedProvider) {
        for (const key of ["voice", "model", "lang", "speed", "embedding", "speaker", "speakerprofileid", "speaker_profile_id", "style", "styledegree", "style_degree", "endpoint", "base_url", "baseurl", "api_key", "apikey", "instructions", "pitch", "volume", "role"]) delete ttsSpeechValues[key];
        rememberedProvider = provider;
      }
      // Runtime secrets must never become durable session entries. Keep only
      // environment references (resolved afresh on restore), not literal keys.
      ttsSpeechValues = Object.fromEntries(Object.entries({ ...ttsSpeechValues, ...values }).filter(([key, value]) => !/api_?key|token$|secret|password/i.test(key) || /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(String(value))));
      rememberTts({ speech: ttsSpeechValues });
    };

    pi.on?.("session_start", (_event, ctx) => {
      let saved = {};
      try { saved = durable.restore(ctx) || {}; } catch {}

      const tts = saved.tts || {};
      priority.reset(tts.priority);
      if (tts.speech && typeof tts.speech === "object") {
        // Preserve legacy session intent; an explicitly named audio connection
        // takes precedence at request admission without rewriting history.
        ttsSpeechValues = { ...tts.speech };
        try { speechController.apply(ttsSpeechValues); } catch {}
        rememberedProvider = providerIdentity();
      }
      if (typeof tts.prefix === "string") ttsPrefix = tts.prefix;
      if (typeof tts.prefixWithSessionName === "boolean") ttsPrefixWithSessionName = tts.prefixWithSessionName;
      if (typeof tts.suffix === "string") ttsSuffix = tts.suffix;
      rewriter.choose(null);
      if (typeof tts.rewrite === "string") { try { rewriter.choose(tts.rewrite); } catch {} }
      if (typeof tts.enabled === "boolean") {
        ttsEnabled = tts.enabled;
        ttsEnabledSource = "session";
      }

      const narrate = saved.narrate || {};
      if (typeof narrate.model === "string") { narrationModel = narrate.model; narrationModelSource = "session"; }
      if (typeof narrate.speed === "number") { narrationSpeed = narrate.speed; narrationSpeedSource = "session"; }
      if (typeof narrate.style === "string") { narrationStyle = narrate.style || undefined; narrationStyleSource = "session"; }
      if (typeof narrate.styleDegree === "number") { narrationStyleDegree = narrate.styleDegree; narrationStyleDegreeSource = "session"; }
      if (typeof narrate.textEnabled === "boolean") { narrationTextEnabled = narrate.textEnabled; narrationTextEnabledSource = "session"; }
      if (typeof narrate.reasoningSummaries === "boolean") { narrationReasoningSummaries = narrate.reasoningSummaries; narrationReasoningSummariesSource = "session"; }
      if (typeof narrate.prefix === "string") narrationPrefix = narrate.prefix;
      if (typeof narrate.prefixWithSessionName === "boolean") narrationPrefixWithSessionName = narrate.prefixWithSessionName;
      if (typeof narrate.suffix === "string") narrationSuffix = narrate.suffix;
      if (typeof narrate.sink === "string") narrationSinkSetting = narrate.sink || undefined;
      if (typeof narrate.enabled === "boolean") { narrateEnabled = narrate.enabled; narrateEnabledSource = "session"; }

      sessionSpeechAssignment = resolveSessionSpeechAssignment(sessionSpeechIdentity(ctx, env), sessionSpeechPolicy);
      const current = speechController.getConfig();
      const assigned = {
        ...current,
        ...(harryFlag
          ? { voice: DEFAULT_TTS_VOICE, embedding: DEFAULT_TTS_EMBEDDING }
          : isAzureSpeechProvider(current.provider) && sessionSpeechAssignment.voice ? { voice: sessionSpeechAssignment.voice, embedding: null } : {}),
        pan: current.pan !== undefined ? current.pan : sessionSpeechAssignment.pan,
        panSource: current.pan !== undefined ? current.panSource || "explicit" : "session",
      };
      if (typeof speechController.setConfig === "function") speechController.setConfig(assigned);
      else if (typeof speechController.apply === "function") speechController.apply({ voice: assigned.voice, embedding: assigned.embedding });
    });

    try {
      pi.ttsNarration = {
        isEnabled: () => ttsEnabled,
        isNarrateEnabled: () => narrateEnabled,
        getRoutingState: () => outputBinding.routing.snapshot(),
        setRoutingMode,
      };
    } catch {}
    let lastPlainKey = null;
    let nextBatchId = 1;
    let narrationGeneration = 0;
    const callToBatch = new Map();
    const activeNarrations = new Set();
    const warned = new Set();

    const warnOnce = (kind, error, ctx) => {
      if (warned.has(kind)) return;
      warned.add(kind);
      try { ctx?.ui?.notify?.(`${kind}: ${error?.message || String(error)}`, "warning"); } catch {}
    };

    const ttsStatus = (...args) => `${formatTtsStatus(...args)} · ${priority.describe()}`;
    const feedWrites = new Set();
    /** A line, its prefix and suffix (`affix`) said around it once it is rewritten. */
    const speakBestEffort = (text, ctx, kind = "tts", overrides = {}, affix = { prefix: "", suffix: "" }) => {
      if (ctx?.modelRegistry) styleRegistry = ctx.modelRegistry;
      if (ctx) styleCtx = ctx;
      const speechKind = kind === "tts" ? "tts" : "narrate";
      const record = metadata => {
        if (!ttsFeedEnabled(env)) return;
        const identity = artifactIdentity(pi, ctx, env);
        const pending = Promise.resolve().then(() => appendFeed({ ...identity, text: `${affix.prefix}${text}${affix.suffix}`, kind: speechKind, ...metadata }, { env }))
          .catch((error) => warnOnce("tts feed", error, ctx))
          .finally(() => feedWrites.delete(pending));
        feedWrites.add(pending);
      };
      const decision = priority.submit(speechKind, text, record, context => {
        const rewriteInfo = rewriter.plan(context);
        // Publish speaking state on the shared extension bus so presentation
        // extensions (Pi graphics editor glow) can react to agent speech.
        const emitSpeech = (state) => { try { pi.events?.emit?.("agent-utils:speech", { state, kind: speechKind, chars: String(text || "").length, at: Date.now() }); } catch {} };
        emitSpeech("start");
        // Narration on its own sink; local /stt or /ptt's output (sink=, pan=) over every kind.
        const own = speechKind === "narrate" && narrationSink() ? { device: narrationSink() } : {};
        // `/tts:mac-utils`: the session's name (or a short id) in the mixer.
        let label = "";
        try { label = sessionLabel({ name: pi.getSessionName?.(), sessionId: ctx?.sessionManager?.getSessionId?.() }); } catch {}
        void speechController.speak(text, { ...(rewriteInfo && { rewriteInfo }), ...own, ...overrides, ...callSpeechOverrides(localVoiceOutput()), affix, speechKind, streamName: speechStreamName(speechKind, label) })
          .then(result => { for (const warning of result?.warnings || []) warnOnce("tts daemon", new Error(warning), ctx); })
          .catch((error) => warnOnce(kind, error, ctx))
          .finally(() => emitSpeech("end"));
      }, { matchPriority: rewriter.matchesPriority() });
      if (decision) {
        feedWrites.add(decision);
        void decision.catch(error => warnOnce("priority", error, ctx)).finally(() => feedWrites.delete(decision));
      }
    };

    const supersedeNarrationWork = ({ clearBatches = false } = {}) => {
      narrationGeneration += 1;
      for (const controller of activeNarrations) { try { controller.abort(); } catch {} }
      activeNarrations.clear();
      if (clearBatches) callToBatch.clear();
    };

    const stopNarrationWork = () => supersedeNarrationWork({ clearBatches: true });

    const publishNarration = (batch, phase, text, ctx, model, source = "generated") => {
      if (!text) return "";
      if (narrationTextEnabled) {
        pi.sendMessage({
          customType: TOOL_SUMMARY_CUSTOM_TYPE,
          content: `[tool summary][${phase}] ${text}`,
          display: true,
          details: { phase, source, batchId: batch.id, model, toolNames: batch.calls.map((call) => call.name) },
        }, { deliverAs: "nextTurn", triggerTurn: false });
      }
      speakBestEffort(text, ctx, "narrate speech", {
        ...(narrationSpeed ? { speed: narrationSpeed } : {}),
        ...(narrationStyle ? { style: narrationStyle } : {}),
        ...(narrationStyleDegree ? { styleDegree: narrationStyleDegree } : {}),
      }, { prefix: effectivePrefix(narrationPrefix, narrationPrefixWithSessionName, ctx), suffix: narrationSuffix });
      return text;
    };

    const narratePhase = async (batch, phase, ctx) => {
      const generation = batch.generation;
      if (!narrateEnabled || batch.cancelled || generation !== narrationGeneration) return "";
      let model;
      try { model = resolveNarrationModel(ctx?.modelRegistry, narrationModel); }
      catch (error) { warnOnce("narrate model", error, ctx); return ""; }
      const controller = new AbortController();
      activeNarrations.add(controller);
      try {
        const request = buildNarrationRequest({ phase, calls: batch.calls, results: batch.results });
        const response = await runTextTurn(ctx, {
          model,
          ...request,
          signal: controller.signal,
          abortedMessage: "narration superseded",
        });
        if (!narrateEnabled || generation !== narrationGeneration || controller.signal.aborted) return "";
        const text = normalizeNarrationText(response.text, phase, response.stopReason);
        if (!text) return "";
        return publishNarration(batch, phase, text, ctx, response.model);
      } catch (error) {
        if (!controller.signal.aborted && narrateEnabled) warnOnce("narrate", error, ctx);
        return "";
      } finally {
        activeNarrations.delete(controller);
      }
    };

    const startToolBatch = (calls, ctx, nativeBefore = null) => {
      if (!narrateEnabled || !calls.length) return;
      // A newer tool batch supersedes still-running summaries from an older one.
      // Tool execution itself remains untouched; only best-effort narration is
      // aborted. The shared speech controller separately enforces one playback.
      supersedeNarrationWork({ clearBatches: true });
      const batch = { id: `tools-${nextBatchId++}`, generation: narrationGeneration, calls, results: [], resultIds: new Set(), cancelled: false, before: null };
      for (const call of calls) callToBatch.set(call.id, batch);
      // Fire and retain the promise, but never return it from the Pi hook: tool
      // preflight/execution proceeds immediately. Post narration chains behind it
      // only to preserve audible before→after ordering.
      batch.before = nativeBefore?.text
        ? Promise.resolve(publishNarration(batch, "before", nativeBefore.text, ctx, nativeBefore.model, nativeBefore.source))
        : narratePhase(batch, "before", ctx);
    };

    pi.registerMessageRenderer?.(TOOL_SUMMARY_CUSTOM_TYPE, (message, _options, theme) => ({
      render: (width) => [theme.fg("dim", String(message.content || "").slice(0, width))],
      invalidate() {},
    }));

    pi.on("message_end", (event, ctx) => {
      const message = event?.message;
      priority.observeUser(message);
      const calls = assistantToolCalls(message);
      // Nothing to report: neither this reply nor a line still being made for the turn is spoken.
      if (endsQuietly(calls)) { supersedeNarrationWork(); return undefined; }
      const text = assistantPlainText(message);
      const reasoningSummary = narrationReasoningSummaries ? normalizeNarrationText(assistantReasoningSummary(message), "before") : "";
      const preamble = normalizeNarrationText(text, "before");
      if ((ttsEnabled || localVoiceOutput()?.tts === true) && !(narrateEnabled && calls.length)) {
        if (text) {
          const key = `${message?.timestamp ?? ""}:${text}`;
          if (key !== lastPlainKey) {
            lastPlainKey = key;
            speakBestEffort(text, ctx, "tts", {}, { prefix: effectivePrefix(ttsPrefix, ttsPrefixWithSessionName, ctx), suffix: ttsSuffix });
          }
        }
      }
      if (narrateEnabled) {
        if (calls.length) {
          const nativeBefore = reasoningSummary
            ? { text: reasoningSummary, source: "main-reasoning-summary", model: `${message?.provider || "main"}/${message?.model || "active"}` }
            : preamble ? { text: preamble, source: "main-preamble", model: `${message?.provider || "main"}/${message?.model || "active"}` } : null;
          startToolBatch(calls, ctx, nativeBefore);
        }
        else if (text) supersedeNarrationWork(); // the final verbatim answer wins over stale narration
      }
      return undefined;
    });

    pi.on("tool_execution_end", (event, ctx) => {
      if (!narrateEnabled) return;
      const id = String(event?.toolCallId ?? "");
      const batch = callToBatch.get(id);
      if (!batch || batch.resultIds.has(id)) return;
      batch.resultIds.add(id);
      batch.results.push({
        id,
        name: String(event?.toolName ?? batch.calls.find((call) => call.id === id)?.name ?? "tool"),
        isError: !!event?.isError,
        text: toolResultText(event?.result),
      });
      if (batch.resultIds.size !== batch.calls.length) return;
      for (const call of batch.calls) callToBatch.delete(call.id);
      void Promise.resolve(batch.before).catch(() => "").then(() => narratePhase(batch, "after", ctx));
    });

    pi.registerCommand("tts", {
      description: "Speak assistant messages. /tts [on|off|status|styles|priority [p0…p3|default]|rewrite [NAME]|preview TEXT|key=value]; rewrite=NAME picks this session's rewrite profile (a pipe, model or priority map from settings: tts-friendly, summary, …; default: settings'); /tts p0 … p3 plays on vsink_agent_tts_p0 … p3 (sink=); style=auto lets a classifier pick each line's style (/tts styles: what the latest lines got); /tts focus [on|off|status] toggles shared local Pulse focus routing; /tts solo [on|off|status] uses a session sink and cleans up only sinks it created. Daemon playback queues by default; focus/solo exclude daemon-owned output.",
      handler: async (args, ctx) => {
        const raw = String(args || "").trim();
        const simple = raw.toLowerCase();
        if (/^(focus|solo)(?:\s|$)/.test(simple)) {
          try {
            const [mode, action, ...extra] = simple.split(/\s+/);
            if (extra.length || (action && !["on", "off", "toggle", "status"].includes(action))) throw new Error(`Usage: /tts ${mode} [on|off|status]`);
            const state = action === "status" ? outputBinding.routing.snapshot()
              : await setRoutingMode(mode, action === "on" ? true : action === "off" ? false : undefined, ctx);
            ctx.ui.notify(speechRoutingStatus(state), state.error ? "warning" : "info");
          } catch (error) { ctx.ui.notify(error.message || String(error), "warning"); }
          return;
        }
        if (!raw || simple === "on") {
          ttsEnabled = true;
          ttsEnabledSource = "runtime";
          rememberTts({ enabled: true });
          ctx.ui.notify(ttsStatus(ttsEnabled, speechController, env, ttsEnabledSource, { prefix: ttsPrefix, suffix: ttsSuffix, styleAuto, rewriter }), "info");
          return;
        }
        if (simple === "--harry" || simple === "harry") {
          const current = speechController.getConfig();
          speechController.setConfig({ ...current, voice: DEFAULT_TTS_VOICE, embedding: DEFAULT_TTS_EMBEDDING });
          rememberTtsSpeechValues({ voice: DEFAULT_TTS_VOICE, embedding: DEFAULT_TTS_EMBEDDING });
          ttsEnabled = true;
          ttsEnabledSource = "runtime";
          rememberTts({ enabled: true });
          ctx.ui.notify(ttsStatus(ttsEnabled, speechController, env, ttsEnabledSource, { prefix: ttsPrefix, suffix: ttsSuffix, styleAuto, rewriter }), "info");
          return;
        }
        if (simple === "off") {
          ttsEnabled = false;
          ttsEnabledSource = "runtime";
          rememberTts({ enabled: false });
          priority.cancel("tts");
          await speechController.interrupt({ kind: "tts" });
          ctx.ui.notify(`tts:off · enabled-source:runtime (startup setting unchanged)${usesDaemonPlayback(speechController.getConfig()) ? " · scoped cancellation requested (older daemons may continue)" : ""}`, "info");
          return;
        }
        if (simple === "status") {
          ctx.ui.notify(ttsStatus(ttsEnabled, speechController, env, ttsEnabledSource, { prefix: ttsPrefix, suffix: ttsSuffix, styleAuto, rewriter }), "info");
          return;
        }
        if (simple === "styles") {
          ctx.ui.notify(formatStyleHistory(styleAuto.history()), "info");
          return;
        }
        if (/^preview(?:\s|$)/i.test(raw)) {
          // What the session's rewrite profile makes of a line, without speaking it.
          const sample = raw.replace(/^preview\s*/i, "");
          if (!sample.trim()) { ctx.ui.notify("Usage: /tts preview TEXT", "warning"); return; }
          styleCtx = ctx;
          ctx.ui.notify(previewText(rewriter, sample, await rewriter.rewrite(sample, priority.context())), "info");
          return;
        }
        if (/^priority(?:\s|$)/i.test(raw)) {
          try {
            if (simple === "priority") return ctx.ui.notify(priority.list(), "info");
            rememberTts({ priority: priority.choose(simple.replace(/^priority\s+/, "")) ?? null });
            ctx.ui.notify(priority.describe(), "info");
          } catch (error) { ctx.ui.notify(error.message, "warning"); }
          return;
        }
        if (/^rewrite(?:\s|$)/i.test(raw)) {
          // /tts rewrite: the profiles; /tts rewrite NAME: this session's own (default: settings').
          // Whether the session speaks stays as it was.
          const parts = raw.split(/\s+/).slice(1);
          try {
            if (parts.length > 1) throw new Error("Usage: /tts rewrite [NAME|default]");
            if (parts.length) { rewriter.choose(parts[0]); rememberTts({ rewrite: rewriter.own() ?? null }); }
            ctx.ui.notify(parts.length ? `rewrite:${rewriter.describe()}` : rewriter.list(), "info");
          } catch (error) { ctx.ui.notify(`/tts: ${error?.message || error}`, "warning"); }
          return;
        }
        try {
          // /tts p0 … p3: /tts sink=vsink_agent_tts_p0 … p3.
          const shorthand = speechSinkShorthand(simple);
          const parsed = shorthand !== undefined ? { positionals: [], values: { sink: shorthand } } : parseEnvStyleArgs(raw);
          if (parsed.positionals.length) throw new Error(`/tts: unexpected argument '${parsed.positionals[0]}'`);
          const { prefix, suffix, rewrite, priority: limit, prefix_with_session_name, prefixwithsessionname, ...speechValues } = parsed.values;
          if (limit !== undefined) rememberTts({ priority: priority.choose(limit) ?? null });
          if (rewrite !== undefined) {
            rewriter.choose(rewrite);
            rememberTts({ rewrite: rewriter.own() ?? null });
          }
          if (prefix !== undefined) {
            ttsPrefix = expandEnvReferences(prefix, env, "/tts prefix");
            rememberTts({ prefix: ttsPrefix });
          }
          const prefixNameValue = prefix_with_session_name ?? prefixwithsessionname;
          if (prefixNameValue !== undefined) {
            ttsPrefixWithSessionName = boolValue(prefixNameValue, "prefix_with_session_name");
            rememberTts({ prefixWithSessionName: ttsPrefixWithSessionName });
          }
          if (suffix !== undefined) {
            ttsSuffix = expandEnvReferences(suffix, env, "/tts suffix");
            rememberTts({ suffix: ttsSuffix });
          }
          rejectSurfaceAuthKeys(speechValues, "/tts", speechController.getConfig());
          speechController.apply(speechValues);
          rememberTtsSpeechValues(speechValues);
          ttsEnabled = true;
          ttsEnabledSource = "runtime";
          rememberTts({ enabled: true });
          ctx.ui.notify(ttsStatus(ttsEnabled, speechController, env, ttsEnabledSource, { prefix: ttsPrefix, suffix: ttsSuffix, styleAuto, rewriter }), "info");
        } catch (error) {
          ctx.ui.notify(error?.message || String(error), "warning");
        }
      },
    });

    pi.registerCommand("narrate", {
      description: "Asynchronously narrate complete tool batches before/after. Usage: /narrate [on|off|status|reasoning_summaries=true model=provider/id speed=2 style=excited|auto styledegree=1.6 text=false prefix='...' suffix='...']. style=auto lets a classifier pick each line's style.",
      handler: async (args, ctx) => {
        const raw = String(args || "").trim();
        const simple = raw.toLowerCase();
        if (simple === "--harry" || simple === "harry") {
          const current = speechController.getConfig();
          speechController.setConfig({ ...current, voice: DEFAULT_TTS_VOICE, embedding: DEFAULT_TTS_EMBEDDING });
          rememberTtsSpeechValues({ voice: DEFAULT_TTS_VOICE, embedding: DEFAULT_TTS_EMBEDDING });
          narrateEnabled = true;
          narrateEnabledSource = "runtime";
          rememberNarrate({ enabled: true });
        } else if (!raw || simple === "on") {
          narrateEnabled = true;
          narrateEnabledSource = "runtime";
          rememberNarrate({ enabled: true });
        } else if (simple === "off") {
          narrateEnabled = false;
          narrateEnabledSource = "runtime";
          rememberNarrate({ enabled: false });
          stopNarrationWork();
        } else if (simple !== "status") {
          try {
            const parsed = parseEnvStyleArgs(raw);
            if (parsed.positionals.length) throw new Error(`/narrate: unexpected argument '${parsed.positionals[0]}'`);
            const speechKeys = new Set(["provider", "voice", "tts_model", "daemon_url", "daemon_provider", "daemon_sink", "token_file", "playback", "endpoint", "base_url", "lang", "embedding", "instructions", "role", "pitch", "volume", "timeout_ms", "pan", "interrupt", "auth", "az", "resource", "tenant", "subscription", "resource_id"]);
            for (const key of Object.keys(parsed.values)) {
              if (!speechKeys.has(key) && !new Set(["model", "enabled", "on", "speed", "style", "styledegree", "style_degree", "text", "text_enabled", "reasoning", "reasoning_summaries", "reasoningsummaries", "prefix", "prefix_with_session_name", "prefixwithsessionname", "suffix", "sink", "device"]).has(key)) throw new Error(`/narrate: unknown setting '${key}'`);
            }
            const speechValues = Object.fromEntries(Object.entries(parsed.values).filter(([key]) => speechKeys.has(key)).map(([key, value]) => [key === "tts_model" ? "model" : key, value]));
            if (Object.keys(speechValues).length) {
              rejectSurfaceAuthKeys(speechValues, "/narrate", speechController.getConfig());
              speechController.apply(speechValues);
              rememberTtsSpeechValues(speechValues);
            }
            if (parsed.values.prefix !== undefined) {
              narrationPrefix = expandEnvReferences(parsed.values.prefix, env, "/narrate prefix");
              rememberNarrate({ prefix: narrationPrefix });
            }
            const prefixNameValue = parsed.values.prefix_with_session_name ?? parsed.values.prefixwithsessionname;
            if (prefixNameValue !== undefined) {
              narrationPrefixWithSessionName = boolValue(prefixNameValue, "prefix_with_session_name");
              rememberNarrate({ prefixWithSessionName: narrationPrefixWithSessionName });
            }
            if (parsed.values.suffix !== undefined) {
              narrationSuffix = expandEnvReferences(parsed.values.suffix, env, "/narrate suffix");
              rememberNarrate({ suffix: narrationSuffix });
            }
            const sinkValue = parsed.values.sink ?? parsed.values.device;
            if (sinkValue !== undefined) {
              // Empty: settings' again; "tts": where /tts plays.
              const text = String(sinkValue).trim();
              if (text) speechSink(text, "/narrate: sink");
              narrationSinkSetting = text || undefined;
              rememberNarrate({ sink: text });
            }
            if (parsed.values.model) {
              narrationModel = String(parsed.values.model).trim();
              narrationModelSource = "runtime";
              rememberNarrate({ model: narrationModel });
            }
            if (parsed.values.speed !== undefined) {
              const speed = Number(parsed.values.speed);
              if (!Number.isFinite(speed) || speed <= 0) throw new Error("/narrate: speed must be greater than zero");
              narrationSpeed = speed;
              narrationSpeedSource = "runtime";
              rememberNarrate({ speed });
            }
            if (parsed.values.style !== undefined) {
              narrationStyle = String(parsed.values.style).trim() || undefined;
              narrationStyleSource = "runtime";
              rememberNarrate({ style: narrationStyle || "" });
            }
            const styleDegreeRaw = parsed.values.styledegree ?? parsed.values.style_degree;
            if (styleDegreeRaw !== undefined) {
              const degree = Number(styleDegreeRaw);
              if (!Number.isFinite(degree) || degree < 0.01 || degree > 2) throw new Error("/narrate: styledegree must be between 0.01 and 2");
              narrationStyleDegree = degree;
              narrationStyleDegreeSource = "runtime";
              rememberNarrate({ styleDegree: degree });
            }
            const reasoningRaw = parsed.values.reasoning_summaries ?? parsed.values.reasoningsummaries ?? parsed.values.reasoning;
            if (reasoningRaw !== undefined) {
              narrationReasoningSummaries = boolValue(reasoningRaw, "/narrate reasoning_summaries");
              narrationReasoningSummariesSource = "runtime";
              rememberNarrate({ reasoningSummaries: narrationReasoningSummaries });
            }
            const textRaw = parsed.values.text ?? parsed.values.text_enabled;
            if (textRaw !== undefined) {
              narrationTextEnabled = boolValue(textRaw, "/narrate text");
              narrationTextEnabledSource = "runtime";
              rememberNarrate({ textEnabled: narrationTextEnabled });
            }
            if (parsed.values.enabled !== undefined) {
              narrateEnabled = boolValue(parsed.values.enabled, "/narrate enabled");
              narrateEnabledSource = "runtime";
              rememberNarrate({ enabled: narrateEnabled });
            }
            if (parsed.values.on !== undefined) {
              narrateEnabled = boolValue(parsed.values.on, "/narrate on");
              narrateEnabledSource = "runtime";
              rememberNarrate({ enabled: narrateEnabled });
            }
          } catch (error) { ctx.ui.notify(error?.message || String(error), "warning"); return; }
        }
        if (!narrateEnabled && simple !== "status") {
          stopNarrationWork();
          priority.cancel("narrate");
          await speechController.interrupt({ kind: "narrate" });
        }
        ctx.ui.notify(`narrate:${narrateEnabled ? "on" : "off"} · enabled-source:${narrateEnabledSource} · model:${narrationModel} · model-source:${narrationModelSource} · speed:${narrationSpeed ?? "tts"} · speed-source:${narrationSpeedSource} · style:${isAutoStyle(narrationStyle) ? styleAuto.describe() : narrationStyle ?? "tts"} · style-source:${narrationStyleSource} · styledegree:${narrationStyleDegree ?? "tts"} · styledegree-source:${narrationStyleDegreeSource} · text:${narrationTextEnabled ? "on" : "off"} · text-source:${narrationTextEnabledSource} · reasoning-summaries:${narrationReasoningSummaries ? "prefer" : "off"} · reasoning-source:${narrationReasoningSummariesSource} · prefix:${narrationPrefix ? "set" : "none"} · suffix:${narrationSuffix ? "set" : "none"} · sink:${narrationSink() ?? "as /tts"}${narrationSinkSetting === undefined && narrationSink() ? " (settings)" : ""} · context:${narrationTextEnabled ? "custom nextTurn/no-trigger" : "speech-only"} · speech:/tts settings`, "info");
      },
    });

    pi.on("session_shutdown", async () => {
      // In-memory teardown only. This is process lifecycle, not operator intent,
      // so it must NOT be recorded as a runtime override — otherwise every exit
      // would durably "turn off" tts for the session it is leaving. Flush any
      // coalesced write first so a k=v burst right before exit is not lost.
      try { durable.flush(); } catch {}
      ttsEnabled = false;
      narrateEnabled = false;
      stopNarrationWork();
      priority.cancel();
      await speechController.dispose();
      audioBinding.release();
      await outputBinding.release();
      await Promise.allSettled([...feedWrites]);
    });
  };
}

export default createTtsNarrationExtension();
