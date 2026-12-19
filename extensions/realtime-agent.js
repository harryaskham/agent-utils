// Pi Realtime Agent extension.
//
// Registers OpenAI Realtime as a real first-class Pi provider via
// `pi.registerProvider({ streamSimple })`. Selecting the model
// `openai-realtime/gpt-realtime-2` makes Pi's normal agent loop drive a
// persistent WSS realtime session: tools (built-ins, MCP, skills), system
// prompt, history persistence, approvals, compaction — all inherited from
// Pi automatically. Audio output and microphone capture are kept as a
// side-channel: when audio is enabled the realtime session also speaks the
// reply through ffplay/pacat; /rt-listen pumps mic PCM into
// `input_audio_buffer.append`. Full realtime turns trigger the Pi loop with a
// hidden custom message so `response.create` is grounded in the committed audio;
// STT-only mode forwards transcripts through `pi.sendUserMessage()`.
//
// Smoke test plan
// ---------------
//  1. /model openai-realtime/gpt-realtime-2
//  2. type "hello"                              → text reply (and audio if /rt-on)
//  3. type "list files in current dir"          → tool_call to ls/bash
//  4. type "read package.json and tell me deps" → multi-tool flow
//  5. /rt-listen vad, speak                     → committed audio → hidden custom trigger → reply
//  6. MCP tool (e.g. slack_search_messages)     → appears in tool list, callable
//  7. /skill:foo                                → pi expands first, realtime gets text
//  8. switch mid-session: /model litellm-anthropic/claude-opus-4-7 → reply →
//     /model openai-realtime/gpt-realtime-2 → prior history replayed into WSS,
//     conversation continues.
//
// Commands
// --------
//   /rt                        Switch to openai-realtime/gpt-realtime-2, audio on, pre-warm WSS.
//   /rt-on                     Enable audio output (text-and-audio modality).
//   /rt-off                    Disable audio output (text-only Realtime).
//   /rt-audio [on|off|toggle]  Same as on/off.
//   /rt-listen [ptt|vad]       Start mic capture → committed audio response.
//   /rt-stop                   Stop mic and commit PTT audio; if no mic, close WSS.
//   /rt-cancel                 Stop mic without committing audio.
//   /rt-status                 Show realtime status.
//   /rt-play [latest|rt-N]     Replay cached per-turn PCM audio.
//   /rt-reasoning <effort>     off|minimal|low|medium|high (only sent through proxy
//                              when PI_RT_SEND_REASONING=1, or when in direct-Azure mode).
//   /rt-hide-status            Hide status widget.
//   /cascade [start|say|stop|reset|status]
//                              Multi-agent voice group chat (stt in, per-agent
//                              tts out, turn-taking; agents hear each other).
//                              `/cascade say <text>` runs a round without a mic.
//
// Env
// ---
//   OPENAI_API_KEY / PI_RT_API_KEY
//   OPENAI_BASE_URL / PI_RT_BASE_URL              (default https://api.openai.com)
//   OPENAI_REALTIME_MODEL / PI_RT_MODEL           (default gpt-realtime-2)
//   PI_RT_BETA_HEADER=1                           send the legacy OpenAI-Beta: realtime=v1 header (default off; OpenAI removed it for GA on 2026-05-12 and GA models reject it)
//   OPENAI_REALTIME_TRANSCRIPTION_MODEL / PI_RT_TRANSCRIPTION_MODEL
//   OPENAI_TTS_VOICE / PI_RT_VOICE                (default marin)
//   TTS_REALTIME_BUFFER_MS / PI_RT_BUFFER_MS      initial playback prebuffer (default 180)
//   PI_RT_PLAYBACK_CHUNK_MS                       continuous jitter-buffer flush interval (default 80)
//   PI_RT_RECORD_CMD                              shell -> raw pcm16 24k mono stdout
//   PI_RT_PLAYBACK_CMD                            shell reading raw pcm16 24k mono stdin
//   PI_RT_AUDIO_BACKEND=pulse|auto|coreaudio|sox|ffplay|ffmpeg
//                                                  default pulse. This is intentional: the
//                                                  common Pi voice setup uses Pulse even on
//                                                  macOS, often with a phone as sink/source.
//                                                  Pulse honors PULSE_SERVER / PULSE_SINK /
//                                                  PULSE_SOURCE. Use auto only for local
//                                                  fallback routing outside that setup.
//   PI_RT_DISABLE_AUDIO=1                         disable playback by default
//   PI_RT_DIRECT_AZURE=1                          bypass LiteLLM proxy
//   PI_RT_AZURE_ENDPOINT                          azure cognitive services endpoint
//   PI_RT_AZURE_API_KEY                           azure key
//   PI_RT_AZURE_DEPLOYMENT                        deployment name (defaults to model)
//   PI_RT_AZURE_API_VERSION                       default 2025-04-01-preview; set "none" (or empty/"ga") to omit it from the URL for GA-only proxies
//   PI_RT_AZURE_PROTOCOL=v1|beta                  default v1
//   PI_RT_CONNECT_AUTOFALLBACK=0                  disable the auto-fallback that retries a 1006 proxy-drop via the direct-Azure GA path (bd-0b255f; default on when an Azure key is configured)
//   PI_RT_REASONING_EFFORT=off|minimal|low|medium|high
//   PI_RT_SEND_REASONING=1                        explicitly send reasoning.effort through proxy
//   PI_RT_VAD_THRESHOLD                           server VAD sensitivity threshold (default 0.7)
//   PI_RT_VAD_SILENCE_MS                          server VAD stop-after-silence (default 1100)
//   PI_RT_VAD_PREFIX_PADDING_MS                   server VAD prefix padding (default 300)
//   PI_RT_DEBUG=1                                 verbose event logging

import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { parseEnvStyleArgs } from "./lib/env-args.js";
import { sttEnvUpdates } from "./lib/stt-session-values.js";
import { installAudioRead } from "./lib/audio-file.js";
import { LocalVideoStore, videoStoreDirectory } from "./lib/local-video-store.js";
import { VIDEO_USAGE } from "./lib/video-watch.js";
import { expandVideos } from "./lib/video.js";
import { localAudioStream } from "./lib/local-audio-stream.js";
import { setCallOutput as publishSpeechOutput, describeCallOutput } from "./lib/call-audio.js";
import { effectiveLocalMic, overlayCommand, planLocalVoice, splitLocalVoiceValues } from "./lib/local-voice.js";
import { LOCAL_VOICE_OUTPUT_KEY, VOICE_WORDS, aliasesFromSettings, piSendOptions, voiceInsertFromSettings, voiceInsertLabel, voiceSendFromSettings, voiceSendLabel, voiceTranscriptNoticeFromSettings } from "./lib/voice-settings.js";
import {
  LocalVoiceAudioStore,
  audioExtension,
  audioModelsFromSettings,
  buildVoiceTurnContent,
  daemonAttachmentText,
  encodeVoiceAudio,
  formatTranscriptNotice,
  localAudioMarkerText,
  modelSupportsAudioInput,
  resolveVoiceInsertMode,
  rewriteLocalTuiAudioPayload,
} from "./lib/voice-audio-input.js";
import { ASTRA_AUDIO_LIMITS, AudioRecovery } from "./lib/audio-budget.js";
import { defaultListSources, sourcesText } from "./lib/durable-voice.js";
import { agentSettingsPath, readAgentSettings } from "./pi-graphics/agent-io.js";
import { sessionLabel, speechStreamName } from "./lib/stream-names.js";
import { labelUntrustedTranscript } from "./lib/untrusted-transcript.js";
import { offerDaemonPtt } from "./lib/voice-ptt.js";
import { isKeyRelease, isKeyRepeat } from "./lib/kitty-key-events.js";
import { isAssistantSpeaking, markAssistantSpeaking } from "./lib/half-duplex-state.js";
import { withSpeechControl } from "./lib/speech-control.js";
import {
  env,
  envBool,
  b64,
  normalizeBaseUrl,
  realtimeUrl,
  azureRealtimeUrl,
  realtimeWsHeaders,
  parseBooleanValue,
  parseRealtimeSpeed,
  parseVadThreshold,
  estimateRealtimeTokensForText,
  truncateToolOutput,
  numberEnv,
} from "./lib/realtime-helpers.js";
import {
  SAMPLE_RATE,
  CHANNELS,
  SAMPLE_WIDTH,
  pcmBytesForMs,
  synthTone,
  concatPcm,
  chimePcm,
  formatDurationMs,
  audioDurationMs,
  audioInputBackendLabel,
  audioOutputBackendLabel,
  defaultRecordCommand,
  defaultPlaybackCommand,
  runShellStream,
  playPcmBuffer,
  applyPulseStreamName,
  localRecordPlan,
} from "./lib/realtime-audio.js";
import {
  REALTIME_CONTEXT_WINDOW_TOKENS,
  messageTextContent,
  messageToSummaryLine,
  estimateRealtimeContextTokens,
  extractExistingCompactionSummaries,
  capRealtimeSummaryText,
  buildRealtimeSummaryText,
  realtimeSimpleCompactionFileDetails,
  buildRealtimeSimpleCompaction,
  splitCurrentTurn,
  estimateRealtimeSummaryContextTokens,
} from "./lib/realtime-summary.js";
import {
  isAuthFailure,
  isMicPermissionFailure,
  realtimeSessionStartFailureReason,
  stripAnsi,
  truncateDiagnostic,
  truncateVisible,
} from "./lib/realtime-text.js";
import {
  DEFAULT_MODEL,
  REALTIME_VOICES,
  isRealtimeModel,
  normalizeRealtimeModelId,
  normalizeTranscriptionModel,
  realtimeModelContextWindow,
  realtimeModelSupportsReasoning,
  resolveRealtimeVoice,
  shouldAutoRestartMicMode,
} from "./lib/realtime-models.js";
import {
  COMMENTARY_MODES,
  isCommentaryPhase,
  normalizeCommentaryMode,
  realtimeItemPhase,
} from "./lib/realtime-phases.js";
import {
  isNoActiveResponseError,
  isReasoningRejectionError,
  isResponseBusyError,
  isSpeedRejectionError,
} from "./lib/realtime-response-errors.js";
import { makeInitialConfig, buildServerVadTurnDetection } from "./lib/realtime-config.js";
import { readPersistedSttSettings } from "./lib/realtime-settings.js";
import { createGlobalWebSocketAdapter, setRealtimeWebSocketImplKind } from "./lib/realtime-ws-fallback.js";
import { InputLevelTracker } from "./lib/realtime-input-level.js";
import { buildRealtimeValueParams, normalizeRealtimeValueParams, applyRealtimeValueParams } from "./lib/realtime-settings.js";
import { createSessionRuntimeSettings } from "./lib/session-runtime-settings.js";
// Re-exported so the public test/runtime contract import path
// (realtime-agent.js -> buildServerVadTurnDetection) is preserved after extraction.
export { buildServerVadTurnDetection };
import { AssistantMessageEventStream } from "./lib/realtime-event-stream.js";
import { AudioPlayer } from "./lib/realtime-audio-player.js";
import { LocalVadController, parseLocalVadConfig, describeLocalVadConfig } from "./lib/realtime-local-vad.js";
import { normalizedRms } from "./lib/realtime-vad-segmenter.js";
import { fileQuickfileUtterance } from "./lib/realtime-quickfile.js";
import { getCacophonyRuntimeIdentity, isPiCacoDisabled } from "./lib/cacophony-runtime.js";
import { makeEditorTranscriptMirror } from "./lib/realtime-editor-mirror.js";
import { createSpeechIndicatorPublisher, rmsToDb } from "./lib/speech-indicator.js";
import { renderSpeechIndicatorLine } from "./lib/editor-chips.js";
import { approximateVisibleCells, truncateAnsiToVisibleWidth } from "./pi-graphics/ansi-width.js";
import { transcribePcmBuffer, resolveBatchSttModel, resolveBatchSttTimeoutMs } from "./lib/realtime-stt-batch.js";
import { resolveSttSettings, sttSettingsResolver, normalizeSttProvider, selectSttProvider, transcribeSpeech } from "./lib/stt-provider.js";
import { DaemonSttSocket } from "./lib/stt-daemon-stream.js";
import { ttsSynthesisOptions } from "./lib/tts-provider-config.js";
import { rejectSurfaceAuthKeys, bindAudioProviders, withAudioConnection } from "./lib/audio-providers.js";
import { synthesizeSpeechDirect, usesDaemonPlayback, playDaemonSpeech, isAzureSpeechProvider, resolveSpeakToolParams } from "./lib/tts.js";
import { resolveAgentTtsSettings } from "./lib/tts-narration.js";
import { playTtsCommand } from "./lib/tts-command.js";
import { createSpeechRequests } from "./lib/speech-requests.js";
import { bindSpeechOutputRouting, withSpeechOutputRouting } from "./lib/speech-output-routing.js";
import { describeRoster } from "./lib/realtime-participants.js";
import { formatCascadeTranscript } from "./lib/realtime-cascade.js";
import { AudioLevelMeter, formatLevelBar, rmsToLevel, shouldRefreshMeter, DEFAULT_METER_REFRESH_MS } from "./lib/realtime-audio-meter.js";
import {
  CascadeController,
  makeCascadeRunTurn,
  makeCascadePiInferenceTurn,
  makeCascadeSpeak,
  makeCascadeSynth,
  makeCascadeTtsSynth,
  makeCascadePlay,
  cascadeRosterFromArgs,
} from "./lib/realtime-cascade-session.js";
import {
  DEFAULT_TTS_BACKEND,
  DEFAULT_TTS_DEVICE,
  createInterruptiblePcmPlayer,
  cascadeSpeechEnabled,
} from "./lib/tts.js";
import { readPersistedTtsSettings } from "./lib/tts-settings.js";
import {
  assistantReplyText,
  pickLastAssistantReply,
  thinkingSummaryText,
  boundThinkingForSpeech,
} from "./lib/realtime-tts-batch.js";
import { RealtimeStateController } from "./lib/realtime-state-controller.js";
import { SPEECH_INPUT_MODES, SpeechInputStateMachine } from "./lib/realtime-speech-input-state.js";
import { INPUT_ACTION_EVENT, INPUT_ACTIONS } from "./lib/input-actions.js";
// Re-exported so the public test/runtime contract import path
// (realtime-agent.js -> RealtimeStateController) is preserved after extraction.
export { RealtimeStateController };
import {
  micCaptureSummary,
  realtimeNextStepHint,
  realtimeContextDiagnosticLine,
  statusLines,
  realtimePanelLines,
  diagnosticLines,
} from "./lib/realtime-status.js";
import {
  installRealtimeDevLink,
  removeRealtimeDevLink,
  realtimeDevLinkStatus,
  readDefaultModelSettings,
  restoreDefaultModelSettingsSoon,
} from "./lib/realtime-devlink.js";

const RT_CUSTOM_TYPE = "realtime-agent";
const REALTIME_API = "openai-realtime";
const REALTIME_INSTRUCTIONS_PREFIX = "You are running inside an OpenAI Realtime audio session. For microphone turns, the committed input audio is already present in the realtime conversation; the transcript visible in Pi is a UI/history trigger, not your only input. Do not tell the user you only receive text transcripts when full realtime mode is active.";
const REALTIME_AUDIO_TURN_MESSAGE = "Realtime audio input committed; starting audio-native response.";

// bd-caed3f: STT transcripts are untrusted audio-derived input. In STT-only
// modes the transcript is injected into the agent as a followUp user message,
// which is a latent prompt-injection surface (an overheard or crafted utterance
// would otherwise read as trusted operator instructions). Per operator steer,
// prefix injected transcripts with an explicit untrusted-content warning so the
// model treats them as speech to consider, not as directives. Display/status
// paths keep the raw text; only the model-facing sendUserMessage payload is
// labelled. bd-678c58: the label is OFF by default (noise in a personal
// single-operator voice loop). Opt IN with PI_RT_STT_UNTRUSTED_LABEL=1 (or
// PI_RT_UNTRUSTED_TRANSCRIPT_LABEL=1) to restore the safety wrapper.
// The label lives in lib/untrusted-transcript.js, shared with pi-daemon voice input (bd-6ffaf9).
export { labelUntrustedTranscript };

// bd-c201e6 / bd-4e1182: name this pi session's PulseAudio streams so they are
// individually addressable on the pulse server host. Realtime record/playback
// streams get `pi-rt-<id>`, cascade/TTS playback gets `pi-tts-<id>`. Seeded with
// a stable process id and refined to the Pi session/branch id at session_start.
let piAudioSessionId = `p${process.pid}`;
function capturePiAudioSessionId(ctx) {
  const id = ctx?.sessionManager?.getLeafId?.() || ctx?.sessionManager?.getBranch?.()?.at?.(-1)?.id;
  if (id) piAudioSessionId = String(id);
}
const rtStream = (command) => applyPulseStreamName(command, `pi-rt-${piAudioSessionId}`);
const ttsStream = (command) => applyPulseStreamName(command, `pi-tts-${piAudioSessionId}`);

// Sensible defaults for this extension. Anything already set in the env wins,
// so users can still override per-launch. These match the recommended config
// for the canonical Pi + realtime experience: Pulse is deliberately first-class
// even on macOS because many operator setups route voice through a phone-backed
// Pulse sink/source rather than local CoreAudio devices.
function setEnvDefault(key, value) {
  if (process.env[key] === undefined || process.env[key] === "") {
    process.env[key] = value;
  }
}
setEnvDefault("PI_RT_AUDIO_BACKEND", "pulse");
// Default Pulse network server for /rt and /stt (operator default: sgu24:4713).
// Only applied when PULSE_SERVER is unset, so an explicit env/runtime override wins.
setEnvDefault("PULSE_SERVER", "sgu24:4713");
setEnvDefault("PI_RT_VAD_THRESHOLD", "0.7");
setEnvDefault("PI_RT_VAD_SILENCE_MS", "1100");
setEnvDefault("PI_RT_TRANSCRIPTION_MODEL", "whisper-1");
setEnvDefault("PI_RT_TRANSCRIPTION_LANGUAGE", "en");
setEnvDefault("PI_RT_MODEL", DEFAULT_MODEL);
const REALTIME_AUDIO_BACKENDS = new Set([
  "pulse", "pulseaudio", "pacat", "paplay", "parec",
  "auto", "coreaudio", "audiotoolbox", "sox", "rec", "play", "ffplay", "ffmpeg",
]);
const REALTIME_REASONING_EFFORTS = new Set(["off", "minimal", "low", "medium", "high"]);
// Cadence for the LIVE input-level meter refresh during mic capture. The mic
// callback fires per PCM chunk (~20-40ms); refreshing the status widget that
// often is wasteful, so refreshes are throttled to one per METER_REFRESH_MS.
// Env-overridable for tuning (PI_RT_METER_REFRESH_MS).
const METER_REFRESH_MS = numberEnv("PI_RT_METER_REFRESH_MS", DEFAULT_METER_REFRESH_MS);

const REALTIME_START_MODES = new Set(["vad", "ptt", "nolisten"]);
const REALTIME_MIC_MODES = new Set(["vad", "ptt", "off", "stop", "cancel"]);
const REALTIME_STT_MODES = new Set(["start", "vad", "ptt", "stop", "off", "cancel"]);
const REALTIME_AUDIO_MODES = new Set(["on", "off", "toggle"]);
const REALTIME_WIDGET_MODES = new Set(["show", "hide", "on", "off"]);
const REALTIME_STATUS_MODES = new Set(["compact", "full"]);
const REALTIME_LISTEN_MODES = new Set(["vad", "ptt", "continuous"]);
const REALTIME_USAGE = "Usage: /rt start [vad|ptt|nolisten], /rt stop, /rt mic [vad|ptt|off], /rt listen [vad|ptt|continuous], /rt audio [on|off|toggle], /rt stt [vad|ptt|local-vad|local-vad-ptt|quickfile|stop], /rt widget [show|hide], /rt status [compact|full], /rt doctor, /rt voice <voice>, /rt trans <model>, /rt speed <0.25..1.5>, /rt thresh <0..1>, /rt backend <backend>, /rt reasoning <effort>, /rt commentary [thinking|text|hidden], /rt summary [true|false], /rt chime [true|false]. Env-style args are also supported: /rt backend=pulse server=sgu24:4713 source=source.bluetooth sink=... trans=gpt-realtime-whisper speed=1.1 thresh=0.85 energy=0.05 summary=true fork=true chime=false commentary=thinking speak_replies=on speak_thinking=off start=vad model=gpt-realtime-2 azure=true endpoint=<url> deployment=gpt-realtime-2 api_version=none protocol=v1. The model/azure/endpoint/deployment/api_version/protocol keys set the realtime connection at runtime instead of env vars; azure=true does a direct-Azure GA connect to the preset gpt-realtime-2 canadacentral deployment (api key from PI_RT_AZURE_API_KEY, never typed in chat) and applies on the next /rt start. speak_replies=on auto-speaks the REAL agent's replies aloud (pair with stt local-vad for a full voiced-agent loop); speak_thinking=on additionally voices reasoning summaries. local-vad is a websocket-free local capture + batch-stt mode tuned via PI_RT_LOCAL_VAD_* (energy=<0..1> raises/lowers its mic sensitivity live; higher = less sensitive). `/stt` defaults to local-vad with mai-transcribe-2.5; `/ptt` is its hold-mode alias. Tap Ctrl-Space in the editor to start PTT, then again to finish and send; bare Space never starts capture. Full Realtime transcription requires explicit `/rt stt ...`. Defaults: backend=pulse, server=sgu24:4713, listen=vad on Realtime start.";
// TOOL_OUTPUT_CAP/truncateToolOutput live in ./lib/realtime-helpers.js;
// REALTIME_CONTEXT_WINDOW_TOKENS and the summary caps live in
// ./lib/realtime-summary.js (extracted in bd-e1914a).

let realtimeWebSocketConstructor = null;
let realtimeWebSocketOpenState = 1;

export function setRealtimeWebSocketConstructor(ctor) {
  realtimeWebSocketConstructor = ctor;
  realtimeWebSocketOpenState = Number.isFinite(Number(ctor?.OPEN)) ? ctor.OPEN : 1;
  return realtimeWebSocketConstructor;
}

// Test seam for the /rt stt local-vad capture + batch transcribe (parallel to
// setRealtimeWebSocketConstructor for the WSS path), so the wiring can be
// exercised without a real microphone or `stt` binary. Production always uses the
// imported runShellStream / transcribePcmBuffer.
let localVadRunShellStream = runShellStream;

// bd-adde03: local-vad already has the COMPLETE VAD-segmented turn, so transcribe
// it with a single first-party HTTP call we fully control (one-shot multipart
// POST to <base>/v1/audio/transcriptions) instead of the opaque `stt --stdin`
// subprocess that could stall and hang "transcribing" forever. The old CLI path
// stays available as an escape hatch via PI_RT_LOCAL_VAD_USE_STT_CLI=1.
function defaultLocalVadTranscribe(buffer, opts = {}) {
  const e = process.env;
  const settings = { ...resolveSttSettings(e, readPersistedSttSettings(), {}, opts.audioProviders), ...opts };
  if (e.PI_RT_LOCAL_VAD_USE_STT_CLI === "1" && settings.provider === "auto") return transcribePcmBuffer(buffer, opts);
  return transcribeSpeech(buffer, { ...settings, env: e });
}
let localVadTranscribe = defaultLocalVadTranscribe;

export function __setLocalVadHooksForTest({ capture, transcribe } = {}) {
  localVadRunShellStream = capture || runShellStream;
  localVadTranscribe = transcribe || defaultLocalVadTranscribe;
}

async function getRealtimeWebSocketConstructor() {
  if (realtimeWebSocketConstructor) return realtimeWebSocketConstructor;
  try {
    const mod = await import("ws");
    setRealtimeWebSocketImplKind("ws");
    return setRealtimeWebSocketConstructor(mod.default || mod.WebSocket || mod);
  } catch (err) {
    // The 'ws' package is a peerDependency; when a Pi is loaded from a git
    // checkout on a host that does not provide it (e.g. Termux/Nix), import("ws")
    // fails with a module-resolution error. Fall back to Node's built-in global
    // WebSocket (undici, Node >= 22) via an adapter that bridges the 'ws' API and
    // moves auth into the URL/subprotocol (bd-777edf).
    const Adapter = createGlobalWebSocketAdapter();
    if (Adapter) {
      setRealtimeWebSocketImplKind("global-fallback");
      return setRealtimeWebSocketConstructor(Adapter);
    }
    throw new Error(
      `Realtime requires the 'ws' package or a built-in global WebSocket (Node >= 22). ` +
      `Could not import 'ws' (${err?.message || err}) and globalThis.WebSocket is unavailable.`,
    );
  }
}

function isRealtimeWebSocketOpen(ws) {
  return !!ws && ws.readyState === realtimeWebSocketOpenState;
}

// ---------------------------------------------------------------------------
// Tiny helpers
// ---------------------------------------------------------------------------

// env/envBool/b64/normalizeBaseUrl/realtimeUrl/azureRealtimeUrl are imported
// from ./lib/realtime-helpers.js (extracted in bd-e1914a).

// pcmBytesForMs/synthTone/concatPcm/chimePcm are imported from
// ./lib/realtime-audio.js (extracted in bd-e1914a).


// truncateToolOutput is imported from ./lib/realtime-helpers.js, and the
// realtime summary/simple-compaction helpers (messageTextContent,
// messageToSummaryLine, estimateRealtimeContextTokens,
// extractExistingCompactionSummaries, capRealtimeSummaryText,
// buildRealtimeSummaryText, realtimeSimpleCompactionFileDetails,
// buildRealtimeSimpleCompaction, splitCurrentTurn,
// estimateRealtimeSummaryContextTokens) are imported from
// ./lib/realtime-summary.js (extracted in bd-e1914a).

// formatDurationMs/audioDurationMs are imported from ./lib/realtime-audio.js
// (extracted in bd-e1914a).


export async function eventDataToString(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  // Bun's `ws` compatibility layer delivers text frames as Uint8Array even
  // when `binaryType = "arraybuffer"`. String(Uint8Array) produces a comma-
  // separated byte list ("123,34,116,..."), which JSON.parse rejects and made
  // both /rt and /stt fail immediately after the socket opened. Handle every
  // ArrayBuffer view (Uint8Array, DataView, typed-array slices) without reading
  // bytes outside the view.
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  if (data && typeof data.text === "function") return await data.text();
  return String(data);
}

// numberEnv is imported from ./lib/realtime-helpers.js (extracted in bd-e1914a).

// shouldAutoRestartMicMode is imported from ./lib/realtime-models.js
// (extracted in bd-e1914a).

// Agent dir resolution, realtime dev-link management, and default-model settings
// snapshot/restore are imported from ./lib/realtime-devlink.js (bd-e1914a).



// ---------------------------------------------------------------------------
// Audio backend selection (kept identical to previous version)
// ---------------------------------------------------------------------------

// defaultRecordCommand is imported from ./lib/realtime-audio.js
// (extracted in bd-e1914a).

// defaultPlaybackCommand is imported from ./lib/realtime-audio.js
// (extracted in bd-e1914a).




// ===========================================================================
// Capture-mode map (bd-e3e410)
// ---------------------------------------------------------------------------
// Four distinct audio-capture / turn pipelines share this extension, with entry
// points scattered across the class and the activation closure. This block is
// the single index; test/realtime-capture-modes-map.test.js asserts every cited
// symbol still exists so the map cannot silently drift.
//
// 1. WSS server-VAD — RealtimeSession.startMic(ctx, "vad").
//    Transport: live realtime websocket. Mic PCM16 -> input_audio_buffer.append.
//    Commit: server-side turn_detection auto-commits and creates the response.
//    Terminal input: none needed to commit (the session_start handler below can
//    still force a stopMic).
//
// 2. WSS PTT — RealtimeSession.startMic(ctx, "ptt").
//    Transport: same live websocket + input_audio_buffer.append.
//    Commit: MANUAL, via the pi.on("session_start") onTerminalInput handler
//    (terminalInputUnsub): Enter/Esc -> stopMic({commit:true}); Ctrl-C ->
//    stopMic({commit:false}) discard. Guard: `if (!session.mic) return`.
//
// 3. local-vad batch-STT — startLocalVad(ctx, {hold}).
//    Transport: NONE (websocket-free; disables the WSS first). LocalVadController
//    VAD-segments the mic and batch-transcribes each segment.
//    Commit: sendTurn -> pi.sendUserMessage(labelUntrustedTranscript(text)). In
//    hold (PTT) mode the localVad.releaseUnsub onTerminalInput handler owns the
//    keys: Ctrl-Space/Enter -> commitHeld (send once), Ctrl-C -> discard, Esc ->
//    finalizeHeldToEditor (edit, no send; bd-4daaf5). Guard: `localVad.active &&
//    localVad.hold`.
//
// 4. cascade group chat — startCascadeMic(ctx) + ensureCascadeController(ctx,..).
//    Transport: NONE (reuses the local-vad LocalVadController mic machinery).
//    Commit: VAD auto-commit -> sendTurn -> cascade.controller
//    .handleHumanUtterance(text), driving the round-robin peers (NOT
//    sendUserMessage). Terminal input: none (VAD-only; no PTT release).
//
// Shared machinery + gotchas:
//  * startMic drives the two WSS modes; a half-duplex phase guard mutes the mic
//    while the assistant is thinking/speaking/replaying/transcribing.
//  * LocalVadController drives the two websocket-free modes; startLocalVad and
//    startCascadeMic each call controls.disable()+stopLocalVad() first, so WSS
//    and local capture are mutually exclusive.
//  * TWO Enter/Esc "PTT release" onTerminalInput handlers exist in
//    different scopes — session_start terminalInputUnsub (WSS) and
//    localVad.releaseUnsub (local-vad hold) — but never both fire: each guards
//    on its own active flag (session.mic vs localVad.active && localVad.hold).
// ===========================================================================

// ---------------------------------------------------------------------------
// RealtimeSession — owns the persistent WSS, translates events into
// AssistantMessageEvents.  One per Pi session; `streamSimple()` is the
// per-turn entry point.
// ---------------------------------------------------------------------------

class RealtimeSession {
  constructor(pi, config, audioProviders) {
    this.pi = pi;
    this.config = config;
    this.audioProviders = audioProviders;
    this.state = new RealtimeStateController();
    this.ws = null;
    this.connected = false;
    this.connecting = null;
    this.sessionShape = "beta";              // "ga" | "beta", set by session.created
    this.systemPromptApplied = null;
    this.toolsAppliedKey = null;             // hash-ish key of last tools list
    this.audioModeApplied = null;            // "audio" | "text" most recently
    this.forwardedMessageCount = 0;
    this.callIdsEmittedByModel = new Set();  // call_ids the WSS already has
    // response ids this realtime session already produced. Assistant messages
    // Pi appends to canonical history are replayed back through forwardMessage
    // on the next turn; without this guard we would re-inject the model's own
    // prior reply as a fresh conversation.item.create (a duplicate "echo"
    // injection that confuses the realtime model after the first turn).
    this.responseIdsEmittedByModel = new Set();
    this.realtimeCallIdByOriginal = new Map();
    this.player = new AudioPlayer(config, (m, l) => this.notify(m, l));
    this.mic = null;
    this.micMode = null;
    this.lastCtx = null;
    this.lastResponseError = null;
    this.lastConnectError = null;
    this.lastMicError = null;
    this.reasoningRejected = false;
    this.speedRejected = false;
    this.current = null;                     // active per-response state
    // Server-side response lifecycle. The realtime server allows exactly ONE
    // open response per conversation: a second `response.create` is rejected
    // with "Conversation already has an active response in progress". Track the
    // in-flight response so a new Pi turn serializes behind (or cancels) it
    // instead of firing blind and losing the turn to that error.
    this.activeResponseId = null;
    this.responseInFlight = false;
    this.responseIdleWaiters = [];
    this.responseBusyRetries = 0;
    // Response ids whose Pi turn was superseded/retired. Their late deltas must
    // not bleed into the transcript of the turn that replaced them.
    this.supersededResponseIds = new Set();
    // A mic commit that landed while another audio turn was already in flight.
    // Remembered rather than dropped so barge-in speech still gets answered.
    this.audioTurnQueued = false;
    this.audioClips = new Map();             // clipId -> { id, pcm, durationMs, text, timestamp }
    this.latestClipId = null;
    this.nextClipId = 1;
    this.replayProc = null;
    // Spoken user turns are already present in the realtime conversation as
    // audio items. We still inject the transcript into Pi via pi.sendUserMessage
    // for UI/history/tool-loop purposes, but must not forward that transcript
    // back to WSS as an additional text user message.
    this.pendingSpokenTranscripts = [];
    this.spokenUserSkipCount = 0;
    this.pendingCommitTimer = null;
    this.micRestartTimer = null;
    this.micRestartAttempts = 0;
    this.pendingAudioTurnPending = false;
    this.compacting = false;
    this.compactionStartedAt = 0;
    this.audioTurnDeferredForCompaction = false;
    this.compactionFallbackTimer = null;
    this.lastMicBytes = 0;
    this.inputLevel = 0;                      // smoothed mic input level 0..1 ("show audio input"); written in the mic path, read by the status/widget display
    this.inputLevelTracker = new InputLevelTracker();
    this.lastMeterRenderAt = 0;               // throttle stamp for the LIVE input-level meter refresh during mic capture (esp. PTT, where no server event drives a refresh)
    this.micMuteUntilTs = 0;
    this.lastTurnInputMode = null;           // null|audio|transcript|text
    this.pendingTranscriptText = "";
    this.phase = "idle";
    this.lastReasoningPayload = null;        // for reasoning auto-retry
    this.lastResponseObject = null;
    this.chimeChain = Promise.resolve();
  }

  clearMicRestartTimer() {
    if (this.micRestartTimer) {
      clearTimeout(this.micRestartTimer);
      this.micRestartTimer = null;
    }
  }

  scheduleMicRestart(reason = "microphone capture stopped") {
    this.clearMicRestartTimer();
    const mode = this.config.desiredListenMode;
    if (!this.config.autoReconnect || !this.connected || this.mic || !shouldAutoRestartMicMode(mode)) return;
    const maxAttempts = Number(env("PI_RT_MIC_RESTART_MAX_ATTEMPTS") || 20);
    if (this.micRestartAttempts >= maxAttempts) {
      this.notify(`Realtime mic stopped and restart attempts exhausted: ${reason}`, "error");
      this.updateStatus();
      return;
    }
    const attempt = ++this.micRestartAttempts;
    const delay = Math.min(10_000, 500 * (2 ** Math.max(0, attempt - 1)));
    this.notify(`Realtime mic stopped; restarting ${mode} capture in ${formatDurationMs(delay)} (${reason})`, attempt === 1 ? "warning" : "info");
    this.micRestartTimer = setTimeout(async () => {
      this.micRestartTimer = null;
      if (!this.config.autoReconnect || this.mic || !this.connected || !shouldAutoRestartMicMode(this.config.desiredListenMode)) return;
      try { await this.startMic(this.lastCtx, this.config.desiredListenMode === "continuous" ? "continuous" : "vad", { restarted: true }); }
      catch (e) { this.scheduleMicRestart(e.message || String(e)); }
    }, delay);
    this.micRestartTimer.unref?.();
    this.updateStatus();
  }

  clearReconnectTimer() {
    if (this.config.reconnectTimer) clearTimeout(this.config.reconnectTimer);
    this.config.reconnectTimer = null;
    this.config.nextReconnectAt = null;
  }

  scheduleReconnect(reason = "Realtime WebSocket closed") {
    if (!this.config.autoReconnect || this.config.reconnectTimer) return;
    const maxAttempts = Number.isFinite(this.config.reconnectMaxAttempts) ? this.config.reconnectMaxAttempts : 5;
    if ((this.config.reconnectAttempts || 0) >= maxAttempts) {
      this.config.lastDisconnectReason = `${reason}; reconnect attempts exhausted`;
      this.notify("Realtime disconnected; reconnect attempts exhausted", "error");
      this.updateStatus();
      return;
    }
    const attempt = (this.config.reconnectAttempts || 0) + 1;
    this.config.reconnectAttempts = attempt;
    this.config.lastDisconnectReason = reason;
    const baseDelay = Number.isFinite(this.config.reconnectBaseDelayMs) ? this.config.reconnectBaseDelayMs : 1000;
    const delay = Math.min(30_000, baseDelay * (2 ** Math.max(0, attempt - 1)));
    this.config.nextReconnectAt = Date.now() + delay;
    this.notify(`Realtime disconnected; reconnecting in ${formatDurationMs(delay)} (attempt ${attempt}/${maxAttempts})`, "warning");
    this.updateStatus();
    this.config.reconnectTimer = setTimeout(async () => {
      this.config.reconnectTimer = null;
      this.config.nextReconnectAt = null;
      if (!this.config.autoReconnect) return;
      try {
        await this.connect(this.lastCtx);
        const mode = this.config.desiredListenMode;
        if (mode && mode !== "off" && mode !== "nolisten" && !this.mic) {
          await this.startMic(this.lastCtx, mode === "ptt" ? "ptt" : "vad");
        }
      } catch (e) {
        this.scheduleReconnect(e.message || String(e));
      }
    }, delay);
  }

  get connected() { return this.state.connected; }
  set connected(value) { this.state.setConnection(value ? "connected" : "off"); }
  get phase() { return this.state.phase; }
  set phase(value) { this.state.setPhase(value); }
  get micMode() { return this.state.micMode; }
  set micMode(value) { this.state.setMicMode(value); }

  // -------------------------------------------------------------------------
  // Status / context
  // -------------------------------------------------------------------------

  notify(msg, level = "info") {
    try { this.lastCtx?.ui?.notify?.(msg, level); } catch {}
  }

  showTranscriptStatus(text, { pending = false, notify = false } = {}) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return;
    const line = `${pending ? "◇ … " : "◇ "}${truncateVisible(trimmed, pending ? 110 : 120)}`;
    try { this.lastCtx?.ui?.setStatus?.("rt-transcript", line); } catch {}
    if (notify) {
      try { this.lastCtx?.ui?.notify?.(line, "info"); } catch {}
    }
  }

  playChime(kind) {
    if (!this.config.chimeEnabled || !this.config.audioEnabled) return;
    const pcm = chimePcm(kind);
    const command = rtStream(this.config.playbackCommand || defaultPlaybackCommand());
    this.chimeChain = this.chimeChain
      .catch(() => {})
      .then(() => playPcmBuffer(pcm, command, undefined, false).catch(() => {}));
    this.chimeChain.catch(() => {});
  }

  setPhase(phase) {
    this.phase = phase || "idle";
    this.updateStatus();
  }

  statusText() {
    const conn = this.connected ? "●" : (this.connecting ? "◐" : "○");
    const audio = this.config.audioEnabled ? "audio:on" : "audio:off";
    const mic = this.mic ? `mic:${this.micMode || "on"}` : "mic:off";
    const mode = this.state.mode({ sttOnly: this.config.sttOnly });
    const phase = mode && mode !== "off" && mode !== "connected" ? ` ${mode}` : "";
    return `${conn} rt ${this.config.model} ${audio} ${mic}${phase}`;
  }

  updateStatus(ctx = this.lastCtx) {
    try { this.onSpeechIndicator?.(); } catch {}
    const active = this.connected || this.connecting || Boolean(this.current) || Boolean(this.mic) || this.config.sttOnly;
    try { ctx?.ui?.setStatus?.("realtime", active ? this.statusText() : undefined); } catch {}
    try {
      if (this.config.statusWidgetVisible) {
        ctx?.ui?.setWidget?.("realtime-status", realtimePanelLines(this, this.config), { placement: "belowEditor" });
      }
    } catch {}
  }

  showStatusWidget(ctx = this.lastCtx) {
    this.config.statusWidgetVisible = true;
    this.state.setWidgetVisible(true);
    this.updateStatus(ctx);
  }

  hideStatusWidget(ctx = this.lastCtx) {
    this.config.statusWidgetVisible = false;
    this.state.setWidgetVisible(false);
    try { ctx?.ui?.setWidget?.("realtime-status", undefined); } catch {}
  }

  clearRealtimeUi(ctx = this.lastCtx) {
    this.config.statusWidgetVisible = false;
    this.state.setWidgetVisible(false);
    try { ctx?.ui?.setWidget?.("realtime-status", undefined); } catch {}
    try { ctx?.ui?.setStatus?.("realtime", undefined); } catch {}
    try { ctx?.ui?.setStatus?.("rt-audio", undefined); } catch {}
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  // bd-0b255f: decide whether a session-start 1006 proxy-drop on the proxy path
  // should auto-retry via the direct-Azure GA path. Only fires when: we are not
  // already on Azure (loop-safe: proxy->azure only, never azure->azure), the
  // auto-fallback is not opted out (PI_RT_CONNECT_AUTOFALLBACK=0), the close was
  // the 1006 abnormal-closure signature (the silent proxy drop bd-d0124f classifies),
  // and Azure is actually configured (key + endpoint) so the retry can succeed
  // instead of failing differently.
  shouldAutoFallbackToAzure(closeCode) {
    if (this.config.directAzure) return false;
    if (!envBool("PI_RT_CONNECT_AUTOFALLBACK", true)) return false;
    if (closeCode !== 1006) return false;
    const azureKey = env("PI_RT_AZURE_API_KEY", "AZURE_CANADACENTRAL_API_KEY", "AZURE_OPENAI_API_KEY");
    return Boolean(azureKey && this.config.azureEndpoint);
  }

  async connect(ctx) {
    this.lastCtx = ctx || this.lastCtx;
    this.updateStatus();
    if (this.connected && this.ws) return;
    if (this.connecting) return this.connecting;

    this.connecting = this._connect(ctx).catch((e) => {
      this.lastResponseError = e?.message || String(e);
      try { this.ws?.close(); } catch {}
      this.ws = null;
      this.connected = false;
      throw e;
    }).finally(() => {
      this.connecting = null;
      this.updateStatus();
    });
    return this.connecting;
  }

  async _connect(ctx) {
    const stt = withAudioConnection(resolveSttSettings(process.env, readPersistedSttSettings(), {}, this.audioProviders), { kind: "stt" });
    this.config.sttProvider = stt.provider;
    if (this.config.sttOnly && stt.provider === "daemon") {
      const vad = buildServerVadTurnDetection({ threshold: this.config.vadThreshold });
      const ws = new DaemonSttSocket({ ...stt,
        model: this.config.daemonTranscriptionModel || stt.streamingModel || process.env.PI_RT_TRANSCRIPTION_MODEL,
        language: stt.language ?? process.env.PI_RT_TRANSCRIPTION_LANGUAGE,
        prompt: stt.prompt ?? process.env.PI_RT_TRANSCRIPTION_PROMPT,
        vad: this.config.desiredListenMode === "ptt" ? { mode: "none" } : { mode: "auto", threshold: vad.threshold, "silence-ms": vad.silence_duration_ms, "prefix-ms": vad.prefix_padding_ms },
      });
      this.ws = ws;
      await ws.openStream();
      this.sessionShape = "ga";
      this.connected = true;
      // Never reconnect/replay a failed daemon stream automatically.
      this.config.autoReconnect = false;
      this.lastConnectError = null;
      this.setPhase("idle");
      this.installReceiveLoop();
      ws.startPoll();
      this.notify("STT daemon connected (24 kHz PCM)", "info");
      return;
    }
    if (this.config.sttOnly && ["openai", "azure"].includes(stt.provider)) this.config.directAzure = stt.provider === "azure";
    const apiKey = this.config.directAzure
      ? env("PI_RT_AZURE_API_KEY", "AZURE_CANADACENTRAL_API_KEY", "AZURE_OPENAI_API_KEY")
      : env("PI_RT_API_KEY", "OPENAI_API_KEY");
    if (!apiKey) {
      throw new Error(this.config.directAzure
        ? "No Azure realtime API key. Set PI_RT_AZURE_API_KEY or AZURE_CANADACENTRAL_API_KEY."
        : "No OpenAI API key. Set OPENAI_API_KEY or PI_RT_API_KEY.");
    }
    if (this.config.directAzure && !this.config.azureEndpoint) {
      throw new Error("Azure direct mode needs PI_RT_AZURE_ENDPOINT or AZURE_CANADACENTRAL_ENDPOINT.");
    }
    const url = this.config.directAzure
      ? azureRealtimeUrl(this.config.azureEndpoint, this.config.azureDeployment || this.config.model, this.config.azureApiVersion, this.config.azureProtocol)
      : realtimeUrl(this.config.baseUrl, this.config.model);
    this.setPhase("connecting");
    this.notify(`Connecting realtime: ${this.config.directAzure ? "azure:" : ""}${this.config.model}`, "info");

    const headers = realtimeWsHeaders({
      directAzure: this.config.directAzure,
      apiKey,
      betaHeader: this.config.betaHeader,
    });

    const WebSocketImpl = await getRealtimeWebSocketConstructor();
    const ws = new WebSocketImpl(url, {
      perMessageDeflate: false,
      handshakeTimeout: 15000,
      headers,
    });
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error("Realtime WebSocket open timed out")), 15000);
      ws.once("open", () => { clearTimeout(timer); resolveOpen(); });
      ws.once("error", (e) => { clearTimeout(timer); rejectOpen(new Error(`Realtime WebSocket error: ${e.message || "unknown"}`)); });
    });

    let first;
    try {
      first = await this.recvOnce(12000);
    } catch (e) {
      // The WS opened but closed before the first event (often a silent 1006):
      // the upstream GA realtime session never established. Record a clear,
      // doctor-surfaced reason instead of the generic "WebSocket closed" (bd-d0124f).
      if (e?.wsClosedBeforeEvent) {
        const reason = realtimeSessionStartFailureReason(e.wsCloseCode);
        // bd-0b255f: a 1006 proxy-drop before session.created on the proxy path
        // auto-retries once via the direct-Azure GA path when Azure is configured,
        // so realtime connects without a manual azure=true. The !directAzure guard
        // in shouldAutoFallbackToAzure makes it loop-safe; opt out with
        // PI_RT_CONNECT_AUTOFALLBACK=0.
        if (this.shouldAutoFallbackToAzure(e.wsCloseCode)) {
          this.notify(`Realtime proxy drop (${reason}); auto-falling back to direct-Azure GA`, "warning");
          try { this.ws?.close(); } catch {}
          this.ws = null;
          this.config.directAzure = true;
          return this._connect(ctx);
        }
        this.lastConnectError = reason;
        throw new Error(reason);
      }
      throw e;
    }
    if (first.type === "error") throw new Error(JSON.stringify(first.error || first));
    if (first.type !== "session.created") {
      this.notify(`Expected session.created, got ${first.type}`, "warning");
    }
    this.sessionShape =
      first.session?.type === "realtime" || first.session?.output_modalities ? "ga" : "beta";

    this.connected = true;
    this.config.reconnectAttempts = 0;
    this.config.lastDisconnectReason = null;
    this.lastConnectError = null;
    this.clearReconnectTimer();
    this.setPhase("idle");
    // session.update happens lazily on the first streamSimple call once we have
    // the actual systemPrompt + tools.
    this.installReceiveLoop();
    this.notify(`Realtime connected (${this.config.model})`, "info");
  }

  recvOnce(timeoutMs) {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws) return reject(new Error("No websocket"));
      const timer = setTimeout(() => { cleanup(); reject(new Error("Timed out waiting for realtime event")); }, timeoutMs);
      const onMessage = async (data) => {
        cleanup();
        try { resolve(JSON.parse(await eventDataToString(data))); }
        catch (e) { reject(e); }
      };
      const onClose = (code, reason) => {
        cleanup();
        // Surface that the socket closed BEFORE any event arrived (the
        // session-start 1006 case) so connect() can classify it (bd-d0124f).
        const err = new Error("WebSocket closed");
        err.wsClosedBeforeEvent = true;
        err.wsCloseCode = code;
        err.wsCloseReason = reason ? String(reason) : "";
        reject(err);
      };
      const onError = (e) => { cleanup(); reject(new Error(`WebSocket error: ${e.message || "unknown"}`)); };
      const cleanup = () => {
        clearTimeout(timer);
        ws.off("message", onMessage);
        ws.off("close", onClose);
        ws.off("error", onError);
      };
      ws.once("message", onMessage);
      ws.once("close", onClose);
      ws.once("error", onError);
    });
  }

  // Non-destructive connectivity probe (bd-c3ac07): open the realtime WS, wait
  // briefly for session.created, then close — classifying connected / ga-only /
  // auth / session-start-1006 / config WITHOUT touching the live session or
  // starting a mic. Powers `/rt probe`. Reuses the GA + 1006 + auth classifiers.
  async probeConnect({ timeoutMs = 8000 } = {}) {
    const directAzure = this.config.directAzure;
    const apiKey = directAzure
      ? env("PI_RT_AZURE_API_KEY", "AZURE_CANADACENTRAL_API_KEY", "AZURE_OPENAI_API_KEY")
      : env("PI_RT_API_KEY", "OPENAI_API_KEY");
    const url = directAzure && this.config.azureEndpoint
      ? azureRealtimeUrl(this.config.azureEndpoint, this.config.azureDeployment || this.config.model, this.config.azureApiVersion, this.config.azureProtocol)
      : realtimeUrl(this.config.baseUrl, this.config.model);
    if (!apiKey) return { ok: false, kind: "auth", detail: directAzure ? "no Azure key (PI_RT_AZURE_API_KEY/AZURE_CANADACENTRAL_API_KEY)" : "no OpenAI/proxy key (OPENAI_API_KEY/PI_RT_API_KEY)", url };
    if (directAzure && !this.config.azureEndpoint) return { ok: false, kind: "config", detail: "azure endpoint unset (PI_RT_AZURE_ENDPOINT)", url };
    const headers = realtimeWsHeaders({ directAzure, apiKey, betaHeader: this.config.betaHeader });
    let ws;
    try {
      const WS = await getRealtimeWebSocketConstructor();
      ws = new WS(url, { perMessageDeflate: false, handshakeTimeout: timeoutMs, headers });
      ws.binaryType = "arraybuffer";
    } catch (e) { return { ok: false, kind: "error", detail: e?.message || String(e), url }; }
    const result = await new Promise((resolve) => {
      let done = false;
      const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
      const timer = setTimeout(() => finish({ ok: false, kind: "timeout", detail: `no session.created within ${timeoutMs}ms` }), timeoutMs);
      ws.once("message", async (data) => {
        try {
          const m = JSON.parse(await eventDataToString(data));
          if (m.type === "session.created") finish({ ok: true, kind: "connected", detail: `session.created (${m.session?.type || "?"})` });
          else if (m.type === "error") {
            const text = JSON.stringify(m.error || m);
            const kind = /only available on the GA API/i.test(text) ? "ga-only" : isAuthFailure(text) ? "auth" : "server-error";
            finish({ ok: false, kind, detail: text.slice(0, 200) });
          } else finish({ ok: true, kind: "connected", detail: `first event ${m.type}` });
        } catch (e) { finish({ ok: false, kind: "error", detail: e?.message || "bad event" }); }
      });
      ws.once("close", (code) => finish({ ok: false, kind: "session-start-1006", detail: realtimeSessionStartFailureReason(code) }));
      ws.once("error", (e) => finish({ ok: false, kind: isAuthFailure(e?.message || "") ? "auth" : "error", detail: e?.message || "unknown" }));
    });
    try { ws.close(); } catch {}
    return { ...result, url };
  }

  send(obj) {
    if (!isRealtimeWebSocketOpen(this.ws)) {
      throw new Error("Realtime WebSocket is not open");
    }
    this.ws.send(JSON.stringify(obj));
  }

  installReceiveLoop() {
    const ws = this.ws;
    if (!ws) return;
    ws.on("message", async (data) => {
      let msg;
      try { msg = JSON.parse(await eventDataToString(data)); }
      catch (e) { this.notify(`Bad realtime message: ${e.message}`, "warning"); return; }
      try { this.handleEvent(msg); }
      catch (e) { this.notify(`Realtime handler error: ${e.message}`, "error"); }
    });
    ws.on("close", () => {
      this.connected = false;
      this.setPhase("idle");
      this.player.close();
      this.markResponseIdle();
      this.failPending(new Error("Realtime WebSocket closed"));
      this.updateStatus();
      this.scheduleReconnect("Realtime WebSocket closed");
    });
    ws.on("error", (e) => {
      const err = new Error(`Realtime WebSocket error: ${e.message || "unknown"}`);
      this.lastResponseError = err.message;
      this.setPhase("error");
      this.notify(err.message, "error");
      this.failPending(err);
      this.scheduleReconnect(err.message);
    });
  }

  failPending(err) {
    if (!this.current) {
      this.settleAudioTurn();
      if (this.phase === "speaking" || this.phase === "thinking") this.setPhase("idle");
      return;
    }
    const { stream, partial } = this.current;
    partial.stopReason = "error";
    partial.errorMessage = err.message || String(err);
    stream.push({ type: "error", reason: "error", error: partial });
    stream.end(partial);
    this.current = null;
    this.settleAudioTurn();
    if (this.phase === "speaking" || this.phase === "thinking") this.setPhase("idle");
  }

  // -------------------------------------------------------------------------
  // Server response slot (one open response per conversation)
  // -------------------------------------------------------------------------

  // Called on response.created. Everything after this point until the matching
  // response.done would make a fresh response.create fail.
  markResponseInFlight(responseId) {
    this.responseInFlight = true;
    this.activeResponseId = responseId || null;
  }

  // Called on response.done (and on close/teardown): the server can accept a
  // new response.create again. Wakes anything waiting for the slot.
  markResponseIdle() {
    this.responseInFlight = false;
    this.activeResponseId = null;
    const waiters = this.responseIdleWaiters;
    this.responseIdleWaiters = [];
    for (const waiter of waiters) {
      try { waiter(true); } catch {}
    }
  }

  // Resolves true once the server reports the open response finished, false if
  // the wait timed out. A timeout also force-clears the flag: a missing
  // response.done must never wedge every later turn.
  waitForResponseIdle(timeoutMs = Number(env("PI_RT_RESPONSE_SLOT_TIMEOUT_MS") || 5000)) {
    if (!this.responseInFlight) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const waiter = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        const idx = this.responseIdleWaiters.indexOf(waiter);
        if (idx >= 0) this.responseIdleWaiters.splice(idx, 1);
        this.responseInFlight = false;
        this.activeResponseId = null;
        waiter(false);
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      this.responseIdleWaiters.push(waiter);
    });
  }

  // Make room for this turn's response.create. Cancels the open response (the
  // user has spoken/typed again, so the old answer is stale) and waits for the
  // server to confirm it closed.
  async acquireResponseSlot({ cancel = true } = {}) {
    if (!this.responseInFlight) return true;
    if (cancel) {
      try { this.send({ type: "response.cancel" }); } catch {}
    }
    return await this.waitForResponseIdle();
  }

  // Remember a response id whose turn is over (retired or finalized) so its
  // trailing deltas cannot be appended to whatever turn comes next. Bounded.
  noteStaleResponseId(responseId) {
    if (!responseId) return;
    this.supersededResponseIds.add(responseId);
    while (this.supersededResponseIds.size > 8) {
      const oldest = this.supersededResponseIds.values().next().value;
      this.supersededResponseIds.delete(oldest);
    }
  }

  // Retire a per-response state whose Pi turn is being replaced (barge-in +
  // abort leaves the stream open). Ends the old stream as aborted so Pi's turn
  // does not hang, and remembers its response id so trailing deltas are dropped
  // rather than appended to the new turn's transcript.
  retireCurrent(reason = "superseded by a new realtime turn") {
    const state = this.current;
    if (!state) return;
    this.current = null;
    this.noteStaleResponseId(state.responseId);
    try {
      state.partial.stopReason = "aborted";
      state.partial.errorMessage = reason;
      state.stream.push({ type: "error", reason: "aborted", error: state.partial });
      state.stream.end(state.partial);
    } catch {}
  }

  // "Conversation already has an active response in progress": the server is
  // still finishing the previous response. Failing the pending turn here is what
  // dropped the model transcript and wedged VAD, so cancel the stale response
  // and re-issue THIS turn's response.create once the slot frees up.
  handleResponseBusyError(msg) {
    const maxRetries = Number(env("PI_RT_RESPONSE_BUSY_MAX_RETRIES") || 2);
    if (!this.current || this.responseBusyRetries >= maxRetries) {
      this.lastResponseError = msg;
      this.failPending(new Error(msg));
      return;
    }
    this.responseBusyRetries += 1;
    // Our create was rejected, so nothing on the wire belongs to this turn until
    // the retry is acknowledged with response.created.
    this.current.awaitingRetry = true;
    // We know a response is open even if we never saw its response.created
    // (e.g. it was created before this session object started tracking).
    if (!this.responseInFlight) this.markResponseInFlight(null);
    const responseObj = this.lastResponseObject || this._makeResponseObject();
    const turn = this.current;
    if (this.config.debug) this.notify(`Realtime: previous response still open; cancelling and retrying this turn (${this.responseBusyRetries}/${maxRetries}).`, "info");
    this.acquireResponseSlot({ cancel: true }).then((idle) => {
      if (this.current !== turn) return;      // turn already settled or replaced
      // idle === false means the wait timed out. The slot flag is force-cleared
      // in that case, so try the create anyway: a still-busy server just returns
      // another busy error, which is bounded by maxRetries.
      if (!idle && this.config.debug) this.notify("Realtime: previous response never reported done; retrying the create anyway.", "warning");
      try { this.send({ type: "response.create", response: responseObj }); }
      catch (e) { this.failPending(new Error(`Realtime response retry failed: ${e.message}`)); }
    }).catch((e) => {
      if (this.current === turn) this.failPending(e instanceof Error ? e : new Error(String(e)));
    });
  }

  // Clear the audio-turn latch and, if a mic commit arrived while a turn was
  // already in flight, replay it now instead of dropping the utterance.
  settleAudioTurn() {
    this.pendingAudioTurnPending = false;
    if (!this.audioTurnQueued) return;
    this.audioTurnQueued = false;
    const timer = setTimeout(() => {
      if (this.current || this.pendingAudioTurnPending || this.compacting) return;
      if (!this.connected || this.config.sttOnly) return;
      this.triggerCommittedAudioTurn();
    }, 0);
    timer.unref?.();
  }

  // -------------------------------------------------------------------------
  // session.update — instructions + tools + audio mode
  // -------------------------------------------------------------------------

  toolsListKey(tools) {
    if (!tools || !tools.length) return "[]";
    return JSON.stringify(tools.map((t) => [t.name, t.description, t.parameters]));
  }

  buildToolsForRealtime(tools) {
    if (!tools || !tools.length) return [];
    return tools.map((t) => {
      // Pi tools carry TypeBox-shaped JSON schema, which is fine for realtime —
      // realtime accepts a plain Object schema with type/properties/required.
      const schema = t.parameters || { type: "object", properties: {}, required: [] };
      return {
        type: "function",
        name: t.name,
        description: t.description || "",
        parameters: {
          type: "object",
          properties: schema.properties ?? {},
          required: schema.required ?? [],
          ...(schema.additionalProperties !== undefined ? { additionalProperties: schema.additionalProperties } : {}),
        },
      };
    });
  }

  audioModeNow() {
    return this.config.audioEnabled ? "audio" : "text";
  }

  realtimeInstructions(systemPrompt = "") {
    const text = String(systemPrompt || "").trim();
    return text ? `${REALTIME_INSTRUCTIONS_PREFIX}\n\n${text}` : REALTIME_INSTRUCTIONS_PREFIX;
  }

  currentTurnDetection() {
    // Server VAD: speak, fall silent, server commits + transcribes the segment.
    // create_response stays false so Pi still owns the response turn (so tools,
    // history, approvals all flow through the normal agent loop).
    if (this.mic && (this.micMode === "vad" || this.micMode === "continuous")) {
      return buildServerVadTurnDetection({ threshold: this.config.vadThreshold });
    }
    return null;
  }

  sendTurnDetectionUpdate() {
    if (!this.connected || !isRealtimeWebSocketOpen(this.ws)) return;
    const turnDetection = this.currentTurnDetection();
    const sessionPayload = this.sessionShape === "ga"
      ? { type: "realtime", audio: { input: { turn_detection: turnDetection } } }
      : { turn_detection: turnDetection };
    try { this.send({ type: "session.update", session: sessionPayload }); } catch {}
  }

  async maybeApplySession({ systemPrompt, tools }) {
    const audioMode = this.audioModeNow();
    const toolsKey = this.toolsListKey(tools);
    const sysChanged = systemPrompt !== this.systemPromptApplied;
    const toolsChanged = toolsKey !== this.toolsAppliedKey;
    const audioChanged = audioMode !== this.audioModeApplied;
    if (!sysChanged && !toolsChanged && !audioChanged) return;

    const realtimeTools = this.buildToolsForRealtime(tools);
    const transcription = this.config.transcriptionModel
      ? {
          model: this.config.transcriptionModel,
          language: env("PI_RT_TRANSCRIPTION_LANGUAGE") || "en",
          ...(env("PI_RT_TRANSCRIPTION_PROMPT") ? { prompt: env("PI_RT_TRANSCRIPTION_PROMPT") } : {}),
        }
      : null;
    const sessionPayload = this.sessionShape === "ga"
      ? {
          type: "realtime",
          output_modalities: audioMode === "audio" ? ["audio"] : ["text"],
          audio: {
            input: {
              format: { type: "audio/pcm", rate: SAMPLE_RATE },
              transcription,
              turn_detection: this.currentTurnDetection(),
            },
            output: {
              format: { type: "audio/pcm", rate: SAMPLE_RATE },
              voice: this.config.voice,
              ...(this.config.speed && this.config.speed !== 1 ? { speed: this.config.speed } : {}),
            },
          },
          tools: realtimeTools,
          tool_choice: realtimeTools.length ? "auto" : "none",
        }
      : {
          modalities: audioMode === "audio" ? ["audio", "text"] : ["text"],
          voice: this.config.voice,
          input_audio_format: "pcm16",
          output_audio_format: "pcm16",
          input_audio_transcription: transcription,
          turn_detection: this.currentTurnDetection(),
          tools: realtimeTools,
          tool_choice: realtimeTools.length ? "auto" : "none",
        };

    sessionPayload.instructions = this.realtimeInstructions(systemPrompt);

    this.send({ type: "session.update", session: sessionPayload });

    this.systemPromptApplied = systemPrompt || null;
    this.toolsAppliedKey = toolsKey;
    this.audioModeApplied = audioMode;
  }

  realtimeCallId(originalId) {
    const raw = String(originalId || "");
    if (!raw) return null;
    // Tool calls emitted by the live realtime model already exist in the
    // server-side conversation under this exact call_id. Tool results must use
    // that same id; remapping them creates "tool_call_id not found" errors.
    if (this.callIdsEmittedByModel.has(raw)) return raw;
    const existing = this.realtimeCallIdByOriginal.get(raw);
    if (existing) return existing;
    if (raw.length <= 32) {
      this.realtimeCallIdByOriginal.set(raw, raw);
      return raw;
    }
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      hash ^= raw.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    const id = `call_${hash.toString(36)}_${this.realtimeCallIdByOriginal.size.toString(36)}`.slice(0, 32);
    this.realtimeCallIdByOriginal.set(raw, id);
    return id;
  }

  // -------------------------------------------------------------------------
  // History forwarding — push the new tail of context.messages into WSS
  // -------------------------------------------------------------------------

  textContentJoined(content) {
    if (!content) return "";
    if (typeof content === "string") return content;
    return content
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
  }

  normalizeTranscript(text) {
    return String(text || "").trim().replace(/\s+/g, " ");
  }

  markSpokenTranscript(text) {
    const normalized = this.normalizeTranscript(text);
    if (!normalized) return;
    this.pendingSpokenTranscripts.push({ text: normalized, timestamp: Date.now() });
    this.spokenUserSkipCount += 1;
    // Bound the queue and discard stale entries.
    const cutoff = Date.now() - 5 * 60 * 1000;
    this.pendingSpokenTranscripts = this.pendingSpokenTranscripts
      .filter((t) => t.timestamp >= cutoff)
      .slice(-20);
  }

  beginCompactionWindow() {
    this.compacting = true;
    this.compactionStartedAt = Date.now();
    if (this.compactionFallbackTimer) clearTimeout(this.compactionFallbackTimer);
    this.compactionFallbackTimer = setTimeout(() => {
      if (this.compacting) this.finishCompactionWindow();
    }, 30_000);
    this.compactionFallbackTimer.unref?.();
  }

  finishCompactionWindow() {
    this.compacting = false;
    this.compactionStartedAt = 0;
    if (this.compactionFallbackTimer) clearTimeout(this.compactionFallbackTimer);
    this.compactionFallbackTimer = null;
    if (this.audioTurnDeferredForCompaction) {
      this.audioTurnDeferredForCompaction = false;
      this.triggerCommittedAudioTurn();
    }
  }

  triggerCommittedAudioTurn() {
    if (this.compacting) {
      this.audioTurnDeferredForCompaction = true;
      this.lastTurnInputMode = "audio";
      this.updateStatus();
      return;
    }
    if (this.pendingAudioTurnPending) {
      // A previous audio turn has not settled yet (classic barge-in: the user
      // interrupted, spoke again, and the old response is still closing). Drop-
      // ping this commit is why "speak over the assistant" used to look like a
      // dead mic; remember it and re-fire from settleAudioTurn().
      this.audioTurnQueued = true;
      this.lastTurnInputMode = "audio";
      this.updateStatus();
      return;
    }
    this.pendingAudioTurnPending = true;
    this.lastTurnInputMode = "audio";
    try {
      this.pi.sendMessage?.({
        customType: RT_CUSTOM_TYPE,
        content: REALTIME_AUDIO_TURN_MESSAGE,
        display: false,
        details: { role: "audio-turn", inputMode: "audio" },
      }, { triggerTurn: true, deliverAs: "followUp" });
    } catch (e) {
      this.notify(`sendMessage failed: ${e.message}`, "warning");
    }
  }

  consumeSpokenTranscript(text) {
    const normalized = this.normalizeTranscript(text);
    if (!normalized) return false;
    const idx = this.pendingSpokenTranscripts.findIndex((t) => t.text === normalized);
    if (idx === -1) return false;
    this.pendingSpokenTranscripts.splice(idx, 1);
    return true;
  }

  forwardMessage(msg) {
    if (msg.role === "user") {
      const text = this.textContentJoined(msg.content);
      // If this user message came from mic transcription, the realtime session
      // already has the actual audio item. Do not duplicate it as text.
      // Counter-based dedup is robust to text normalization differences between
      // the transcription event and Pi's sendUserMessage payload.
      if (this.spokenUserSkipCount > 0) {
        this.spokenUserSkipCount -= 1;
        this.consumeSpokenTranscript(text);
        return;
      }
      if (this.consumeSpokenTranscript(text)) return;
      // realtime doesn't accept image content for input — drop with a note.
      if (Array.isArray(msg.content) && msg.content.some((c) => c?.type === "image")) {
        this.notify("Realtime: dropped image content from user message (unsupported)", "warning");
      }
      if (!text.trim()) return;
      this.send({
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      });
      return;
    }

    if (msg.role === "assistant") {
      // Skip assistant messages this realtime session already produced: Pi
      // appends our own reply to canonical history and replays it next turn,
      // but the realtime server already holds that response. Re-injecting it as
      // a conversation.item.create is the post-first-turn "echo" injection that
      // makes the model react to its own prior words. Matched by emitted
      // response id, or defensively by the realtime provider tag. Tool calls
      // remain guarded independently by callIdsEmittedByModel below.
      const selfAuthored = (msg.responseId && this.responseIdsEmittedByModel.has(msg.responseId))
        || msg.provider === "openai-realtime"
        || msg.api === REALTIME_API;
      if (selfAuthored) return;
      // Walk content in order; emit text and tool_calls separately.
      for (const c of (msg.content || [])) {
        if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) {
          this.send({
            type: "conversation.item.create",
            item: { type: "message", role: "assistant", content: [{ type: "text", text: c.text }] },
          });
        } else if (c?.type === "toolCall") {
          // Skip tool_calls the model already emitted in this WSS — they
          // are already in the conversation history server-side.
          if (this.callIdsEmittedByModel.has(c.id)) continue;
          const callId = this.realtimeCallId(c.id);
          if (!callId) continue;
          this.send({
            type: "conversation.item.create",
            item: {
              type: "function_call",
              call_id: callId,
              name: c.name,
              arguments: JSON.stringify(c.arguments || {}),
            },
          });
        }
      }
      return;
    }

    if (msg.role === "toolResult") {
      const output = truncateToolOutput(this.textContentJoined(msg.content));
      const callId = this.realtimeCallId(msg.toolCallId);
      if (!callId) return;
      this.send({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: msg.isError ? `[error]\n${output}` : output,
        },
      });
      return;
    }
  }

  forwardNewMessages(messages) {
    const tail = messages.slice(this.forwardedMessageCount);
    for (const msg of tail) this.forwardMessage(msg);
    this.forwardedMessageCount = messages.length;
  }

  forwardSummaryMessages(messages) {
    if (this.forwardedMessageCount > 0) {
      this.forwardNewMessages(messages);
      return;
    }
    const { currentTurn } = splitCurrentTurn(messages);
    for (const msg of currentTurn) this.forwardMessage(msg);
    this.forwardedMessageCount = messages.length;
  }

  // -------------------------------------------------------------------------
  // streamSimple — main entry point. Pi calls this once per turn.
  // -------------------------------------------------------------------------

  streamSimple(model, context, options) {
    // We must return synchronously; do the async part in an IIFE.
    const stream = new AssistantMessageEventStream();
    this._driveTurn(model, context, options, stream).catch((e) => {
      const partial = this._makeBasePartial(model);
      partial.stopReason = "error";
      partial.errorMessage = e?.message || String(e);
      stream.push({ type: "error", reason: "error", error: partial });
      stream.end(partial);
    });
    return stream;
  }

  _makeBasePartial(model) {
    return {
      role: "assistant",
      content: [],
      api: REALTIME_API,
      provider: "openai-realtime",
      model: model?.id || this.config.model,
      responseModel: undefined,
      responseId: undefined,
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
  }

  async _driveTurn(model, context, options, stream) {
    // 0. Safety: refuse to drive non-realtime models. Pi shouldn't route them
    // here based on provider registration, but if a stale model selection or
    // misconfig points at us, fail loudly instead of opening a WSS to a
    // non-realtime model id.
    if (!isRealtimeModel(model)) {
      const partial = this._makeBasePartial(model);
      partial.stopReason = "error";
      partial.errorMessage = `realtime-agent: model ${model?.provider}/${model?.id} is not a realtime model`;
      stream.push({ type: "error", reason: "unsupported", error: partial });
      stream.end(partial);
      return;
    }
    // The Pi-selected model is authoritative. Env vars only provide the
    // startup default; if the user runs `/model openai-realtime/gpt-realtime-2`
    // we must connect the WSS to that exact model, not OPENAI_REALTIME_MODEL.
    const selectedModel = model?.id || this.config.model || DEFAULT_MODEL;
    if (selectedModel !== this.config.model) {
      const wasConnected = this.connected;
      if (wasConnected) await this.close(false);
      this.config.model = selectedModel;
      // In non-explicit Azure mode, keep deployment aligned with the selected
      // model. If PI_RT_AZURE_DEPLOYMENT was set, leave it alone.
      if (!env("PI_RT_AZURE_DEPLOYMENT", "AZURE_CANADACENTRAL_DEPLOYMENT")) {
        this.config.azureDeployment = selectedModel;
      }
    }

    const contextWindow = Number(model?.contextWindow || REALTIME_CONTEXT_WINDOW_TOKENS);
    const fullContextTokens = estimateRealtimeContextTokens(context || {});
    const estimatedTokens = this.config.summaryContext ? estimateRealtimeSummaryContextTokens(context || {}) : fullContextTokens;
    if (estimatedTokens > contextWindow) {
      const mode = this.config.summaryContext ? "summary context" : "full history";
      const advice = this.config.summaryContext
        ? "Compact the Pi session first or reduce the current turn before retrying realtime."
        : "Run /rt summary=true to send a compact summary instead of full history.";
      const message = `Realtime ${mode} is too large for ${selectedModel}: estimated ${estimatedTokens.toLocaleString()} tokens exceeds ${contextWindow.toLocaleString()} token context. ${advice}`;
      this.notify(message, "error");
      throw new Error(message);
    }

    // 1. Ensure WSS
    if (!this.connected) await this.connect(this.lastCtx);

    // 2. session.update if anything changed
    const { history: summaryHistory } = this.config.summaryContext ? splitCurrentTurn(context?.messages || []) : { history: [] };
    const summaryText = this.config.summaryContext ? buildRealtimeSummaryText(summaryHistory) : "";
    const systemPrompt = summaryText.trim()
      ? `${context?.systemPrompt || ""}\n\n${summaryText}`
      : (context?.systemPrompt || "");
    await this.maybeApplySession({
      systemPrompt,
      tools: context?.tools || [],
    });

    // 3. Forward new messages
    if (this.config.summaryContext) this.forwardSummaryMessages(context?.messages || []);
    else this.forwardNewMessages(context?.messages || []);

    // 4. Claim the server's single response slot BEFORE this turn's state
    // exists. The realtime server keeps at most one open response per
    // conversation, so a barge-in turn must cancel/await the previous one;
    // otherwise response.create is rejected with "Conversation already has an
    // active response in progress", which used to error out this turn and swallow
    // the model transcript. Retiring first also means the old response's
    // response.done finalizes the OLD stream, never this one.
    this.retireCurrent("superseded by a new realtime turn");
    // Only awaited when the slot is actually busy: an unconditional await would
    // add a microtask before this.current is published, which loses events that
    // arrive in the same tick as the turn start.
    if (this.responseInFlight) await this.acquireResponseSlot({ cancel: true });

    // 5. Build per-response state
    const partial = this._makeBasePartial(model);
    const state = {
      stream,
      partial,
      // Tracks open content blocks
      currentTextIndex: -1,
      audioTranscriptOpen: false,        // are we streaming via audio_transcript
      plainTextOpen: false,              // ...or via output_text
      thinkingIndex: -1,                 // open commentary/preamble thinking block
      openBlockItemId: null,             // output item that owns the open block
      itemPhases: new Map(),             // item_id -> "commentary" | "final_answer"
      toolBlocks: new Map(),             // call_id -> { contentIndex, argString }
      responseId: null,
      awaitingRetry: false,             // create rejected by a busy slot; retry pending
      audioChunks: [],                   // raw PCM16 chunks for /rt-play
      audioBytes: 0,
      cancelled: false,
    };
    this.current = state;
    this.responseBusyRetries = 0;
    this.player.resetResponse();
    this.setPhase("thinking");

    // 6. Push start event
    stream.push({ type: "start", partial });

    // 7. Wire abort
    if (options?.signal) {
      const onAbort = () => {
        state.cancelled = true;
        try { this.send({ type: "response.cancel" }); } catch {}
      };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    // 8. response.create
    const responseObj = this._makeResponseObject();
    this.lastResponseObject = responseObj;
    this.send({ type: "response.create", response: responseObj });
    this.updateStatus();
  }

  _makeResponseObject() {
    const audioMode = this.audioModeNow();
    const response = this.sessionShape === "ga"
      ? { output_modalities: audioMode === "audio" ? ["audio"] : ["text"] }
      : { modalities: audioMode === "audio" ? ["audio", "text"] : ["text"] };
    if (this.config.speed && this.config.speed !== 1 && !this.speedRejected) response.speed = this.config.speed;

    const sendReasoning = this.config.sendReasoning
      || (this.config.directAzure && (this.config.azureProtocol === "v1" || this.config.azureProtocol === "GA"));
    // Only the GPT Realtime 2.x family accepts response.reasoning. Gating on the
    // selected model keeps the reasoning-on-by-default posture from costing a
    // rejected response (and a reasoningRejected latch) on gpt-realtime.
    if (
      sendReasoning &&
      realtimeModelSupportsReasoning(this.config.model) &&
      !this.reasoningRejected &&
      this.config.reasoningEffort &&
      this.config.reasoningEffort !== "off"
    ) {
      response.reasoning = { effort: this.config.reasoningEffort };
    }
    return response;
  }

  // -------------------------------------------------------------------------
  // Event translation: realtime → AssistantMessageEvent
  // -------------------------------------------------------------------------

  _openTextBlock(state, source) {
    if (state.currentTextIndex !== -1) return;
    this._closeThinkingBlock(state);
    const block = { type: "text", text: "" };
    state.partial.content.push(block);
    state.currentTextIndex = state.partial.content.length - 1;
    if (source === "audio") state.audioTranscriptOpen = true;
    else state.plainTextOpen = true;
    state.stream.push({ type: "text_start", contentIndex: state.currentTextIndex, partial: state.partial });
  }

  // Commentary preambles render as a Pi thinking block by default, so the
  // "let me think about that..." filler is visibly separate from the answer
  // while still being spoken. See lib/realtime-phases.js.
  _openThinkingBlock(state) {
    if (state.thinkingIndex !== -1) return;
    this._closeTextBlock(state);
    const block = { type: "thinking", thinking: "" };
    state.partial.content.push(block);
    state.thinkingIndex = state.partial.content.length - 1;
    state.stream.push({ type: "thinking_start", contentIndex: state.thinkingIndex, partial: state.partial });
  }

  _closeThinkingBlock(state) {
    if (state.thinkingIndex === -1) return;
    const idx = state.thinkingIndex;
    const block = state.partial.content[idx];
    state.thinkingIndex = -1;
    state.stream.push({ type: "thinking_end", contentIndex: idx, content: block.thinking, partial: state.partial });
  }

  _appendThinking(state, delta) {
    if (!delta) return;
    this._openThinkingBlock(state);
    const block = state.partial.content[state.thinkingIndex];
    block.thinking += delta;
    state.stream.push({
      type: "thinking_delta",
      contentIndex: state.thinkingIndex,
      delta,
      partial: state.partial,
    });
  }

  // Phase of the output item a delta belongs to. Untagged items (and every
  // pre-2.x model) are final_answer, so behavior there is unchanged.
  _phaseForItem(state, itemId) {
    if (!itemId) return state.lastItemPhase || "final_answer";
    return state.itemPhases.get(itemId) || "final_answer";
  }

  // A new output item starts: close whatever block the previous item owned so
  // a commentary preamble and the final answer never share one block. In
  // commentary=text mode everything is deliberately merged into one transcript
  // block, matching pre-phase rendering.
  _startOutputItem(state, itemId, phase) {
    if (itemId) state.itemPhases.set(itemId, phase);
    state.lastItemPhase = phase;
    const merged = normalizeCommentaryMode(this.config.commentaryMode) === "text";
    if (!merged && state.openBlockItemId && state.openBlockItemId !== itemId) {
      this._closeTextBlock(state);
      this._closeThinkingBlock(state);
    }
    state.openBlockItemId = itemId || state.openBlockItemId;
  }

  _appendText(state, delta, source, itemId) {
    if (!delta) return;
    // Decide which text stream "owns" this block.  When audio is enabled, we
    // prefer the audio_transcript stream for the user-visible text and ignore
    // the (usually-empty) plain text.  When audio is disabled, the model
    // emits plain text only.
    if (this.config.audioEnabled && source === "text") return;
    if (!this.config.audioEnabled && source === "audio") return;

    if (isCommentaryPhase(this._phaseForItem(state, itemId))) {
      const mode = normalizeCommentaryMode(this.config.commentaryMode);
      // hidden: the preamble is still spoken, just not transcribed into history.
      if (mode === "hidden") return;
      if (mode === "thinking") {
        this._appendThinking(state, delta);
        return;
      }
      // mode === "text": fall through and inline it with the answer.
    }

    this._openTextBlock(state, source);
    const block = state.partial.content[state.currentTextIndex];
    block.text += delta;
    state.stream.push({
      type: "text_delta",
      contentIndex: state.currentTextIndex,
      delta,
      partial: state.partial,
    });
  }

  _closeTextBlock(state) {
    if (state.currentTextIndex === -1) return;
    const idx = state.currentTextIndex;
    const block = state.partial.content[idx];
    state.stream.push({ type: "text_end", contentIndex: idx, content: block.text, partial: state.partial });
    state.currentTextIndex = -1;
    state.audioTranscriptOpen = false;
    state.plainTextOpen = false;
  }

  _openToolBlock(state, item) {
    const callId = item.call_id || item.id;
    if (!callId) return;
    if (state.toolBlocks.has(callId)) return;
    // Close any pending text block and flush any spoken preamble before starting
    // tool calls. Without this, the buffered "I'll check..." audio can start
    // after the tool result, which sounds backwards to the operator.
    this._closeTextBlock(state);
    this._closeThinkingBlock(state);
    this.player.flush();
    const block = { type: "toolCall", id: callId, name: item.name || "", arguments: {} };
    state.partial.content.push(block);
    const contentIndex = state.partial.content.length - 1;
    state.toolBlocks.set(callId, { contentIndex, argString: "", name: item.name || "" });
    state.stream.push({ type: "toolcall_start", contentIndex, partial: state.partial });
  }

  _appendToolArgs(state, callId, delta, name) {
    if (!callId) return;
    let entry = state.toolBlocks.get(callId);
    if (!entry) {
      this._openToolBlock(state, { call_id: callId, name });
      entry = state.toolBlocks.get(callId);
      if (!entry) return;
    }
    if (name && !entry.name) {
      entry.name = name;
      state.partial.content[entry.contentIndex].name = name;
    }
    entry.argString += delta || "";
    if (delta) {
      state.stream.push({
        type: "toolcall_delta",
        contentIndex: entry.contentIndex,
        delta,
        partial: state.partial,
      });
    }
  }

  _closeToolBlock(state, callId, finalArgsString, finalName) {
    const entry = state.toolBlocks.get(callId);
    if (!entry) return;
    if (finalName) entry.name = finalName;
    if (finalArgsString) entry.argString = finalArgsString;
    let parsedArgs = {};
    try { parsedArgs = entry.argString ? JSON.parse(entry.argString) : {}; }
    catch { parsedArgs = { __parse_error: true, raw: entry.argString }; }
    const block = state.partial.content[entry.contentIndex];
    block.name = entry.name;
    block.arguments = parsedArgs;
    this.callIdsEmittedByModel.add(callId);
    state.stream.push({
      type: "toolcall_end",
      contentIndex: entry.contentIndex,
      toolCall: block,
      partial: state.partial,
    });
  }

  handleEvent(event) {
    const type = event.type;
    if (this.config.debug && type !== "response.audio.delta" && type !== "response.output_audio.delta") {
      this.pi.sendMessage?.({
        customType: RT_CUSTOM_TYPE,
        content: `event ${type}`,
        display: false,
        details: event,
      });
    }

    // Audio bytes — straight to player, never a text event.
    if (type === "response.audio.delta" || type === "response.output_audio.delta") {
      const delta = event.delta;
      if (delta) {
        const chunk = Buffer.from(delta, "base64");
        if (this.current) {
          this.current.audioChunks.push(chunk);
          this.current.audioBytes += chunk.length;
        }
        if (this.phase !== "speaking") {
          // First audio frame of the response: clear any mic frames already
          // appended to the input buffer so the assistant's own voice can't be
          // committed as the next user turn.
          if (this.mic && (this.micMode === "vad" || this.micMode === "continuous")) {
            try { this.send({ type: "input_audio_buffer.clear" }); } catch {}
            this.lastMicBytes = 0;
          }
        }
        this.setPhase("speaking");
        this.player.play(chunk);
      }
      return;
    }
    if (type === "response.audio.done" || type === "response.output_audio.done") {
      this.player.flush();
      // After speakers stop, suppress mic input briefly so any speaker tail
      // bleed isn't committed as the next user turn.
      const tailMs = Number(env("PI_RT_POST_SPEECH_MUTE_MS") || 800);
      this.micMuteUntilTs = Date.now() + tailMs;
      if (this.mic && (this.micMode === "vad" || this.micMode === "continuous")) {
        try { this.send({ type: "input_audio_buffer.clear" }); } catch {}
        this.lastMicBytes = 0;
      }
      // Keep phase as speaking until response.done; audio.done can arrive before
      // final text/tool metadata.
      this.updateStatus();
      return;
    }

    if (type === "input_audio_buffer.speech_started") {
      this.player.interrupt();
      this.pendingTranscriptText = "";
      try { this.lastCtx?.ui?.setStatus?.("rt-transcript", undefined); } catch {}
      this.playChime("speech-start");
      this.vadSpeech = true;
      this.setPhase("recording");
      // Optional: barge-in also aborts Pi's in-flight agent loop (text +
      // tool chain). Defaults on; disable with PI_RT_BARGE_IN_ABORTS_AGENT=0.
      if (!this.compacting && envBool("PI_RT_BARGE_IN_ABORTS_AGENT", true)) {
        try { this.lastCtx?.agent?.abort?.(); } catch {}
      }
      this.updateStatus();
      return;
    }

    // Mic transcription deltas are display-only until the server reports the
    // completed transcript. STT-only commits on completion; full realtime never
    // injects transcript text as a model prompt.
    if (
      type === "conversation.item.input_audio_transcription.delta" ||
      type === "conversation.item.input_audio_transcription.partial" ||
      type === "input_audio_transcription.delta"
    ) {
      const delta = String(event.delta ?? event.transcript ?? event.text ?? "");
      if (delta) {
        this.pendingTranscriptText = event.transcript || event.text ? delta : `${this.pendingTranscriptText}${delta}`;
        this.showTranscriptStatus(this.pendingTranscriptText, { pending: true });
      }
      return;
    }

    // Mic transcription: STT-only injects a user text message. Full realtime
    // treats the transcript as display-only because the model response is
    // grounded in the committed audio item.
    if (type === "conversation.item.input_audio_transcription.completed") {
      const text = String(event.transcript || this.pendingTranscriptText || "").trim();
      this.pendingTranscriptText = "";
      this.clearPendingCommitTimer();
      if (this.config.sttOnly) this.setPhase("idle");
      if (text && this.config.sttOnly) {
        this.lastTurnInputMode = "transcript";
        this.showTranscriptStatus(text, { pending: false, notify: true });
        this.markSpokenTranscript(text);
        try { this.pi.sendUserMessage(labelUntrustedTranscript(text), { deliverAs: "followUp", streamingBehavior: "followUp" }); } catch (e) { this.notify(`sendUserMessage failed: ${e.message}`, "warning"); }
      } else if (!this.config.sttOnly) {
        // Full realtime already triggers the Pi turn from input_audio_buffer.committed
        // so inference is based on the committed audio item, not this transcript.
        // Keep the transcript visible for the operator, but do not inject it as
        // a user text prompt or forward it to the model. Also avoid leaving the
        // session in a stale "transcribing" phase; transcription is not a
        // user-visible blocking state for full realtime.
        if (text) {
          this.lastTranscript = text;
          this.showTranscriptStatus(text, { pending: false, notify: true });
        }
        if (!this.current && this.phase === "transcribing") this.setPhase("idle");
        else this.updateStatus();
      }
      return;
    }

    if (type === "conversation.item.input_audio_transcription.failed") {
      this.clearPendingCommitTimer();
      const err = event.error?.message || event.error || "audio transcription failed";
      if (this.config.sttOnly) {
        this.setPhase("idle");
        this.notify(`Realtime transcription failed: ${err}`, "warning");
      } else {
        if (!this.current && this.phase === "transcribing") this.setPhase("idle");
        else this.updateStatus();
      }
      return;
    }

    if (type === "input_audio_buffer.speech_stopped") {
      this.vadSpeech = false;
      this.playChime("speech-end");
      if (this.config.sttOnly) {
        this.setPhase("transcribing");
        this.startPendingCommitTimer();
      } else {
        this.clearPendingCommitTimer();
        this.setPhase("thinking");
      }
      return;
    }

    if (type === "input_audio_buffer.committed") {
      this.lastMicBytes = 0;
      if (this.config.sttOnly) {
        this.setPhase("transcribing");
        this.startPendingCommitTimer();
      } else {
        this.clearPendingCommitTimer();
        this.setPhase("thinking");
        this.triggerCommittedAudioTurn();
      }
      return;
    }

    // From here on, everything is response-scoped and only meaningful when we
    // have an active turn.
    const state = this.current;

    // Server response-slot bookkeeping runs even with no active Pi turn: a
    // response can outlive the turn that created it (abort/barge-in), and the
    // slot must free up or every later response.create is rejected.
    const eventResponseId = event.response?.id || event.response_id || null;
    if (type === "response.created") {
      this.markResponseInFlight(eventResponseId);
      if (state) {
        state.responseId = eventResponseId;
        state.partial.responseId = state.responseId || undefined;
        state.awaitingRetry = false;
      }
      return;
    }
    if (type === "response.done" || type === "response.cancelled" || type === "response.incomplete") {
      if (!eventResponseId || !this.activeResponseId || eventResponseId === this.activeResponseId) {
        this.markResponseIdle();
      }
    }

    // Trailing events from a response whose turn is over must not bleed into
    // the transcript of the turn that replaced it.
    if (eventResponseId && this.supersededResponseIds.has(eventResponseId)) return;

    // Errors are handled before the active-turn guard: several of them are
    // recoverable session-level conditions (a busy response slot, a stale
    // cancel) that must settle even when no Pi turn is open.
    if (type === "error") {
      this.handleResponseError(event);
      return;
    }

    if (!state) return;
    // Ownership guards. A turn only owns events from the response it created:
    //  * a mismatched id is another response's event;
    //  * while this turn is waiting to re-issue a rejected create
    //    (awaitingRetry), NO id-carrying event is ours yet — in particular the
    //    previous response's response.done, which would otherwise end this turn
    //    early and swallow its transcript.
    if (eventResponseId && state.responseId && eventResponseId !== state.responseId) return;
    if (eventResponseId && !state.responseId && state.awaitingRetry) return;

    if (
      type === "response.audio_transcript.delta" ||
      type === "response.output_audio_transcript.delta"
    ) {
      this._appendText(state, event.delta || "", "audio", event.item_id);
      return;
    }
    if (
      type === "response.audio_transcript.done" ||
      type === "response.output_audio_transcript.done"
    ) {
      if (state.audioTranscriptOpen) this._closeTextBlock(state);
      this._closeThinkingBlock(state);
      return;
    }

    if (type === "response.text.delta" || type === "response.output_text.delta") {
      this._appendText(state, event.delta || "", "text", event.item_id);
      return;
    }
    if (type === "response.text.done" || type === "response.output_text.done") {
      if (state.plainTextOpen) this._closeTextBlock(state);
      this._closeThinkingBlock(state);
      return;
    }

    if (type === "response.output_item.added") {
      const item = event.item;
      // 2.x tags each output item with a phase (commentary preamble vs the final
      // answer). Record it before any delta for that item arrives.
      const phase = realtimeItemPhase(item, event);
      if (item?.type === "function_call") {
        if (item?.id) state.itemPhases.set(item.id, phase);
        this._openToolBlock(state, item);
      } else {
        this._startOutputItem(state, item?.id, phase);
      }
      return;
    }

    if (type === "response.function_call_arguments.delta") {
      this._appendToolArgs(state, event.call_id || event.item_id, event.delta, event.name);
      return;
    }

    if (type === "response.function_call_arguments.done") {
      this._closeToolBlock(state, event.call_id || event.item_id, event.arguments, event.name);
      return;
    }

    if (type === "response.output_item.done") {
      const item = event.item;
      if (item?.type === "function_call") {
        const callId = item.call_id || item.id;
        // Make sure block exists and is closed with the canonical args.
        if (!state.toolBlocks.has(callId)) this._openToolBlock(state, item);
        this._closeToolBlock(state, callId, item.arguments || "", item.name);
      } else if (!item?.id || item.id === state.openBlockItemId) {
        // Close this item's block so the next phase (usually final_answer after
        // a commentary preamble) opens its own. commentary=text keeps one merged
        // block, so leave it open there.
        if (normalizeCommentaryMode(this.config.commentaryMode) !== "text") {
          this._closeTextBlock(state);
          this._closeThinkingBlock(state);
          state.openBlockItemId = null;
        }
      }
      return;
    }

    if (type === "response.done") {
      // Extend the post-speech mute window on response completion regardless
      // of audio.done timing.
      const tailMs = Number(env("PI_RT_POST_SPEECH_MUTE_MS") || 800);
      this.micMuteUntilTs = Math.max(this.micMuteUntilTs, Date.now() + tailMs);
      if (this.mic && (this.micMode === "vad" || this.micMode === "continuous")) {
        try { this.send({ type: "input_audio_buffer.clear" }); } catch {}
        this.lastMicBytes = 0;
      }
      this._finalizeResponse(state, event);
      return;
    }
  }

  handleResponseError(event) {
    const err = event.error || event;
    const msg = err.message || JSON.stringify(err);
    // Server still finishing the previous response: recoverable, and fatal to
    // the conversation if treated as a turn error (it drops the model transcript
    // and wedges the audio-turn latch). Cancel + retry this turn instead.
    if (isResponseBusyError(msg)) {
      this.handleResponseBusyError(msg);
      return;
    }
    // A response.cancel that raced response.done. Benign: note the slot is free
    // and keep the pending turn alive.
    if (isNoActiveResponseError(msg)) {
      this.markResponseIdle();
      if (this.config.debug) this.notify(`Realtime: ${msg}`, "info");
      return;
    }
    // Reasoning auto-fallback
    if (isReasoningRejectionError(msg)) {
      this.reasoningRejected = true;
      this.notify("Realtime server rejected reasoning.effort; retrying without it.", "warning");
      try {
        const retryObj = this._makeResponseObject();
        delete retryObj.reasoning;
        this.send({ type: "response.create", response: retryObj });
      } catch (e) {
        this.failPending(new Error(`Reasoning retry failed: ${e.message}`));
      }
      return;
    }
    if (isSpeedRejectionError(msg)) {
      this.speedRejected = true;
      this.notify("Realtime server rejected response speed; retrying without it.", "warning");
      try {
        const retryObj = this._makeResponseObject();
        delete retryObj.speed;
        this.send({ type: "response.create", response: retryObj });
      } catch (e) {
        this.failPending(new Error(`Speed retry failed: ${e.message}`));
      }
      return;
    }
    this.lastResponseError = msg;
    this.failPending(new Error(msg));
  }

  _cacheResponseAudio(state) {
    if (!state?.audioChunks?.length || state.audioBytes <= 0) return null;
    const pcm = Buffer.concat(state.audioChunks, state.audioBytes);
    const id = `rt-${this.nextClipId++}`;
    const text = state.partial.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    const clip = { id, pcm, durationMs: audioDurationMs(pcm), text, timestamp: Date.now() };
    this.audioClips.set(id, clip);
    this.latestClipId = id;
    // Bound memory: keep last 20 clips.
    while (this.audioClips.size > 20) {
      const oldest = this.audioClips.keys().next().value;
      this.audioClips.delete(oldest);
    }
    return clip;
  }

  sendAudioControlMessage(clip) {
    if (!clip) return;
    // IMPORTANT: do not use pi.sendMessage() here. Custom messages can be
    // delivered as steer/follow-up while the provider stream is active and may
    // become model-visible, causing the realtime model to respond to our own
    // replay affordance. Keep playback UI out of conversation history entirely.
    const line = `▶ ${clip.id} ${formatDurationMs(clip.durationMs)} · /rt-play latest`;
    try { this.lastCtx?.ui?.setStatus?.("rt-audio", line); } catch {}
  }

  async replayAudioClip(id = "latest") {
    const clipId = !id || id === "latest" ? this.latestClipId : id;
    const clip = clipId ? this.audioClips.get(clipId) : null;
    if (!clip) throw new Error(`No RT audio clip found for ${id || "latest"}`);
    this.setPhase("replaying");
    try {
      await playPcmBuffer(clip.pcm, rtStream(this.config.playbackCommand || defaultPlaybackCommand()), (m, l) => this.notify(m, l), this.config.debug);
    } finally {
      this.setPhase("idle");
    }
    return clip;
  }

  _finalizeResponse(state, event) {
    // Make sure all open content blocks are closed.
    if (state.currentTextIndex !== -1) this._closeTextBlock(state);
    this._closeThinkingBlock(state);
    for (const [callId, entry] of state.toolBlocks.entries()) {
      const block = state.partial.content[entry.contentIndex];
      if (block && (!block.arguments || Object.keys(block.arguments).length === 0)) {
        this._closeToolBlock(state, callId, entry.argString, entry.name);
      }
    }

    // Scrape usage if present.
    const usage = event.response?.usage;
    if (usage) {
      const cachedTokens = usage.input_token_details?.cached_tokens || 0;
      state.partial.usage.input = usage.input_tokens || 0;
      state.partial.usage.output = usage.output_tokens || 0;
      state.partial.usage.cacheRead = cachedTokens;
      state.partial.usage.totalTokens = usage.total_tokens || (state.partial.usage.input + state.partial.usage.output);
    }

    state.partial.responseModel = event.response?.model || state.partial.responseModel;
    state.partial.responseId = event.response?.id || state.partial.responseId;
    state.partial.timestamp = Date.now();
    // Remember this response id so the assistant message Pi appends to canonical
    // history is not re-forwarded into the WSS as a duplicate item next turn.
    if (state.partial.responseId) this.responseIdsEmittedByModel.add(state.partial.responseId);

    const hasToolCalls = state.partial.content.some((c) => c.type === "toolCall");
    const reason = hasToolCalls ? "toolUse" : "stop";
    state.partial.stopReason = reason;

    const clip = this._cacheResponseAudio(state);

    if (state.cancelled) {
      state.partial.stopReason = "aborted";
      state.stream.push({ type: "error", reason: "aborted", error: state.partial });
      state.stream.end(state.partial);
    } else {
      state.stream.push({ type: "done", reason, message: state.partial });
      state.stream.end(state.partial);
    }
    this.current = null;
    this.noteStaleResponseId(state.responseId);
    this.responseBusyRetries = 0;
    this.settleAudioTurn();
    this.setPhase("idle");
    if (clip && !hasToolCalls) this.sendAudioControlMessage(clip);
  }

  // -------------------------------------------------------------------------
  // Microphone
  // -------------------------------------------------------------------------

  clearPendingCommitTimer() {
    if (this.pendingCommitTimer) {
      clearTimeout(this.pendingCommitTimer);
      this.pendingCommitTimer = null;
    }
  }

  startPendingCommitTimer() {
    this.clearPendingCommitTimer();
    const timeoutMs = Number(env("PI_RT_TRANSCRIPTION_TIMEOUT_MS") || 12000);
    this.pendingCommitTimer = setTimeout(() => {
      this.pendingCommitTimer = null;
      if (this.phase === "transcribing") {
        this.setPhase("idle");
        this.notify("Realtime transcription timed out; try again or use /rt-listen ptt.", "warning");
      }
    }, timeoutMs);
    this.pendingCommitTimer.unref?.();
  }

  async startMic(ctx, mode = "ptt", { restarted = false } = {}) {
    this.lastCtx = ctx || this.lastCtx;
    // Mic can be started before any typed turn. Ensure the WSS exists first;
    // no `response.create` is sent here, only audio input/transcription config.
    if (!this.connected) await this.connect(ctx);
    if (this.mic) await this.stopMic({ commit: false, restart: false });

    this.clearMicRestartTimer();
    if (!restarted) this.micRestartAttempts = 0;
    this.micMode = mode;
    this.vadSpeech = false;
    this.lastMicBytes = 0;
    this.inputLevel = this.inputLevelTracker.reset();
    this.lastMeterRenderAt = 0;               // reset so the first captured chunk refreshes the level meter immediately
    this.clearPendingCommitTimer();
    // PTT/manual VAD: client manually commits on Enter/Esc or /rt-stop.
    // Experimental server VAD only if PI_RT_SERVER_VAD=1.
    // Force an audio session update now because no provider turn may have run yet.

    const cmd = rtStream(this.config.recordCommand || defaultRecordCommand());
    const proc = runShellStream(cmd);
    // Assign this.mic BEFORE applying session so currentTurnDetection() reflects
    // VAD mode in the session.update we are about to send.
    this.mic = proc;

    this.systemPromptApplied = null;
    this.toolsAppliedKey = null;
    this.audioModeApplied = null;
    await this.maybeApplySession({ systemPrompt: "", tools: [] });

    proc.stdout.on("data", (chunk) => {
      if (!this.connected || !isRealtimeWebSocketOpen(this.ws)) return;
      // Half-duplex guard: don't feed mic audio back into the WSS while Pi is
      // mid-turn or during a brief post-speech grace window (speakers leak into
      // mic). "thinking|speaking|replaying|transcribing" covers the whole
      // assistant turn.
      if (this.phase === "thinking" || this.phase === "speaking" || this.phase === "replaying" || this.phase === "transcribing") { this.inputLevel = this.inputLevelTracker.push(null); return; }
      if (Date.now() < this.micMuteUntilTs) { this.inputLevel = this.inputLevelTracker.push(null); return; }
      this.lastMicBytes += chunk.length;
      this.inputLevel = this.inputLevelTracker.push(chunk);
      try { this.send({ type: "input_audio_buffer.append", audio: b64(chunk) }); } catch {}
      // LIVE input-level meter: during PTT capture the mic callback is the only
      // signal that fires while the user holds the button (server VAD events do
      // not arrive until release), so nothing else refreshes the status widget
      // and the level bar would freeze. Refresh here, throttled to a bounded
      // cadence so the bar animates smoothly without flooding setStatus on every
      // ~20-40ms PCM chunk. Also benefits VAD/continuous capture between events.
      const nowMeter = Date.now();
      if (shouldRefreshMeter(nowMeter, this.lastMeterRenderAt, METER_REFRESH_MS)) {
        this.lastMeterRenderAt = nowMeter;
        this.updateStatus();
      }
    });
    proc.stderr.on("data", (d) => {
      const s = String(d).trim();
      if (s) this.lastMicError = truncateDiagnostic(s);
      if (s && this.config.debug) this.notify(`mic: ${s}`, "warning");
    });
    const handleMicExit = (code, signal) => {
      if (this.mic !== proc) return;
      if ((code || signal) && this.lastMicBytes <= 0 && !this.lastMicError) {
        this.lastMicError = `record command exited before audio: ${code ?? "?"}${signal ? `/${signal}` : ""}`;
      }
      this.mic = null;
      this.micMode = null;
      this.inputLevel = this.inputLevelTracker.reset();
      this.sendTurnDetectionUpdate();
      this.updateStatus();
      this.scheduleMicRestart(`${code ?? "?"}${signal ? `/${signal}` : ""}`);
    };
    proc.on("exit", handleMicExit);
    // A fast-failing record command (e.g. a misconfigured PI_RT_RECORD_CMD that
    // exits before producing audio) can terminate during the
    // `await this.maybeApplySession(...)` above, before this listener was
    // attached. Node emits 'exit' once; with no listener the event is lost and
    // the mic-restart path never fires. Reconcile the already-exited case
    // synchronously. handleMicExit is idempotent via the `this.mic === proc`
    // guard, so this never double-restarts if the real event also arrives.
    if (proc.exitCode !== null || proc.signalCode !== null) {
      handleMicExit(proc.exitCode, proc.signalCode);
    }
    this.setPhase("recording");
    if (mode === "vad" || mode === "continuous") this.playChime("listen");
    this.notify(
      mode === "ptt"
        ? "Recording. Press Enter/Esc or /rt-stop to send; Ctrl-C or /rt-cancel discards."
        : `${restarted ? "Restarted. " : ""}Server VAD listening. Stop talking to send; /rt-cancel discards.`,
      "info",
    );
    this.updateStatus();
  }

  async stopMic({ commit = true, restart = false } = {}) {
    if (this.mic) {
      try { this.mic.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { this.mic?.kill("SIGKILL"); } catch {} }, 1000).unref?.();
      this.mic = null;
    }
    if (!restart) this.clearMicRestartTimer();
    const mode = this.micMode;
    this.micMode = null;
    this.sendTurnDetectionUpdate();
    this.updateStatus();
    if (!this.connected || !isRealtimeWebSocketOpen(this.ws)) return;
    this.pendingAudioTurnPending = false;
    if (commit) {
      if (this.lastMicBytes <= 0) {
        this.setPhase("idle");
        this.notify("No pending microphone audio to commit.", "warning");
        return;
      }
      if (this.config.sttOnly) {
        this.setPhase("transcribing");
        this.startPendingCommitTimer();
      } else {
        this.clearPendingCommitTimer();
        this.setPhase("thinking");
      }
      try { this.send({ type: "input_audio_buffer.commit" }); } catch {}
      // STT-only waits for transcription.completed and injects transcript text.
      // Full realtime triggers a placeholder Pi turn from input_audio_buffer.committed
      // so the realtime response is grounded in the committed audio item.
    } else {
      this.clearPendingCommitTimer();
      this.setPhase("idle");
    }
  }

  async close(display = true) {
    this.clearReconnectTimer();
    this.clearMicRestartTimer();
    await this.stopMic({ commit: false }).catch(() => {});
    this.player.close();
    if (this.ws) {
      try { await this.ws.close(); } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.pendingAudioTurnPending = false;
    this.audioTurnQueued = false;
    this.markResponseIdle();
    this.supersededResponseIds.clear();
    this.responseBusyRetries = 0;
    this.finishCompactionWindow();
    this.setPhase("idle");
    this.systemPromptApplied = null;
    this.toolsAppliedKey = null;
    this.audioModeApplied = null;
    this.forwardedMessageCount = 0;
    this.callIdsEmittedByModel.clear();
    this.responseIdsEmittedByModel.clear();
    this.realtimeCallIdByOriginal.clear();
    this.failPending(new Error("Realtime closed"));
    if (display) this.notify("Realtime stopped", "info");
    this.updateStatus();
  }
}

// ---------------------------------------------------------------------------
// Provider registration
// ---------------------------------------------------------------------------

function unregisterRealtimeProvider(_pi) {
  // Keep the realtime provider/model registered for Pi startup model discovery
  // and `--list-models` even when realtime audio is disabled or a text model is
  // selected. The provider uses its own dedicated API id, so leaving it present
  // no longer risks routing ordinary text-model turns through realtime.
}

function registerRealtimeProvider(pi, session) {
  const baseUrl = env("PI_RT_BASE_URL", "OPENAI_BASE_URL") || "https://api.openai.com";
  const apiKey = env("PI_RT_API_KEY") ? "$PI_RT_API_KEY" : "$OPENAI_API_KEY";
  const models = [
    {
      id: "gpt-realtime-2",
      name: "GPT Realtime 2",
      // GPT Realtime 2.x: reasoning with adjustable effort, phased output items
      // (commentary preambles + final answer), 256k context.
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: realtimeModelContextWindow("gpt-realtime-2"),
      maxTokens: 4096,
    },
  ];
  // Register during extension factory startup so model-pattern resolution,
  // scoped-model checks, and `--list-models` can see openai-realtime models
  // before any `/rt` command is invoked. This is safe for text turns because
  // the provider advertises a dedicated `openai-realtime` API id.
  pi.registerProvider("openai-realtime", {
    name: "OpenAI Realtime",
    api: REALTIME_API,
    baseUrl,
    apiKey,
    models,
    streamSimple: (model, context, options) => session.streamSimple(model, context, options),
  });
}

// isRealtimeModel is imported from ./lib/realtime-models.js
// (extracted in bd-e1914a).

// ---------------------------------------------------------------------------
// Status widget formatting
// ---------------------------------------------------------------------------

// audioOutputBackendLabel is imported from ./lib/realtime-audio.js
// (extracted in bd-e1914a).

// audioInputBackendLabel is imported from ./lib/realtime-audio.js
// (extracted in bd-e1914a).

// realtimeNextStepHint / micCaptureSummary / realtimeContextDiagnostics /
// realtimeContextDiagnosticLine are imported from ./lib/realtime-status.js
// (extracted in bd-e1914a).

// statusLines is imported from ./lib/realtime-status.js (extracted in bd-e1914a).

// commandAvailable / envPresent / diagnosticLines are imported from
// ./lib/realtime-status.js (extracted in bd-e1914a).

// realtimePanelLines is imported from ./lib/realtime-status.js (extracted in bd-e1914a).

// isAuthFailure/isMicPermissionFailure/stripAnsi/truncateDiagnostic/
// truncateVisible are imported from ./lib/realtime-text.js (extracted in bd-e1914a).

// Test-only export: lets unit tests exercise the WSS history-forwarding state
// machine (forwardMessage/forwardNewMessages, self-authored assistant dedup)
// without standing up the full provider/loop integration harness.
export { RealtimeSession as __RealtimeSessionForTest };


// ---------------------------------------------------------------------------
// Unified control surface — one Pi-facing API for commands and future UI
// affordances to inspect and mutate realtime state without reaching into
// session/config internals directly.
// ---------------------------------------------------------------------------

export function createRealtimeControls({ pi, session, config, stopSpeech = () => {} }) {
  const controls = {
    usage() { return REALTIME_USAGE; },
    help() { return this.usage(); },

    options() {
      return {
        voices: [...REALTIME_VOICES],
        audioBackends: [...REALTIME_AUDIO_BACKENDS],
        reasoningEfforts: [...REALTIME_REASONING_EFFORTS],
        commentaryModes: [...COMMENTARY_MODES],
        startModes: [...REALTIME_START_MODES],
        micModes: [...REALTIME_MIC_MODES],
        sttModes: [...REALTIME_STT_MODES],
        audioModes: [...REALTIME_AUDIO_MODES],
        widgetModes: [...REALTIME_WIDGET_MODES],
        statusModes: [...REALTIME_STATUS_MODES],
        listenModes: [...REALTIME_LISTEN_MODES],
      };
    },

    async probe(opts) {
      return session.probeConnect(opts || {});
    },

    snapshot() {
      return {
        model: config.model,
        audioEnabled: config.audioEnabled,
        sttOnly: !!config.sttOnly,
        voice: config.voice,
        transcriptionModel: config.transcriptionModel,
        baseUrl: config.baseUrl,
        realtimeUrl: realtimeUrl(config.baseUrl, config.model),
        directAzure: !!config.directAzure,
        azureEndpoint: config.azureEndpoint || null,
        azureDeployment: config.azureDeployment || null,
        azureApiVersion: config.azureApiVersion ?? null,
        azureProtocol: config.azureProtocol || null,
        // Effective connect URL. No secret here: the Azure api key is sent as a
        // header, never in the URL, so this is safe to echo/show.
        effectiveUrl: config.directAzure && config.azureEndpoint
          ? azureRealtimeUrl(config.azureEndpoint, config.azureDeployment || config.model, config.azureApiVersion, config.azureProtocol)
          : realtimeUrl(config.baseUrl, config.model),
        audioBackend: process.env.PI_RT_AUDIO_BACKEND || "pulse",
        pulse: {
          server: process.env.PULSE_SERVER || null,
          source: process.env.PULSE_SOURCE || null,
          sink: process.env.PULSE_SINK || null,
        },
        reasoningEffort: config.reasoningEffort,
        commentaryMode: normalizeCommentaryMode(config.commentaryMode),
        speed: config.speed,
        vadThreshold: config.vadThreshold,
        summaryContext: !!config.summaryContext,
        chimeEnabled: !!config.chimeEnabled,
        speakReplies: !!config.speakReplies,
        speakThinking: !!config.speakThinking,
        lastInputMode: session.lastTurnInputMode || null,
        previousModel: config.previousModel || null,
        state: session.state.snapshot({ sttOnly: !!config.sttOnly, audioEnabled: !!config.audioEnabled, lastInputMode: session.lastTurnInputMode || null }),
        health: {
          lastResponseError: session.lastResponseError || null,
          lastConnectError: session.lastConnectError || null,
          lastMicError: session.lastMicError || null,
          lastPlaybackError: config.lastPlaybackError || null,
          lastPlaybackExit: config.lastPlaybackExit || null,
          lastPlaybackStartedAt: config.lastPlaybackStartedAt || null,
          lastMicBytes: session.lastMicBytes || 0,
          pendingTranscriptCount: session.pendingSpokenTranscripts?.length || 0,
          micMuteRemainingMs: Math.max(0, (session.micMuteUntilTs || 0) - Date.now()),
          micRestartAttempts: session.micRestartAttempts || 0,
          micRestartPending: !!session.micRestartTimer,
          autoReconnect: !!config.autoReconnect,
          reconnectAttempts: config.reconnectAttempts || 0,
          reconnectMaxAttempts: config.reconnectMaxAttempts || 0,
          nextReconnectInMs: config.nextReconnectAt ? Math.max(0, config.nextReconnectAt - Date.now()) : 0,
          lastDisconnectReason: config.lastDisconnectReason || null,
          // Server response-slot state: a turn can only start while the slot is
          // free, and a queued audio turn means a barge-in commit is waiting.
          responseInFlight: !!session.responseInFlight,
          activeResponseId: session.activeResponseId || null,
          responseBusyRetries: session.responseBusyRetries || 0,
          audioTurnQueued: !!session.audioTurnQueued,
        },
      };
    },

    supportedOptions() { return this.options(); },
    diagnostics() { return diagnosticLines(session, config); },
    statusLines(options) { return statusLines(session, config, options); },
    showStatus(ctx) { session.showStatusWidget(ctx); return this.snapshot(); },
    hideStatus(ctx) { session.hideStatusWidget(ctx); return this.snapshot(); },
    clearUi(ctx) { session.clearRealtimeUi(ctx); return this.snapshot(); },

    setAudio(enabled, ctx) {
      config.audioEnabled = !!enabled;
      if (!config.audioEnabled) { session.player.interrupt(); void stopSpeech(); }
      session.updateStatus(ctx);
      return this.snapshot();
    },

    toggleAudio(ctx) { return this.setAudio(!config.audioEnabled, ctx); },

    setSttOnly(enabled, ctx) {
      config.sttOnly = !!enabled;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setChime(enabled, ctx) {
      config.chimeEnabled = !!enabled;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    // bd-095b3d: auto-speak the REAL agent's replies (and, opt-in, its thinking
    // summaries) aloud. Command changes are runtime-only; settings are startup policy.
    setSpeakReplies(enabled, ctx) {
      config.speakReplies = !!enabled;
      if (!config.speakReplies) void stopSpeech();
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setSpeakThinking(enabled, ctx) {
      config.speakThinking = !!enabled;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setBaseUrl(baseUrl, ctx) {
      const next = normalizeBaseUrl(String(baseUrl || "").trim());
      if (!next) throw new Error("Realtime baseUrl cannot be empty");
      config.baseUrl = next;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    // Azure / model connection settings. These take effect on the NEXT connect
    // (a running session keeps its socket); set them, then `/rt start`/`/rt stt`
    // or reconnect. The Azure api key is never set here — it is read at connect
    // time from PI_RT_AZURE_API_KEY / AZURE_CANADACENTRAL_API_KEY (bd-d0124f).
    setModel(model, ctx) {
      const next = normalizeRealtimeModelId(String(model || "").trim());
      if (!next) throw new Error("Realtime model cannot be empty");
      config.model = next;
      session.audioModeApplied = null;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setDirectAzure(enabled, ctx) {
      config.directAzure = !!enabled;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setAzureEndpoint(endpoint, ctx) {
      config.azureEndpoint = String(endpoint || "").trim() || undefined;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setAzureDeployment(deployment, ctx) {
      config.azureDeployment = String(deployment || "").trim() || undefined;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setAzureApiVersion(version, ctx) {
      // Blank / "none" / "ga" => omit api-version (GA realtime path). Stored as-is;
      // azureRealtimeUrl normalizes none/ga/blank to the unversioned GA URL.
      config.azureApiVersion = String(version ?? "").trim();
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setAzureProtocol(protocol, ctx) {
      const next = String(protocol || "").trim().toLowerCase();
      if (next && next !== "v1" && next !== "beta" && next !== "ga") {
        throw new Error(`Unsupported azure protocol: ${protocol} (use v1 or beta)`);
      }
      config.azureProtocol = next || "v1";
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setTranscriptionModel(model, ctx) {
      const next = normalizeTranscriptionModel(String(model || "").trim());
      if (!next) throw new Error("Realtime transcription model cannot be empty");
      config.transcriptionModel = next;
      config.daemonTranscriptionModel = next;
      session.systemPromptApplied = null;
      session.toolsAppliedKey = null;
      session.audioModeApplied = null;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setSpeed(speed, ctx) {
      config.speed = parseRealtimeSpeed(speed, config.speed || 1.0);
      session.speedRejected = false;
      session.audioModeApplied = null;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setVadThreshold(threshold, ctx) {
      config.vadThreshold = parseVadThreshold(threshold, config.vadThreshold ?? 0.7);
      process.env.PI_RT_VAD_THRESHOLD = String(config.vadThreshold);
      session.sendTurnDetectionUpdate();
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setVoice(voice, ctx) {
      const next = String(voice || "").trim().toLowerCase();
      if (!REALTIME_VOICES.has(next)) throw new Error(`Unsupported realtime voice: ${voice}`);
      config.voice = next;
      // Voice is part of session.update but not part of the old update cache key;
      // force the next turn/listen setup to refresh session config.
      session.audioModeApplied = null;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setAudioBackend(backend, ctx) {
      const next = String(backend || "").trim().toLowerCase();
      if (!next) throw new Error("Audio backend is required");
      if (!REALTIME_AUDIO_BACKENDS.has(next)) {
        throw new Error(`Unsupported realtime audio backend: ${backend}. Use one of: ${this.options().audioBackends.join(", ")}`);
      }
      process.env.PI_RT_AUDIO_BACKEND = next;
      config.recordCommand = env("PI_RT_RECORD_CMD");
      config.playbackCommand = env("PI_RT_PLAYBACK_CMD");
      session.player.interrupt();
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setPulseRouting({ server, source, sink } = {}, ctx) {
      const apply = (key, value) => {
        if (value === undefined || value === null) return;
        const next = String(value).trim();
        if (next) process.env[key] = next;
        else delete process.env[key];
      };
      apply("PULSE_SERVER", server);
      apply("PULSE_SOURCE", source);
      apply("PULSE_SINK", sink);
      config.recordCommand = env("PI_RT_RECORD_CMD");
      config.playbackCommand = env("PI_RT_PLAYBACK_CMD");
      session.player.interrupt();
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setReasoningEffort(effort, ctx) {
      const next = String(effort || "").trim().toLowerCase();
      if (!next) return this.snapshot();
      if (!REALTIME_REASONING_EFFORTS.has(next)) {
        throw new Error(`Unsupported realtime reasoning effort: ${effort}. Use one of: ${this.options().reasoningEfforts.join(", ")}`);
      }
      config.reasoningEffort = next;
      session.reasoningRejected = false;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    // How gpt-realtime 2.x commentary preambles render: thinking|text|hidden.
    setCommentaryMode(mode, ctx) {
      const raw = String(mode || "").trim().toLowerCase();
      if (!raw) return this.snapshot();
      const next = normalizeCommentaryMode(raw, null);
      if (!next) {
        throw new Error(`Unsupported realtime commentary mode: ${mode}. Use one of: ${COMMENTARY_MODES.join(", ")}`);
      }
      config.commentaryMode = next;
      session.updateStatus(ctx);
      return this.snapshot();
    },

    setSummaryContext(enabled, ctx) {
      const next = !!enabled;
      if (config.summaryContext !== next) {
        config.summaryContext = next;
        // The replay shape changes between full-history and compact-summary
        // modes, so restart the WSS history cursor for the next turn.
        session.forwardedMessageCount = 0;
        session.callIdsEmittedByModel.clear();
        session.responseIdsEmittedByModel.clear();
      }
      session.updateStatus(ctx);
      return this.snapshot();
    },

    async listen(ctx, mode = "ptt") {
      const next = String(mode || "ptt").trim().toLowerCase();
      if (!REALTIME_LISTEN_MODES.has(next)) {
        throw new Error(`Unsupported realtime listen mode: ${mode}. Use one of: ${this.options().listenModes.join(", ")}`);
      }
      const vad = next === "vad" || next === "continuous";
      await session.startMic(ctx, vad ? "vad" : "ptt");
      return this.snapshot();
    },

    async cancelMic(ctx) {
      await session.stopMic({ commit: false });
      session.updateStatus(ctx);
      return this.snapshot();
    },

    async stopMic(ctx, { commit = true } = {}) {
      await session.stopMic({ commit });
      session.updateStatus(ctx);
      return this.snapshot();
    },

    async disable(ctx, { restoreModel = true } = {}) {
      config.autoReconnect = false;
      config.desiredListenMode = null;
      session.clearReconnectTimer();
      session.hideStatusWidget(ctx);
      await session.stopMic({ commit: false }).catch(() => {});
      await session.close(false).catch(() => {});
      this.setAudio(false, ctx);
      await stopSpeech();
      config.sttOnly = false;
      const prev = config.previousModel;
      if (restoreModel && prev) {
        config.previousModel = null;
        const m = ctx?.modelRegistry?.find?.(prev.provider, prev.id);
        if (m) { try { await pi.setModel(m); } catch {} }
      }
      restoreDefaultModelSettingsSoon(config.defaultModelSnapshot);
      config.defaultModelSnapshot = null;
      unregisterRealtimeProvider(pi);
      session.clearRealtimeUi(ctx);
      return this.snapshot();
    },
  };
  return controls;
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function realtimeAgentExtension(pi) {
  const config = makeInitialConfig();
  const audioBinding = bindAudioProviders(pi);
  const session = new RealtimeSession(pi, config, audioBinding.providers);
  const outputBinding = bindSpeechOutputRouting(pi);
  const resolveSttSettings = sttSettingsResolver(audioBinding.providers);
  // One speech indicator for /ptt, /stt and /rt. Editor chips render it in the
  // configured rail; without a chip consumer, a single belowEditor line does.
  const speechIndicatorUi = { tui: null, shown: false };
  const fitIndicatorLine = (line, width) => approximateVisibleCells(line) <= width
    ? line : `${truncateAnsiToVisibleWidth(line, Math.max(0, width - 1))}\x1b[0m…`;
  const speechIndicator = createSpeechIndicatorPublisher(pi, {
    fallback: (state, consumed) => {
      const ctx = session.lastCtx;
      const show = !consumed && state.phase !== "disabled" && !speechSessionClosed;
      if (show && speechIndicatorUi.shown) { try { speechIndicatorUi.tui?.requestRender?.(); } catch {} return; }
      if (!show && !speechIndicatorUi.shown) return;
      speechIndicatorUi.shown = show;
      if (!show) speechIndicatorUi.tui = null;
      try {
        ctx?.ui?.setWidget?.("speech-indicator", show ? (tui, theme) => {
          speechIndicatorUi.tui = tui;
          return {
            render: (width) => {
              const line = renderSpeechIndicatorLine({ speech: speechIndicator.state, theme });
              return line ? [fitIndicatorLine(line, Math.max(1, width))] : [];
            },
            invalidate() {},
          };
        } : undefined, { placement: "belowEditor" });
      } catch {}
    },
  });
  let pttArmed = false;
  let speechFlash = null;
  const disarmSpeechIndicator = () => { pttArmed = false; speechFlash = null; };
  let speechFlashTimer = null;
  const flashSpeechIndicator = (phase, surface, hint, ms) => {
    clearTimeout(speechFlashTimer);
    speechFlash = { phase, surface, hint, until: Date.now() + ms };
    speechFlashTimer = setTimeout(() => { speechFlashTimer = null; refreshSpeechIndicator(); }, ms + 10);
    speechFlashTimer.unref?.();
    refreshSpeechIndicator();
  };
  function localSpeechIndicator() {
    const transcribing = batchSttRequests.size > 0;
    if (localPttFinishing) return { phase: "transcribing", surface: "PTT", hint: "sending", transcribing: true };
    if (localVad.active) {
      const surface = localVad.surface || "STT";
      if (isAssistantSpeaking()) return { phase: "muted", surface, hint: "agent speaking" };
      const meter = {
        meter: true, transcribing, level: localVad.inputLevel, db: rmsToDb(localVad.rawInputRms),
        threshold: rmsToLevel(localVad.cfg?.energyThreshold ?? 0.012),
      };
      if (localVad.hold) return { ...meter, phase: "on-air", surface, hint: localVad.freeformSessionId ? "⏎ send" : "⌃␣ send" };
      return { ...meter, surface, phase: localVad.vadState === "listening" ? "on-air" : transcribing ? "transcribing" : "listening" };
    }
    if (speechFlash && Date.now() < speechFlash.until) return speechFlash;
    if (pttArmed) return { phase: "armed", surface: "PTT", hint: localSttShortcutsEnabled() ? "⌃␣ talk" : "/ptt talk" };
    return null;
  }
  function realtimeSpeechIndicator() {
    if (!session.mic) return null;
    if (["thinking", "speaking", "replaying"].includes(session.phase) || Date.now() < (session.micMuteUntilTs || 0)) return { phase: "muted", surface: "RT", hint: "agent speaking" };
    const transcribing = session.phase === "transcribing";
    const ptt = session.micMode === "ptt";
    return {
      surface: "RT", hint: ptt ? "⏎ send" : "", transcribing,
      phase: transcribing ? "transcribing" : ptt || session.vadSpeech ? "on-air" : "listening",
      meter: true, level: rmsToLevel(session.inputLevel), db: rmsToDb(session.inputLevel),
    };
  }
  function refreshSpeechIndicator() {
    if (speechSessionClosed) return;
    const state = localSpeechIndicator() || realtimeSpeechIndicator() || { phase: "disabled" };
    // The session whose editor takes the speech: its pane alone shows the chip (pi-client splits).
    const owner = localVad.active || localPttFinishing || pttArmed
      ? (localVad.follow ? speechSessionIdOf(localVad.liveCtx) : localVad.ownerSessionId)
      : session.mic ? speechSessionIdOf(session.lastCtx) : undefined;
    speechIndicator.publish(owner ? { ...state, sessionId: owner } : state);
  }
  function speechSessionIdOf(ctx) {
    try { const id = ctx?.sessionManager?.getSessionId?.(); return id ? String(id) : undefined; } catch { return undefined; }
  }
  session.onSpeechIndicator = refreshSpeechIndicator;
  const cascadePcmPlayer = createInterruptiblePcmPlayer();
  const fastDirectTtsPlayer = createInterruptiblePcmPlayer();
  const fastDirectTtsRequests = createSpeechRequests({ interruptPlayback: () => fastDirectTtsPlayer.interrupt() });
  const batchSttRequests = createSpeechRequests();
  // A released PTT hold can still be transcribing after capture/controller
  // teardown. Keep its request owned until settlement so shutdown/cancel joins
  // the daemon cleanup too; a new utterance never cancels an earlier commit.
  const transcribeLocal = async (buffer, options, cancelOwner) => {
    const request = batchSttRequests.start({ speechKind: "stt", cancelOwner }, { replace: false });
    const signal = options.signal ? AbortSignal.any([options.signal, request.signal]) : request.signal;
    refreshSpeechIndicator();
    try {
      signal.throwIfAborted();
      const text = await localVadTranscribe(buffer, { ...options, audioProviders: audioBinding.providers, signal });
      signal.throwIfAborted();
      return text;
    } finally { request.finish(); refreshSpeechIndicator(); }
  };
  const controls = createRealtimeControls({ pi, session, config, stopSpeech: () => fastDirectTtsRequests.cancel() });
  try { pi.realtime = controls; } catch {}
  try { pi.events?.emit?.("realtime:controls", controls); } catch {}

  // Session-durable runtime overrides (bd-4dd60f). `/rt voice=alloy` and
  // `/stt energy=0.02` are runtime-only with respect to settings.json, but they
  // are session-scoped intent, and a `/restart` does not end the session. The
  // raw operator-supplied values are stored and replayed through the SAME apply
  // functions the commands use, so restore can never drift from the live path.
  //
  // Lifecycle is deliberately excluded: an open microphone is not a setting, and
  // silently re-arming capture on restart is not a decision an extension should
  // make for the operator.
  const durableSettings = createSessionRuntimeSettings(pi);
  const rememberRealtimeValues = (values) => {
    try { durableSettings.merge("realtime", values); } catch {}
  };
  const sttProviderIdentity = () => { const s = resolveSttSettings(process.env, readPersistedSttSettings()); return s.providerName || s.provider; };
  let rememberedSttProvider = sttProviderIdentity();
  const rememberSttValues = (values) => {
    try {
      const provider = sttProviderIdentity();
      if (provider !== rememberedSttProvider) durableSettings.unset("stt", ["model", "endpoint", "base_url", "prompt", "streaming_model"]);
      rememberedSttProvider = provider;
      durableSettings.merge("stt", values);
    } catch {}
  };

  // Local /stt and /ptt (lib/local-voice.js): the session's microphone (source=, server=) and
  // delivery (send=), kept with its /stt settings; an alias's settings (settings.json
  // agentUtils.voice.aliases), and typed sink=/pan=/tts=, for the run: until /stt or /ptt stops,
  // or the next /stt or /ptt replaces it.
  const voiceSettingsRoot = (() => { try { return readAgentSettings(agentSettingsPath())?.agentUtils ?? {}; } catch { return {}; } })();
  const localAliases = aliasesFromSettings(voiceSettingsRoot);
  const defaultLocalSend = voiceSendFromSettings(voiceSettingsRoot, process.env);
  const defaultLocalInsert = voiceInsertFromSettings(voiceSettingsRoot, process.env);
  const defaultLocalTranscriptNotice = voiceTranscriptNoticeFromSettings(voiceSettingsRoot, process.env);
  const localAudioModels = audioModelsFromSettings(voiceSettingsRoot, process.env);
  const localVoice = { mic: {}, send: undefined, insert: undefined, transcriptNotice: undefined, overlay: null, restoreEnv: null, outputTarget: null };
  const localSend = () => localVoice.overlay?.send ?? localVoice.send ?? defaultLocalSend;
  const localInsertSetting = () => (localVoice.overlay?.insert ? localVoice.overlay.insert : localVoice.insert) || defaultLocalInsert;
  const localTranscriptNotice = () => localVoice.overlay?.transcriptNotice ?? localVoice.transcriptNotice ?? defaultLocalTranscriptNotice;
  const localMic = () => effectiveLocalMic(localVoice.mic, localVoice.overlay?.mic);
  const audioDurations = new Map();
  let audioRecovery = new AudioRecovery();
  let localAudioStore = null;
  let localAudioStoreDir = null;
  let localVoiceTurnSeq = 0;
  const getLocalAudioStore = (ctx) => {
    let dir = null;
    try {
      const sessionDir = ctx?.sessionManager?.getSessionDir?.();
      if (typeof sessionDir === "string" && sessionDir.trim() !== "") dir = join(sessionDir, "voice-audio");
    } catch {}
    if (!localAudioStore || localAudioStoreDir !== dir) {
      audioRecovery = new AudioRecovery();
      localAudioStore = new LocalVoiceAudioStore(dir);
      localAudioStoreDir = dir;
    }
    return localAudioStore;
  };
  let audioReadInstalled = false;
  const music = localAudioStream(pi, localAudioModels, getLocalAudioStore);
  let videoStore;
  const getVideoStore = (ctx) => {
    const dir = videoStoreDirectory(ctx?.sessionManager);
    if (!videoStore || videoStore.directory !== dir) videoStore = new LocalVideoStore(dir);
    return videoStore;
  };
  const video = localAudioStream(pi, localAudioModels, getVideoStore, undefined, true);
  pi.registerCommand("video", { description: VIDEO_USAGE, handler: video.handler });
  // /audio already belongs to audio-providers.js. Share the same session binding as /stt.
  audioBinding.providers.streamCommand = music.handler;
  const effectiveLocalInsert = (ctx) => resolveVoiceInsertMode(localInsertSetting(), ctx?.model, { audioModels: localAudioModels });
  const localAliasesText = () => {
    const names = Object.keys(localAliases);
    return names.length === 0
      ? "No voice aliases: add them to settings.json agentUtils.voice.aliases (bt: \"source=… sink=… pan=0\")."
      : `Voice aliases (/stt ALIAS, /ptt ALIAS; their settings last until it stops):\n${names.map((name) => `· ${name}: ${Object.entries(localAliases[name]).map(([key, value]) => `${key}=${value}`).join(" ")}`).join("\n")}`;
  };
  const localVoiceNote = () => {
    const mic = localMic();
    const parts = [`source=${mic.source || "default"}`, `server=${mic.server || process.env.PULSE_SERVER || "default"}`, `send=${voiceSendLabel(localSend())}`];
    if (localVoice.overlay?.alias) parts.push(`alias=${localVoice.overlay.alias}`);
    if (localVoice.overlay?.output) parts.push(`speech ${describeCallOutput(localVoice.overlay.output)} (until it stops)`);
    const insertMode = localInsertSetting();
    if (insertMode !== "auto") parts.push(`insert=${voiceInsertLabel(insertMode)}`);
    return parts.join(" ");
  };
  // The run's speech output. TUI Pi speaks in this process (tts-narration.js, choice.js read it);
  // in pi-client the daemon speaks for the session, so its tts.mjs is asked (/tts overlay).
  const publishLocalOutput = (output, ctx) => {
    const target = typeof ctx?.pinned === "function" ? ctx.pinned() : ctx;
    const holder = output ? target : localVoice.outputTarget;
    if (typeof holder?.chord?.call === "function" || (!output && localVoice.outputTarget)) {
      localVoice.outputTarget = output ? holder : null;
      const content = overlayCommand(output);
      Promise.resolve()
        .then(() => holder.chord.call("conversation.submit", { requestId: `local-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, content }))
        .catch((error) => { try { ctx?.ui?.notify?.(`${content}: ${error?.message || error}`, "warning"); } catch {} });
      return;
    }
    publishSpeechOutput(LOCAL_VOICE_OUTPUT_KEY, output || null);
  };
  /** Replace the run's own settings (null: none), returning the previous run's STT settings. */
  const setLocalVoiceOverlay = (overlay, ctx) => {
    let next = null;
    if (overlay && Object.keys(overlay.stt || {}).length) {
      rejectSurfaceAuthKeys(overlay.stt, "/stt", { providerName: overlay.stt.provider || process.env.PI_STT_PROVIDER || readPersistedSttSettings().provider || "azure", audioProviders: audioBinding.providers });
      next = sttEnvUpdates(overlay.stt, { env: process.env, persisted: readPersistedSttSettings(), audioProviders: audioBinding.providers });
    }
    if (localVoice.restoreEnv) {
      for (const [key, value] of Object.entries(localVoice.restoreEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      localVoice.restoreEnv = null;
    }
    const hadOutput = Boolean(localVoice.overlay?.output);
    localVoice.overlay = overlay || null;
    if (next) {
      const restore = {};
      for (const key of [...Object.keys(next.updates), ...next.clear]) restore[key] = process.env[key];
      for (const key of next.clear) delete process.env[key];
      Object.assign(process.env, next.updates);
      localVoice.restoreEnv = restore;
    }
    const output = overlay?.output ?? null;
    if (output || hadOutput) publishLocalOutput(output, ctx);
  };
  /** interrupt: stop the agent's turn (and wait, briefly, until it has stopped) before sending. */
  const interruptAgentTurn = async (target) => {
    const owner = [target, session.lastCtx].find((candidate) => typeof candidate?.abort === "function");
    if (!owner) return;
    const idle = () => { try { return owner.isIdle?.() !== false; } catch { return true; } };
    if (idle()) return;
    try { owner.abort(); } catch {}
    const deadline = Date.now() + 5000;
    while (!idle() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  };

  let terminalInputUnsub = null;
  let activeChoiceSessionId = null;
  const choiceSessionHandler = (event = {}) => {
    if (event.status === "started") activeChoiceSessionId = event.sessionId || null;
    else if (event.status === "ended" && (!event.sessionId || event.sessionId === activeChoiceSessionId)) activeChoiceSessionId = null;
  };
  pi.events?.on?.("agent-utils:choice-session", choiceSessionHandler);
  const speechInputState = new SpeechInputStateMachine();
  let pttShortcutBusy = false;
  let pttShortcutNonPress = false;
  let speechSessionClosed = false;
  let blockingPromptDepth = 0;
  pi.on("ui_prompt_start", () => { blockingPromptDepth++; });
  pi.on("ui_prompt_end", () => { blockingPromptDepth = Math.max(0, blockingPromptDepth - 1); });
  const resolvedFastTts = () => {
    const persisted = readPersistedTtsSettings();
    return {
      persisted,
      backend: process.env.PI_TTS_BACKEND || persisted.backend || DEFAULT_TTS_BACKEND,
      server: process.env.PULSE_SERVER || persisted.server,
      device: process.env.PULSE_SINK || persisted.device || DEFAULT_TTS_DEVICE,
    };
  };
  const localSttShortcutsEnabled = () => {
    if (process.env.PI_RT_STT_SHORTCUTS_ENABLED != null) return envBool("PI_RT_STT_SHORTCUTS_ENABLED", true);
    return readPersistedSttSettings().shortcutsEnabled !== false;
  };

  // Register provider immediately during extension factory startup. Pi queues
  // dynamic provider registrations made while loading extensions and flushes
  // them before normal startup continues.
  registerRealtimeProvider(pi, session);

  pi.registerMessageRenderer?.(RT_CUSTOM_TYPE, (message, _options, theme) => {
    const role = message.details?.role || "status";
    const icon = role === "audio-control" ? "▶" : "◇";
    const color = role === "audio-control" ? "accent" : "dim";
    const text = `${theme.fg(color, icon)} ${message.content || ""}`;
    return { render: (width) => [truncateVisible(text, width)], invalidate() {} };
  });

  // Belt-and-braces: older versions emitted RT audio-control custom messages.
  // Strip all realtime-agent custom messages from model context if present in
  // existing session history.
  pi.on("context", (event) => ({
    messages: event.messages.filter((m) => !(m.role === "custom" && m.customType === RT_CUSTOM_TYPE)),
  }));

  // Standalone TUI Pi raw-audio voice input (bd-6d0132): rewrite local voice audio markers to
  // Responses API `input_audio` when the active model natively understands audio. In pi-client,
  // pi-daemon's own worker performs the equivalent rewrite on `ahp-session:` audio attachments.
  pi.on("before_provider_request", async (event, ctx) => {
    if (!modelSupportsAudioInput(ctx?.model, localAudioModels)) return undefined;
    const store = getLocalAudioStore(ctx);
    const canWatch = ctx.model.input?.includes("image");
    const movie = getVideoStore(ctx);
    const expanded = canWatch ? await expandVideos(event.payload, "voice-audio://", (id) => movie.read(id),
      (ref) => localAudioMarkerText({ label: "soundtrack.ogg", id: ref.uri.slice("voice-audio://".length), mimeType: "audio/ogg", size: ref.size }),
      ctx.model.inputLimits?.images?.maxPerRequest) : event.payload;
    const replaced = await rewriteLocalTuiAudioPayload(expanded, async (id) => await store.read(id) ?? movie.read(id),
      ctx.model.id?.toLowerCase() === "gpt-6.3-astra" ? ASTRA_AUDIO_LIMITS : undefined, audioDurations, audioRecovery);
    if (audioReadInstalled && Array.isArray(replaced?.tools) && replaced.tools.some((t) => t.name === "read" && t.type === "function")) {
      return { ...replaced, tools: replaced.tools.map((t) => t.name === "read" && t.type === "function"
        ? { ...t, description: t.description + " Also reads audio files (WAV, MP3, Ogg/Opus, FLAC, M4A, WebA, .pcm s16le mono 24 kHz) as native audio." +
          (canWatch ? " Video (MP4/MOV/MKV/WebM/AVI/MPEG): timed sampled frames and sound; offset and limit in seconds, default first 300s. Shorter excerpts give denser samples." : "") }
        : t) };
    }
    return replaced === event.payload ? undefined : replaced;
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (message?.role !== "assistant") return;
    const notice = audioRecovery.finish(message);
    if (notice) ctx.ui?.notify?.(notice, "warning");
  });

  pi.on("session_start", (_event, ctx) => {
    audioRecovery = new AudioRecovery();
    session.lastCtx = ctx;
    const readReady = installAudioRead(pi, ctx, localAudioModels, getLocalAudioStore, undefined, getVideoStore)
      .then((installed) => { if (installed) audioReadInstalled = true; })
      .catch((error) => ctx.ui.notify(`Audio read unavailable: ${error.message}`, "warning"));
    refreshSpeechIndicator();
    capturePiAudioSessionId(ctx); // bd-c201e6/bd-4e1182: name pulse streams per session

    // bd-4dd60f: replay this session's runtime overrides above config/env.
    // Values only — never lifecycle, so a restart never re-opens the mic.
    try {
      const saved = durableSettings.restore(ctx) || {};
      const stt = saved.stt;
      if (stt && Object.keys(stt).length) {
        try { applyLocalSttSettings(stt, ctx, { restoring: true }); } catch {}
        rememberedSttProvider = sttProviderIdentity();
      }
      const realtime = saved.realtime;
      if (realtime && Object.keys(realtime).length) {
        const replay = normalizeRealtimeValueParams(buildRealtimeValueParams(realtime), {
          bool: parseBooleanValue,
          speed: parseRealtimeSpeed,
          thresh: parseVadThreshold,
        });
        try { applyRealtimeValueParams(replay, controls, ctx, { applyLocalVadEnergy }); } catch {}
      }
    } catch {}

    if (isRealtimeModel(ctx.model)) {
      config.model = normalizeRealtimeModelId(ctx.model.id);
      session.showStatusWidget(ctx);
    } else {
      session.updateStatus(ctx);
    }

    try { terminalInputUnsub?.(); } catch {}
    terminalInputUnsub = ctx.ui.onTerminalInput?.((data) => {
      // Observe event type only. The registered Ctrl-Space shortcut runs from
      // Pi's focused editor, never from this focus-blind raw input callback.
      pttShortcutNonPress = isKeyRepeat(data) || isKeyRelease(data);
      if (activeChoiceSessionId || blockingPromptDepth) return undefined;
      if (!session.mic) return undefined;
      speechInputState.transition(SPEECH_INPUT_MODES.REALTIME);
      // While a Realtime mic is active, make common keys act like PTT release.
      // Ctrl-C cancels/discards. Enter and Escape commit/stop; Space types.
      if (data === "\u0003") {
        session.stopMic({ commit: false }).catch(() => {});
        return { consume: true };
      }
      if (data === "\r" || data === "\n" || data === "\u001b") {
        session.stopMic({ commit: true }).catch(() => {});
        return { consume: true };
      }
      return undefined;
    });
    return readReady;
  });

  // bd-095b3d: auto-speak the REAL Pi agent's replies aloud when speak-replies
  // mode is on. Pairs with `/rt stt local-vad` (operator speech -> the real agent
  // via sendUserMessage) to make n=1 a genuine voiced agent loop with the
  // operator's own tools/history/MCP. Reuses the same direct-Azure synth+play as
  // the `speak` tool; env supplies the cascade voice/speaker. speakThinking
  // additionally voices a reasoning/thinking summary before the reply.
  let lastSpokenReplyKey = null;
  async function speakTextDirect(text, ctx) {
    const body = String(text || "").trim();
    if (!body || !cascadeSpeechEnabled({ env: process.env })) return;
    const output = resolvedFastTts();
    if (pi.ttsNarration?.isEnabled?.()) return;
    const speechConfig = resolveAgentTtsSettings({ env: process.env, persisted: output.persisted, audioProviders: audioBinding.providers }).config;
    const speechOptions = ttsSynthesisOptions(speechConfig, {
      ...(isAzureSpeechProvider(speechConfig.provider) ? resolveSpeakToolParams({ text: body }, { env: process.env, persisted: output.persisted }) : {}),
      env: process.env,
    });
    let request;
    try {
      outputBinding.routing.assertPlayable(speechConfig);
      request = fastDirectTtsRequests.start(speechConfig);
      await withSpeechControl({ speechKind: "tts", streamName: "/tts", signal: request.signal, env: process.env }, async (controlled) => {
        if (speechConfig.provider === "command") return withSpeechOutputRouting(outputBinding.routing, { ...controlled, ...speechConfig }, output => playTtsCommand(body, output));
        if (usesDaemonPlayback(speechConfig)) { outputBinding.routing.assertPlayable(speechConfig); return playDaemonSpeech(body, { ...speechOptions, signal: controlled.signal, streamName: "/tts" }); }
        const pcm = await synthesizeSpeechDirect(body, { ...speechOptions, signal: controlled.signal });
        if (pcm?.length && !controlled.signal.aborted) {
          markAssistantSpeaking(audioDurationMs(pcm));
          await withSpeechOutputRouting(outputBinding.routing, { ...controlled, pan: speechConfig.pan, backend: output.backend, server: output.server, device: output.device }, routed => fastDirectTtsPlayer.play(pcm, routed));
        }
      });
    } catch (e) {
      if (!request?.signal.aborted) { try { ctx?.ui?.notify?.(`speak-replies failed: ${e?.message || String(e)}`, "warning"); } catch {} }
    } finally { request?.finish(); }
  }

  pi.on("agent_end", async (event, ctx) => {
    if (!config.speakReplies || !config.audioEnabled) return;
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const { text, key } = pickLastAssistantReply(messages);
    if (!text) return; // tool-call-only / empty turn: nothing to speak
    if (key && key === lastSpokenReplyKey) return; // dedupe: agent_end can re-fire
    lastSpokenReplyKey = key;
    const speakCtx = ctx || session.lastCtx;
    if (config.speakThinking) {
      const last = [...messages].reverse().find((m) => m && m.role === "assistant");
      const think = boundThinkingForSpeech(thinkingSummaryText(last));
      if (think && think !== text) { try { await speakTextDirect(think, speakCtx); } catch {} }
    }
    await speakTextDirect(text, speakCtx);
  });

  pi.on("session_shutdown", async () => {
    speechSessionClosed = true;
    await Promise.all([music.stop(), video.stop()]);
    videoStore = undefined;
    if (audioBinding.providers.streamCommand === music.handler) delete audioBinding.providers.streamCommand;
    config.autoReconnect = false;
    try { pi.events?.off?.(INPUT_ACTION_EVENT, choiceFreeformInputHandler); } catch {}
    try { pi.events?.off?.("agent-utils:choice-session", choiceSessionHandler); } catch {}
    activeChoiceSessionId = null;
    try { terminalInputUnsub?.(); } catch {}
    terminalInputUnsub = null;
    stopLocalVad({ flush: false, cancel: true });
    try { setLocalVoiceOverlay(null, session.lastCtx); } catch {}
    cascade.vadController?.dispose?.();
    stopCascade();
    await batchSttRequests.cancel();
    await cascade.controller?.cancel?.();
    speechInputState.transition(SPEECH_INPUT_MODES.IDLE);
    await fastDirectTtsRequests.cancel();
    try { fastDirectTtsPlayer.dispose(); } catch {}
    cascadePcmPlayer.dispose();
    await session.close(false).catch(() => {});
    clearTimeout(speechFlashTimer);
    speechIndicator.dispose();
    if (speechIndicatorUi.shown) { try { session.lastCtx?.ui?.setWidget?.("speech-indicator", undefined); } catch {} }
    await outputBinding.release();
    audioBinding.release();
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!isRealtimeModel(ctx?.model) && !session.current && !session.connected) return undefined;
    const result = buildRealtimeSimpleCompaction(event?.preparation || {}, event?.customInstructions);
    session.beginCompactionWindow();
    session.forwardedMessageCount = 0;
    session.systemPromptApplied = null;
    session.toolsAppliedKey = null;
    session.audioModeApplied = null;
    session.callIdsEmittedByModel.clear();
    session.responseIdsEmittedByModel.clear();
    session.realtimeCallIdByOriginal.clear();
    ctx?.ui?.notify?.("Realtime compaction used local simple mode; realtime stays active and the text model was not restored.", "info");
    return result;
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!ctx.chord && videoStore) await getVideoStore(ctx).compact(ctx.sessionManager).catch((error) => ctx.ui?.notify?.(`Video cleanup: ${error.message}`, "warning"));
    if (!isRealtimeModel(ctx?.model) && !session.current && !session.connected) return undefined;
    // Compaction rewrites Pi's message array; reset the realtime history cursor
    // so the next turn forwards the compact summary and retained messages rather
    // than slicing from the pre-compaction message count.
    session.forwardedMessageCount = 0;
    session.systemPromptApplied = null;
    session.toolsAppliedKey = null;
    session.audioModeApplied = null;
    session.finishCompactionWindow();
    return undefined;
  });

  pi.on("model_select", (event, ctx) => {
    if (!modelSupportsAudioInput(event.model, localAudioModels)) void music.stop();
    if (!event.model?.input?.includes("image") || !modelSupportsAudioInput(event.model, localAudioModels)) void video.stop();
    if (isRealtimeModel(event.model)) {
      config.model = normalizeRealtimeModelId(event.model.id);
      session.showStatusWidget(ctx);
      // History pointer must reset whenever the model changes — otherwise we
      // would skip replaying the prior conversation into the WSS.
      session.forwardedMessageCount = 0;
      session.systemPromptApplied = null;
      session.toolsAppliedKey = null;
      session.audioModeApplied = null;
      session.callIdsEmittedByModel.clear();
      session.responseIdsEmittedByModel.clear();
      session.realtimeCallIdByOriginal.clear();
      ctx.ui.notify(`Realtime: ${event.model.provider}/${event.model.id} selected`, "info");
    } else {
      unregisterRealtimeProvider(pi);
      session.clearRealtimeUi(ctx);
    }
  });

  async function ensureRealtimeProvider(ctx) {
    if (!ctx.modelRegistry.find?.("openai-realtime", config.model || "gpt-realtime-2")) {
      try { registerRealtimeProvider(pi, session); } catch {}
    }
  }

  async function startRealtime(ctx, { listenMode = "vad", sttOnly = false } = {}) {
    // The capture modes are mutually exclusive: entering explicit /rt always
    // tears down local batch-STT first, so two mic pipelines cannot race.
    stopLocalVad({ flush: false, cancel: true });
    const daemonStt = sttOnly && resolveSttSettings(process.env, readPersistedSttSettings()).provider === "daemon";
    if (session.connected && (daemonStt || sttOnly !== !!config.sttOnly || daemonStt !== (session.ws instanceof DaemonSttSocket))) {
      config.autoReconnect = false;
      await session.close(false);
    }
    config.autoReconnect = true;
    config.desiredListenMode = listenMode || "vad";

    if (sttOnly) {
      // Transcription-only: keep current Pi model, open WSS just for STT,
      // disable audio reply, route transcripts as user messages to Pi.
      controls.setAudio(false, ctx);
      controls.setSttOnly(true, ctx);
      controls.showStatus(ctx);
    } else {
      await ensureRealtimeProvider(ctx);
      // Full realtime: remember the prior Pi model so /rt-off can restore it,
      // then switch to gpt-realtime-2.
      const current = ctx.model;
      if (current && !isRealtimeModel(current)) {
        config.previousModel = { provider: current.provider, id: current.id };
      }
      const requestedModelId = normalizeRealtimeModelId(config.model);
      const foundModel = ctx.modelRegistry.find?.("openai-realtime", requestedModelId)
        || ctx.modelRegistry.find?.("openai-realtime", DEFAULT_MODEL);
      const modelId = normalizeRealtimeModelId(foundModel?.id || requestedModelId);
      config.model = modelId;
      const m = foundModel && normalizeRealtimeModelId(foundModel.id) === modelId
        ? foundModel
        : { provider: "openai-realtime", id: modelId, name: modelId, api: REALTIME_API, contextWindow: REALTIME_CONTEXT_WINDOW_TOKENS };
      config.defaultModelSnapshot ||= readDefaultModelSettings();
      const ok = await pi.setModel(m);
      restoreDefaultModelSettingsSoon(config.defaultModelSnapshot);
      if (!ok) { ctx.ui.notify("No API key for openai-realtime", "error"); return false; }
      if (!ok) { ctx.ui.notify("No API key for openai-realtime", "error"); return false; }
      controls.setAudio(true, ctx);
      controls.setSttOnly(false, ctx);
      controls.showStatus(ctx);
    }

    try { await session.connect(ctx); }
    catch (e) {
      speechInputState.transition(SPEECH_INPUT_MODES.IDLE);
      ctx.ui.notify(`Realtime connect: ${e.message}`, "error");
      return false;
    }

    if (listenMode && listenMode !== "off" && listenMode !== "nolisten") {
      try { await controls.listen(ctx, listenMode === "ptt" ? "ptt" : "vad"); }
      catch (e) { ctx.ui.notify(`Realtime mic failed: ${e.message}`, "error"); }
    }

    speechInputState.transition(SPEECH_INPUT_MODES.REALTIME);
    try { ctx.ui.setWidget("realtime-status", realtimePanelLines(session, config), { placement: "belowEditor" }); } catch {}
    session.updateStatus(ctx);
    return true;
  }

  // --- /rt stt local-vad: self-contained local-VAD transcription (bd-9399e7) ---
  // Opt-in and ISOLATED from the OpenAI-WebSocket session: captures local PCM,
  // segments it with a VadSegmenter, and runs a batch `stt` over each segment,
  // inserting provisional partials and sending committed turns to Pi. Built on
  // the unit-tested LocalVadController + transcribePcmBuffer; validated
  // end-to-end by the operator on mic/Pulse.
  let localVadGeneration = 0;
  let localPttFinishing = null;
  const localVad = { active: false, capture: null, controller: null, cfg: null, model: null, lastError: null, lastTranscript: null, warnedError: false, startedAt: 0, hold: false, quickfile: false, freeformSessionId: null, freeformDelivery: null, freeformCommitting: false, releaseUnsub: null, vadState: "idle", surface: null, meter: null, inputLevel: 0, rawInputRms: 0, lastMeterRenderAt: 0 };

  // Live-tunable local-vad energy threshold (parallel to /rt thresh= for server
  // VAD). Updates this process and the running segmenter without rewriting startup settings.
  function applyLocalVadEnergy(value, ctx) {
    const current = localVad.cfg?.energyThreshold ?? parseLocalVadConfig().energyThreshold;
    const v = parseVadThreshold(value, current);
    process.env.PI_RT_LOCAL_VAD_ENERGY_THRESHOLD = String(v);
    if (localVad.cfg) localVad.cfg.energyThreshold = v;
    if (localVad.controller?.segmenter?.config) localVad.controller.segmenter.config.energyThreshold = v;
    try { ctx?.ui?.notify?.(`local-vad energy threshold = ${v}${localVad.active ? " (applied live)" : ""}`, "info"); } catch {}
    return v;
  }

  function localVadStatusLine() {
    if (!localVad.active && !localVad.lastTranscript && !localVad.lastError) return "local-vad: idle";
    const parts = [`local-vad: ${localVad.active ? "listening" : "idle"}`];
    if (localVad.hold) parts.push("ptt-hold");
    if (localVad.quickfile) parts.push("quickfile→draft");
    if (localVad.model) parts.push(`model=${localVad.model}`);
    if (localVad.active) {
      if (isAssistantSpeaking()) parts.push("mic muted (agent speaking)");
      else {
        const threshold = rmsToLevel(localVad.cfg?.energyThreshold ?? 0.012);
        parts.push(`mic ${formatLevelBar(localVad.inputLevel, { width: 12, threshold })} meter=${String(Math.round(localVad.inputLevel * 100)).padStart(3, " ")}% raw=${localVad.rawInputRms.toFixed(4)} energy(raw)=${Number(localVad.cfg?.energyThreshold ?? 0.012).toFixed(4)}`);
      }
    }
    if (localVad.cfg) parts.push(describeLocalVadConfig(localVad.cfg).replace(/^local-vad: /, ""));
    parts.push(localVoiceNote());
    if (localVad.lastError) parts.push(`err=${String(localVad.lastError).slice(0, 60)}`);
    return parts.join(" | ");
  }

  function stopLocalVad({ flush = true, cancel = false } = {}) {
    localVadGeneration++;
    const wasActive = localVad.active;
    localVad.active = false;
    localVad.hold = false;
    try { localVad.releaseUnsub?.(); } catch {}
    localVad.releaseUnsub = null;
    const ctrl = localVad.controller;
    if (cancel) ctrl?.dispose?.();
    const cap = localVad.capture;
    localVad.controller = null;
    localVad.capture = null;
    if (cap) { try { cap.kill?.(); } catch {} }
    localVad.vadState = "idle";
    try { localVad.meter?.reset?.(); } catch {}
    localVad.meter = null;
    localVad.inputLevel = 0;
    localVad.rawInputRms = 0;
    localVad.lastMeterRenderAt = 0;
    if (flush && ctrl) { ctrl.flush().catch((e) => { localVad.lastError = e?.message || String(e); }); }
    if (speechInputState.mode === SPEECH_INPUT_MODES.PTT || speechInputState.mode === SPEECH_INPUT_MODES.VAD) {
      speechInputState.transition(SPEECH_INPUT_MODES.IDLE);
    }
    refreshSpeechIndicator();
    return wasActive;
  }

  async function finishLocalPtt(ctx) {
    if (!localVad.active || !localVad.hold || localVad.freeformSessionId || localPttFinishing) return;
    const ctrl = localVad.controller;
    // One finish path for Ctrl-Space and Enter: stop capture without a
    // second flush, then commit the same complete held audio exactly once.
    stopLocalVad({ flush: false });
    const pending = Promise.resolve().then(() => ctrl?.commitHeld());
    localPttFinishing = pending;
    refreshSpeechIndicator();
    try { await pending; }
    catch (error) { localVad.lastError = error?.message || String(error); }
    finally {
      if (localPttFinishing === pending) localPttFinishing = null;
      refreshSpeechIndicator();
    }
  }

  async function startLocalVad(ctx, { hold = false, quickfile = false, freeformSessionId = null, shortcut = false, follow = false } = {}) {
    // Invalidate pending starts before awaiting teardown. Cancel/shutdown during
    // that await must not allow a late microphone to appear afterward.
    stopLocalVad({ flush: false, cancel: true });
    const generation = localVadGeneration;
    try { await controls.disable(ctx, { restoreModel: true }); } catch {}
    if (speechSessionClosed || generation !== localVadGeneration || (shortcut && (activeChoiceSessionId || blockingPromptDepth))) return false;

    const persistedStt = readPersistedSttSettings();
    const cfg = parseLocalVadConfig(process.env, persistedStt);
    const model = resolveSttSettings(process.env, persistedStt).model;
    const timeoutMs = resolveBatchSttTimeoutMs(process.env, persistedStt);
    const freeformDelivery = { submitted: false };
    // The split /stt started in keeps its dictation (pi-client's ctx.pinned(), bd-8e5ed3); with follow,
    // the mic follows focus. TUI Pi has one session: its ctx is the same either way.
    const target = !follow && typeof ctx?.pinned === "function" ? ctx.pinned() : ctx;
    Object.assign(localVad, { ownerSessionId: follow ? undefined : speechSessionIdOf(target), follow, liveCtx: ctx, vadState: "idle", surface: hold ? "PTT" : quickfile ? "NOTE" : "STT", cfg, model, timeoutMs, hold, quickfile, freeformSessionId, freeformDelivery, freeformCommitting: false, lastError: null, lastTranscript: null, warnedError: false, warnedOverlong: false, startedAt: Date.now(), meter: new AudioLevelMeter({ width: 12 }), inputLevel: 0, rawInputRms: 0, lastMeterRenderAt: 0 });

    // bd-0c008d: stream partial transcripts into the input editor (live voice
    // editing) instead of only a status widget; commit sends the editor's text
    // so operator edits are honored.
    const editorMirror = makeEditorTranscriptMirror(target.ui);

    const controller = new LocalVadController({
      config: cfg,
      holdCommits: hold,
      placeholder: "…",
      overlongHintMs: 7000,
      isSuppressed: () => isAssistantSpeaking(),
      skipTranscribe: () => !freeformSessionId && !localVad.quickfile && effectiveLocalInsert(target) === "audio",
      transcribe: (buf, options) => transcribeLocal(buf, { ...resolveSttSettings(process.env, persistedStt), model, timeoutMs, ...options }, () => controller.discardHeld()),
      insertPartial: (text) => {
        if (freeformSessionId) {
          try { pi.events?.emit?.(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.FREEFORM_UPDATE, text, source: "ptt", sessionId: freeformSessionId }); } catch {}
          return;
        }
        // bd-0c008d: live partial goes into the editable input box (clobber-safe).
        try { editorMirror.showPartial(text); } catch {}
      },
      onState: (state) => {
        // Immediate listening/transcribing feedback before the first partial text
        // (so the indicator reacts the moment VAD triggers, like the WSS modes).
        if (state === "overlong") {
          // Stuck on continuous audio with no pause: nudge toward /rt energy=, once.
          if (!localVad.warnedOverlong) {
            localVad.warnedOverlong = true;
            try { ctx.ui.notify("local-vad: still hearing audio with no pause — if it isn't committing, raise the threshold with /rt energy=0.05 (or higher).", "warning"); } catch {}
          }
          return;
        }
        // Speech state belongs to the single indicator (chip or fallback line),
        // never a multi-line transcript/status widget.
        localVad.vadState = state === "held" ? "idle" : state;
        refreshSpeechIndicator();
      },
      sendTurn: (text, vadEvent) => {
        const pcmAudio = vadEvent?.audio;
        const hasPcm = Buffer.isBuffer(pcmAudio) && pcmAudio.length > 0;
        const insertMode = (!freeformSessionId && !localVad.quickfile) ? effectiveLocalInsert(target) : "transcription";
        // bd-0c008d: send the editor's current text (honoring any operator edits),
        // falling back to the raw transcript; then clear the editor.
        const finalText = freeformSessionId ? String(text || "").trim() : editorMirror.takeFinal(text);
        localVad.lastTranscript = finalText;
        if (!finalText && !(hasPcm && (insertMode === "audio" || insertMode === "both"))) { refreshSpeechIndicator(); return; }
        if (freeformSessionId) {
          freeformDelivery.submitted = true;
          try { pi.events?.emit?.(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.FREEFORM_SUBMIT, text: finalText, source: "ptt", sessionId: freeformSessionId }); }
          catch (e) { localVad.lastError = `choice freeform submit failed: ${e.message}`; ctx.ui.notify(localVad.lastError, "warning"); }
          flashSpeechIndicator("sent", "PTT", "sent", 900);
          return;
        }
        if (localVad.quickfile) {
          // bd-dddd7a: quickfile mode routes the utterance to a caco DRAFT bead
          // (hands-free capture) instead of the chat buffer / the real agent.
          if (isPiCacoDisabled()) {
            localVad.lastError = "quickfile disabled by DISABLE_PI_CACO";
            try { ctx.ui.notify(localVad.lastError, "warning"); } catch {}
            return;
          }
          const identity = getCacophonyRuntimeIdentity(process.env, ctx);
          fileQuickfileUtterance(finalText, { project: identity.project || undefined, agentId: identity.agentId || undefined })
            .then((res) => {
              if (res.ok) {
                localVad.lastTranscript = `filed ${res.beadId || "draft"}: ${res.title}`;
                try { ctx.ui.notify(`🗒️ quickfile → draft ${res.beadId ? res.beadId + " " : ""}${res.title}`, "info"); } catch {}
                flashSpeechIndicator("sent", "NOTE", "filed", 900);
              } else if (!res.skipped) {
                localVad.lastError = `quickfile failed: ${res.error}`;
                try { ctx.ui.notify(localVad.lastError, "warning"); } catch {}
              }
              refreshSpeechIndicator();
            })
            .catch((e) => { localVad.lastError = `quickfile failed: ${e?.message || String(e)}`; try { ctx.ui.notify(localVad.lastError, "warning"); } catch {} });
          return;
        }
        // send=: a steer by default (reaches a busy agent at its next step), followup (after its
        // whole turn), or interrupt (its turn stops first, then this is sent).
        const mode = localSend();
        const failed = (e) => { localVad.lastError = `sendUserMessage failed: ${e?.message || e}`; ctx.ui.notify(localVad.lastError, "warning"); };
        const sendPayload = (payload) => {
          const sendOptions = piSendOptions(mode);
          if (target !== ctx && typeof target.sendUserMessage === "function") target.sendUserMessage(payload, sendOptions);
          else pi.sendUserMessage(payload, sendOptions);
        };
        const submitFinal = (payload) => {
          if (mode === "interrupt") return interruptAgentTurn(target).then(() => sendPayload(payload));
          sendPayload(payload);
          return Promise.resolve();
        };

        if (insertMode === "transcription" || !hasPcm) {
          if (!finalText) { refreshSpeechIndicator(); return; }
          Promise.resolve().then(() => submitFinal(labelUntrustedTranscript(finalText))).catch(failed);
          flashSpeechIndicator("sent", localVad.surface || "STT", "sent", 900);
          return;
        }

        // Raw-audio voice input (bd-6d0132): encode captured PCM and store it in the daemon's
        // session media (pi-client) or local session audio store (standalone TUI Pi).
        const seq = ++localVoiceTurnSeq;
        void (async () => {
          let attachmentBlockText = null;
          let fallbackTranscript = finalText;
          try {
            const encoded = await encodeVoiceAudio(pcmAudio);
            const label = `voice-turn-${seq}.${audioExtension(encoded.mimeType)}`;
            if (typeof target?.chord?.call === "function") {
              const stored = await target.chord.call("session.putMedia", {
                temporaryAudio: true,
                data: encoded.bytes.toString("base64"),
                mimeType: encoded.mimeType,
              });
              if (stored && typeof stored.uri === "string") {
                attachmentBlockText = daemonAttachmentText({
                  label, uri: stored.uri, mimeType: stored.mimeType || encoded.mimeType, size: stored.size ?? encoded.bytes.length,
                });
              }
            } else {
              const stored = await getLocalAudioStore(target).put(encoded.bytes, encoded.mimeType);
              attachmentBlockText = localAudioMarkerText({ label, id: stored.id, mimeType: stored.mimeType, size: stored.size });
            }
          } catch (error) {
            // Older daemon without session.putMedia or encoding error: degrade cleanly to transcription.
            if (!fallbackTranscript) {
              try {
                fallbackTranscript = String(await transcribeLocal(pcmAudio, { ...resolveSttSettings(process.env, persistedStt), model, timeoutMs }) ?? "").trim();
              } catch (sttErr) {
                failed(sttErr);
                return;
              }
            }
            if (!fallbackTranscript) { failed(error); return; }
          }
          const labelled = fallbackTranscript ? labelUntrustedTranscript(fallbackTranscript) : "";
          const payload = buildVoiceTurnContent({ mode: insertMode, attachmentBlockText, transcriptText: labelled });
          if (!payload) { refreshSpeechIndicator(); return; }
          await submitFinal(payload);
          flashSpeechIndicator("sent", localVad.surface || "STT", "sent", 900);
          // Display-only transcript notice in the background when insert=audio (never enters LLM context).
          if (insertMode === "audio" && attachmentBlockText && localTranscriptNotice()) {
            void transcribeLocal(pcmAudio, { ...resolveSttSettings(process.env, persistedStt), model, timeoutMs })
              .then((raw) => {
                const line = formatTranscriptNotice(raw);
                if (!line) return;
                localVad.lastTranscript = String(raw || "").trim();
                try { target.ui?.notify?.(line, "info"); } catch {}
              })
              .catch(() => undefined);
          }
        })().catch(failed);
      },
      onError: (e) => {
        localVad.lastError = e?.message || String(e);
        flashSpeechIndicator("error", localVad.surface || "STT", "stt failed", 4000);
        if (!localVad.warnedError) {
          // Surface the first failure to the operator (the common first-run mode
          // is a missing stt binary / unavailable model); stay quiet afterwards.
          localVad.warnedError = true;
          ctx.ui.notify(`local-vad transcription failed: ${localVad.lastError}. Check the selected STT provider, endpoint and credentials.`, "warning");
        } else if (config.debug) {
          ctx.ui.notify(`local-vad: ${localVad.lastError}`, "warning");
        }
      },
    });

    // The session's microphone (source=, server=; an alias's for its run) through Pulse.
    const recording = localRecordPlan(localMic(), { configured: config.recordCommand });
    // `/stt:mac-utils`, `/ptt:…`: who listens, in the mixer.
    let micLabel = "";
    try { micLabel = sessionLabel({ name: pi.getSessionName?.(), sessionId: speechSessionIdOf(target) || piAudioSessionId }); } catch {}
    const cmd = applyPulseStreamName(recording.command, speechStreamName(hold ? "ptt" : quickfile ? "note" : "stt", micLabel));
    let capture;
    try { capture = recording.env ? localVadRunShellStream(cmd, { env: recording.env }) : localVadRunShellStream(cmd); }
    catch (e) { stopLocalVad({ flush: false, cancel: true }); ctx.ui.notify(`local-vad capture failed: ${e.message}`, "error"); return false; }

    Object.assign(localVad, { controller, capture, active: true });
    speechInputState.transition(hold ? SPEECH_INPUT_MODES.PTT : SPEECH_INPUT_MODES.VAD);

    capture.stdout?.on("data", (chunk) => {
      if (!localVad.active) return;
      if (localVad.meter) {
        if (isAssistantSpeaking()) {
          localVad.meter.reset();
          localVad.inputLevel = 0;
          localVad.rawInputRms = 0;
        } else {
          localVad.rawInputRms = normalizedRms(chunk);
          localVad.inputLevel = localVad.meter.pushFrame(chunk);
        }
        refreshSpeechIndicator();
      }
      controller.pushFrame(chunk).catch((e) => { localVad.lastError = e?.message || String(e); });
    });
    capture.stderr?.on("data", (d) => { const s = String(d).trim(); if (s) localVad.lastError = truncateDiagnostic(s); });
    capture.on?.("exit", (code, signal) => {
      if (localVad.capture !== capture) return;
      localVad.active = false;
      localVad.capture = null;
      if (freeformSessionId && !freeformDelivery.submitted && !localVad.freeformCommitting) {
        try { pi.events?.emit?.(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.FREEFORM_CANCEL, reason: "ptt-capture-ended", source: "ptt", sessionId: freeformSessionId }); } catch {}
      }
      speechInputState.transition(SPEECH_INPUT_MODES.IDLE);
      if ((code || signal) && !localVad.lastError) localVad.lastError = `record exited ${code ?? "?"}${signal ? `/${signal}` : ""}`;
      refreshSpeechIndicator();
    });

    // PTT-hold wiring (bd-9e06ae): while held, VAD segments + transcribes
    // incrementally (drafts render live, just like normal VAD) but a per-segment
    // silence 'commit' accumulates instead of sending. Ctrl-Space (editor
    // shortcut) or Enter finalizes + sends the whole turn ONCE; Space types a
    // space, Esc preserves the draft and Ctrl-C discards it.
    // Registered only in hold mode; the WSS-mic PTT handler in session_start
    // is inert here (it keys off session.mic, which we never set).
    if (hold) {
      try { localVad.releaseUnsub?.(); } catch {}
      localVad.releaseUnsub = ctx.ui.onTerminalInput?.((data) => {
        if (!localVad.active || !localVad.hold || activeChoiceSessionId || blockingPromptDepth || isKeyRelease(data) || isKeyRepeat(data)) return undefined;
        speechInputState.transition(SPEECH_INPUT_MODES.PTT);
        const action = speechInputState.terminalAction(data);
        if (!action.consume) return undefined;
        if (action.action === "cancel") {
          const ctrl = localVad.controller;
          stopLocalVad({ flush: false });
          try { ctrl?.discardHeld(); } catch {}
          try { ctx.ui.notify("PTT canceled — held transcript discarded.", "info"); } catch {}
          return { consume: true };
        }
        if (action.action === "commit-send") {
          void finishLocalPtt(ctx);
          return { consume: true };
        }
        if (action.action === "preserve") {
          const ctrl = localVad.controller;
          stopLocalVad({ flush: false });
          ctrl?.finalizeHeldToEditor()
            .then(() => { try { editorMirror.release(); } catch {} })
            .catch((e) => { localVad.lastError = e?.message || String(e); });
          try { ctx.ui.notify("PTT released to editor — edit the text and press Enter to send (nothing sent yet).", "info"); } catch {}
          return { consume: true };
        }
        return undefined;
      }) || null;
    }

    // The indicator carries live state; announce only explicit command starts.
    if (!shortcut && !freeformSessionId) ctx.ui.notify(
      quickfile
        ? "Quickfile listening — each utterance files a caco draft; /stt stop ends."
        : hold
        ? "PTT recording — Ctrl-Space or Enter sends, Esc keeps the draft, Ctrl-C cancels."
        : "STT listening — /stt stop ends.",
      "info",
    );
    refreshSpeechIndicator();
    return true;
  }

  // Choice-owned PTT uses the generic input-action bus so the modal keeps
  // terminal focus. Realtime owns capture/transcription and returns only the
  // successful transcript; empty, cancelled, and failed captures return the
  // choice to its option list without inventing a reply (bd-6070dd).
  let choicePttGeneration = 0;
  let pendingChoicePttSessionId = null;
  const choiceFreeformInputHandler = (input) => {
    const sessionId = input?.sessionId;
    if (!sessionId) return;
    if (input.action === INPUT_ACTIONS.FREEFORM_ENTER && input.mode === "ptt") {
      const ctx = session.lastCtx;
      if (!ctx) return;
      const generation = ++choicePttGeneration;
      pendingChoicePttSessionId = sessionId;
      void startLocalVad(ctx, { hold: true, freeformSessionId: sessionId }).then((started) => {
        if (generation !== choicePttGeneration) {
          if (localVad.freeformSessionId === sessionId) stopLocalVad({ flush: false });
          return;
        }
        if (!started) {
          pendingChoicePttSessionId = null;
          try { pi.events?.emit?.(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.FREEFORM_CANCEL, reason: "ptt-start-failed", source: "ptt", sessionId }); } catch {}
        }
      }).catch(() => {
        if (generation !== choicePttGeneration) return;
        pendingChoicePttSessionId = null;
        try { pi.events?.emit?.(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.FREEFORM_CANCEL, reason: "ptt-start-failed", source: "ptt", sessionId }); } catch {}
      });
      return;
    }
    if (input.action === INPUT_ACTIONS.FREEFORM_CANCEL && pendingChoicePttSessionId === sessionId) {
      choicePttGeneration += 1;
      pendingChoicePttSessionId = null;
      const ctrl = localVad.controller;
      stopLocalVad({ flush: false });
      try { ctrl?.discardHeld?.(); } catch {}
      return;
    }
    if (input.action === INPUT_ACTIONS.FREEFORM_PTT_COMMIT && pendingChoicePttSessionId === sessionId && localVad.freeformSessionId === sessionId && !localVad.freeformCommitting) {
      pendingChoicePttSessionId = null;
      localVad.freeformCommitting = true;
      const ctrl = localVad.controller;
      const delivery = localVad.freeformDelivery;
      stopLocalVad({ flush: false });
      Promise.resolve(ctrl?.commitHeld?.()).then(() => {
        if (!delivery?.submitted) {
          try { pi.events?.emit?.(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.FREEFORM_CANCEL, reason: "empty-transcript", source: "ptt", sessionId }); } catch {}
        }
      }).catch(() => {
        try { pi.events?.emit?.(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.FREEFORM_CANCEL, reason: "transcription-failed", source: "ptt", sessionId }); } catch {}
      });
    }
  };
  pi.events?.on?.(INPUT_ACTION_EVENT, choiceFreeformInputHandler);

  // ---- Cascade group chat (bd-7c6790) -------------------------------------
  // A self-contained multi-agent voice room: the human speaks (mic -> stt), then
  // each participant takes one turn in arbitrary order, hearing the human and
  // everyone who already spoke, and answers through its own tts voice. Reuses the
  // local-vad mic machinery for input and playPcmBuffer for output; the round
  // logic lives in the tested realtime-cascade* libs.
  const cascade = {
    controller: null, roster: null, active: false, capture: null, vadController: null,
    cfg: null, model: null, lastError: null, lastText: null, speaking: null, transcript: [],
    meter: null, inputLevel: 0, lastMeterRenderAt: 0,
  };

  // Push one line onto the rolling cascade transcript (human or agent), capped so
  // the widget stays small. Visible so the operator can READ the round even when
  // the audio is unclear or muted.
  function cascadePushTranscript(name, text) {
    const body = String(text ?? "").trim();
    if (!body) return;
    cascade.transcript.push({ name: name || "?", text: body });
    if (cascade.transcript.length > 24) cascade.transcript = cascade.transcript.slice(-24);
  }

  function cascadeStatusLine() {
    if (!cascade.controller) return "cascade: idle (use /cascade start n=2 or /cascade say <text>)";
    const state = cascade.active ? "listening" : (cascade.controller.active ? "speaking" : "ready");
    const parts = [`cascade: ${state}`];
    if (cascade.active) {
      if (isAssistantSpeaking()) {
        parts.push("mic muted (agent speaking)");
      } else {
        const thr = rmsToLevel(cascade.cfg?.energyThreshold ?? 0.012);
        parts.push(`mic ${formatLevelBar(cascade.inputLevel, { width: 10, threshold: thr })} ${String(Math.round(cascade.inputLevel * 100)).padStart(2, " ")}%`);
      }
    }
    if (cascade.roster) parts.push(describeRoster(cascade.roster));
    if (cascade.speaking) parts.push(`now: ${cascade.speaking}`);
    if (cascade.lastText) parts.push(`heard="${String(cascade.lastText).slice(0, 32)}"`);
    if (cascade.lastError) parts.push(`err=${String(cascade.lastError).slice(0, 60)}`);
    return parts.join(" | ");
  }
  function cascadeWidget(ctx) {
    try { ctx.ui.setWidget("realtime-status", [cascadeStatusLine(), ...formatCascadeTranscript(cascade.transcript)], { placement: "belowEditor" }); } catch {}
  }

  function ensureCascadeController(ctx, rawArgs) {
    const { roster, values } = cascadeRosterFromArgs(rawArgs, { env: process.env, audioProviders: audioBinding.providers });
    const defaultModel = values.model || env("PI_CASCADE_MODEL", "OPENAI_CHAT_MODEL", "MAPI_MODEL_ID") || "gpt-5-mini";
    const defaultBaseUrl = values.base_url || values.baseurl || env("PI_RT_BASE_URL", "OPENAI_BASE_URL");
    // bd-15beec: unpinned cascade peers (n=1 = "the model loaded in Pi") run
    // through Pi's own inference engine on ctx.model, so they never hit the
    // proxy's "no healthy deployments" 400 for a stale default chat model. A
    // peer that pins model= still uses the direct chat-completions path. Null
    // when ctx has no loaded model/auth, in which case makeCascadeRunTurn falls
    // back to chat-completions for everyone.
    const piInferenceTurn = makeCascadePiInferenceTurn({ ctx });
    const runTurn = makeCascadeRunTurn({ defaultModel, defaultBaseUrl, piInferenceTurn });
    const playbackCommand = ttsStream(config.playbackCommand || defaultPlaybackCommand());
    const playImpl = (pcm, participant, turn = {}) => {
      if (pcm && pcm.length) markAssistantSpeaking(audioDurationMs(pcm));
      const output = resolvedFastTts();
      return withSpeechOutputRouting(outputBinding.routing, {
        backend: output.backend, server: output.server, device: output.device,
        pan: participant?.pan, signal: turn.signal, speechKind: "tts", streamName: "/tts",
      }, (routed, state) => state.mode === "normal"
        ? playPcmBuffer(pcm, playbackCommand, (m, l) => ctx.ui.notify(m, l), config.debug)
        : cascadePcmPlayer.play(pcm, routed));
    };
    // Pipelined by default: synthesise each turn concurrently while playback stays
    // ordered, ~halving a multi-agent round. Opt out with pipeline=false / PI_CASCADE_PIPELINE=0.
    const pipelineRaw = String(values.pipeline ?? env("PI_CASCADE_PIPELINE") ?? "1").toLowerCase();
    const usePipeline = pipelineRaw !== "0" && pipelineRaw !== "false" && pipelineRaw !== "off";
    // Cascade shares native speech providers and the session's local route.
    const cascadeSynthImpl = makeCascadeTtsSynth({ env: process.env, persisted: readPersistedTtsSettings(), routing: outputBinding.routing, audioProviders: audioBinding.providers });
    const speakDeps = usePipeline
      ? { synth: makeCascadeSynth({ synthImpl: cascadeSynthImpl }), play: makeCascadePlay({ playImpl }) }
      : { speak: makeCascadeSpeak({ synthImpl: cascadeSynthImpl, playImpl }) };
    void cascade.controller?.cancel?.();
    cascade.controller = new CascadeController({
      roster: roster.participants,
      order: roster.order,
      runTurn,
      ...speakDeps,
      maxHistory: Number(values.maxhistory || values.max_history) || Number(env("PI_CASCADE_MAX_HISTORY")) || 48,
      onTurn: ({ participant, text }) => { if (text) cascadePushTranscript(participant?.name, text); if (!usePipeline) cascade.speaking = participant?.name || null; cascadeWidget(ctx); },
      onSpeak: usePipeline ? ({ participant }) => { cascade.speaking = participant?.name || null; cascadeWidget(ctx); } : undefined,
    });
    cascade.roster = roster;
    cascade.lastError = null;
    return roster;
  }

  function stopCascade() {
    void cascade.controller?.cancel?.();
    const wasActive = cascade.active;
    cascade.active = false;
    cascade.inputLevel = 0;
    const cap = cascade.capture;
    const ctrl = cascade.vadController;
    cascade.capture = null;
    cascade.vadController = null;
    if (cap) { try { cap.kill?.(); } catch {} }
    ctrl?.dispose?.();
    return wasActive;
  }

  async function startCascadeMic(ctx) {
    // Free the mic: stop any WSS realtime, prior local-vad, and prior cascade mic.
    try { await controls.disable(ctx, { restoreModel: true }); } catch {}
    stopLocalVad({ flush: false, cancel: true });
    stopCascade();
    const persistedStt = readPersistedSttSettings();
    const cfg = parseLocalVadConfig(process.env, persistedStt);
    const model = resolveSttSettings(process.env, persistedStt).model;
    const timeoutMs = resolveBatchSttTimeoutMs(process.env, persistedStt);
    cascade.cfg = cfg; cascade.model = model; cascade.timeoutMs = timeoutMs; cascade.lastError = null;
    cascade.meter = new AudioLevelMeter({ width: 10 }); cascade.inputLevel = 0; cascade.lastMeterRenderAt = 0;
    const controller = new LocalVadController({
      config: cfg,
      isSuppressed: () => isAssistantSpeaking(),
      transcribe: (buf, options) => transcribeLocal(buf, { ...resolveSttSettings(process.env, persistedStt), model, timeoutMs, ...options }, () => controller.discardHeld()),
      insertPartial: (text) => { try { ctx.ui.setWidget("realtime-status", [`cascade ~ ${text}`], { placement: "belowEditor" }); } catch {} },
      sendTurn: (text) => {
        cascade.lastText = text;
        cascadePushTranscript("you", text);
        cascadeWidget(ctx);
        Promise.resolve(cascade.controller?.handleHumanUtterance(text))
          .catch((e) => { cascade.lastError = e?.message || String(e); ctx.ui.notify(`cascade turn failed: ${cascade.lastError}`, "warning"); })
          .finally(() => { cascade.speaking = null; cascadeWidget(ctx); });
      },
      onError: (e) => { cascade.lastError = e?.message || String(e); ctx.ui.notify(`cascade transcription failed: ${cascade.lastError}. Check /rt doctor.`, "warning"); },
    });
    const cmd = ttsStream(config.recordCommand || defaultRecordCommand());
    let capture;
    try { capture = localVadRunShellStream(cmd); }
    catch (e) { ctx.ui.notify(`cascade capture failed: ${e.message}`, "error"); return false; }
    cascade.vadController = controller; cascade.capture = capture; cascade.active = true;
    capture.stdout?.on("data", (chunk) => {
      if (!cascade.active) return;
      if (cascade.meter) {
        // Half-duplex: while an agent is speaking, mute the input meter (don't show
        // the agent's own playback echo as mic input).
        if (isAssistantSpeaking()) {
          cascade.meter.reset();
          cascade.inputLevel = 0;
        } else {
          cascade.inputLevel = cascade.meter.pushFrame(chunk);
        }
        const now = Date.now();
        if (now - cascade.lastMeterRenderAt > 150) { cascade.lastMeterRenderAt = now; cascadeWidget(ctx); }
      }
      controller.pushFrame(chunk).catch((e) => { cascade.lastError = e?.message || String(e); });
    });
    capture.stderr?.on("data", (d) => { const s = String(d).trim(); if (s) cascade.lastError = truncateDiagnostic(s); });
    capture.on?.("exit", (code, signal) => {
      if (cascade.capture !== capture) return;
      cascade.active = false; cascade.capture = null;
      if ((code || signal) && !cascade.lastError) cascade.lastError = `record exited ${code ?? "?"}${signal ? `/${signal}` : ""}`;
      cascadeWidget(ctx);
    });
    ctx.ui.notify(`cascade listening (${describeRoster(cascade.roster)}); /cascade stop to end.`, "info");
    cascadeWidget(ctx);
    return true;
  }

  function showRtUsage(ctx) {
    ctx.ui.notify(controls.usage(), "info");
  }

  function normalizeRealtimeToolParams(params = {}) {
    let out = { ...params };
    if (out.base_url !== undefined && out.baseUrl === undefined) out.baseUrl = out.base_url;
    if (out.openai_base_url !== undefined && out.baseUrl === undefined) out.baseUrl = out.openai_base_url;
    if (out.rt_base_url !== undefined && out.baseUrl === undefined) out.baseUrl = out.rt_base_url;
    if (out.server !== undefined && out.pulseServer === undefined) out.pulseServer = out.server;
    if (out.source !== undefined && out.pulseSource === undefined) out.pulseSource = out.source;
    if (out.sink !== undefined && out.pulseSink === undefined) out.pulseSink = out.sink;
    // bd-381522: value settings (backend/voice/trans/speed/thresh/energy/
    // summary/chime/fork/model/azure*) alias+coerce via the declarative
    // registry. Lifecycle keys stay bespoke (lowercased) below.
    out = normalizeRealtimeValueParams(out, { bool: parseBooleanValue, speed: parseRealtimeSpeed, thresh: parseVadThreshold });
    for (const key of ["action", "start", "mic", "listen", "stt", "audio", "widget", "status", "transcription", "transcriptionModel"]) {
      if (out[key] !== undefined && out[key] !== null) out[key] = String(out[key]).trim().toLowerCase();
    }
    return out;
  }

  function currentLeafId(ctx) {
    return ctx?.sessionManager?.getLeafId?.() || ctx?.sessionManager?.getBranch?.()?.at?.(-1)?.id || null;
  }

  async function applyRealtimeParams(rawParams, ctx) {
    const params = normalizeRealtimeToolParams(rawParams);
    if (params.fork) {
      if (typeof ctx?.fork !== "function") throw new Error("/rt fork=true requires a command-capable Pi context with ctx.fork().");
      const leafId = currentLeafId(ctx);
      if (!leafId) throw new Error("/rt fork=true could not find the current tree position to fork from.");
      const forkParams = { ...params, fork: false };
      const result = await ctx.fork(leafId, {
        position: "at",
        withSession: async (forkCtx) => {
          await applyRealtimeParams(forkParams, forkCtx);
          forkCtx.ui?.notify?.("Realtime started in a fork from the previous tree position.", "info");
        },
      });
      return { forked: true, cancelled: !!result?.cancelled, snapshot: controls.snapshot() };
    }
    if (params.provider !== undefined || params.daemonUrl !== undefined) {
      const provider = params.provider === undefined ? undefined : normalizeSttProvider(params.provider);
      if (provider === "daemon" && params.start) throw new Error("provider=daemon is standalone STT; use /rt stt=vad provider=daemon, not full Realtime");
      const speechValues = { ...(provider ? { provider } : {}), ...(params.daemonUrl !== undefined ? { daemon_url: params.daemonUrl } : {}) };
      applyLocalSttSettings(speechValues, ctx);
      rememberSttValues(speechValues);
      if (["azure", "openai"].includes(provider)) {
        controls.setDirectAzure(provider === "azure", ctx);
        rememberRealtimeValues({ directAzure: provider === "azure" });
      }
    }
    if (params.pulseServer !== undefined || params.pulseSource !== undefined || params.pulseSink !== undefined) {
      controls.setPulseRouting({ server: params.pulseServer, source: params.pulseSource, sink: params.pulseSink }, ctx);
    }
    // bd-25f291: registry drives every value-setting setter (backend/baseUrl/
    // model/azure*/voice/trans/speed/thresh/energy/reasoning/summary/chime).
    const appliedValueParams = applyRealtimeValueParams(params, controls, ctx, { applyLocalVadEnergy });
    // bd-4dd60f: remember exactly what was applied, so a restart replays the
    // same params rather than a re-derived guess.
    if (appliedValueParams.length) {
      const remembered = {};
      for (const name of appliedValueParams) remembered[name] = params[name];
      rememberRealtimeValues(remembered);
    }
    if (params.audio) {
      if (!REALTIME_AUDIO_MODES.has(params.audio)) throw new Error("Unsupported realtime audio mode");
      if (params.audio === "toggle") controls.toggleAudio(ctx);
      else controls.setAudio(params.audio === "on", ctx);
    }
    if (params.widget) {
      if (!REALTIME_WIDGET_MODES.has(params.widget)) throw new Error("Unsupported realtime widget mode");
      if (params.widget === "hide" || params.widget === "off") controls.hideStatus(ctx);
      else controls.showStatus(ctx);
    }
    const action = params.action || params.start || params.mode;
    const hasLifecycleAction = !!(action || params.stt || params.mic || params.listen);
    if (params.status && !hasLifecycleAction) {
      const full = params.status === "full";
      controls.showStatus(ctx);
      return { lines: full ? controls.diagnostics() : controls.statusLines(), snapshot: controls.snapshot() };
    }
    if (action === "status" || action === "doctor") {
      const full = action === "doctor" || params.status === "full";
      controls.showStatus(ctx);
      return { lines: full ? controls.diagnostics() : controls.statusLines(), snapshot: controls.snapshot() };
    }
    if (action === "probe" || params.probe) {
      const r = await controls.probe();
      const line = `probe: ${r.ok ? "OK" : "FAIL"} [${r.kind}] ${r.detail} \u00b7 ${r.url}`;
      controls.showStatus(ctx);
      return { lines: [line, ...controls.statusLines()], snapshot: controls.snapshot(), probe: r };
    }
    if (params.stt) {
      // bd-8e46eb: the k=v form stt=local-vad must route to the local capture +
      // batch-stt path (like the positional `/rt stt local-vad`), not silently
      // fall through to regular server-VAD stt.
      if (["local-vad-ptt", "local-vad-hold", "ptt-vad", "localvadptt"].includes(params.stt)) return startLocalVad(ctx, { hold: true });
      if (params.stt === "local-vad" || params.stt === "localvad" || params.stt === "local_vad") return startLocalVad(ctx);
      if (params.stt === "quickfile" || params.stt === "quick-file" || params.stt === "quickfile-draft") return startLocalVad(ctx, { quickfile: true });
      return startRealtime(ctx, { sttOnly: true, listenMode: params.stt === "ptt" ? "ptt" : "vad" });
    }
    if (params.mic || params.listen) {
      const result = await controls.listen(ctx, params.mic || params.listen);
      speechInputState.transition(SPEECH_INPUT_MODES.REALTIME);
      return result;
    }
    if (action) {
      if (action === "stop" || action === "off") {
        stopLocalVad({ flush: false });
        speechInputState.transition(SPEECH_INPUT_MODES.IDLE);
        return controls.disable(ctx, { restoreModel: true });
      }
      if (!REALTIME_START_MODES.has(action)) throw new Error(`Unsupported realtime start mode: ${action}`);
      const result = await startRealtime(ctx, { listenMode: action });
      if (params.status) {
        const full = params.status === "full";
        return { lines: full ? controls.diagnostics() : controls.statusLines(), snapshot: controls.snapshot(), result };
      }
      return result;
    }
    return controls.snapshot();
  }

  function envArgsToRealtimeParams(parsed) {
    const v = parsed.values || {};
    return {
      // bd-381522: value settings (baseUrl/backend/voice/trans/reasoning/speed/
      // thresh/energy/summary/chime/fork/model/azure*) map from the registry.
      ...buildRealtimeValueParams(v),
      action: v.action,
      start: v.start,
      mode: v.mode,
      server: v.server ?? v.pulse_server ?? v.pulseserver,
      source: v.source ?? v.pulse_source ?? v.pulsesource,
      sink: v.sink ?? v.pulse_sink ?? v.pulsesink,
      audio: v.audio,
      widget: v.widget,
      status: v.status,
      probe: v.probe,
      mic: v.mic,
      listen: v.listen,
      stt: v.stt,
      provider: v.provider,
      daemonUrl: v.daemon_url ?? v.daemonUrl,
    };
  }

  async function handleRtCommand(args, ctx) {
    let parsed;
    try { parsed = parseEnvStyleArgs(args || ""); }
    catch (e) { ctx.ui.notify(`Realtime argument parse error: ${e.message}`, "warning"); return; }
    if (Object.keys(parsed.values).length) {
      try {
        const result = await applyRealtimeParams(envArgsToRealtimeParams(parsed), ctx);
        if (result?.lines) ctx.ui.notify(result.lines.join("\n"), "info");
        else if (result?.effectiveUrl) ctx.ui.notify(`Realtime settings updated — ${result.directAzure ? "direct-azure" : "proxy"} ${result.model}: ${result.effectiveUrl}`, "info");
        else ctx.ui.notify("Realtime settings updated", "info");
      } catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    const tokens = parsed.positionals.map((t) => t.toLowerCase());
    const verb = tokens[0] || "start";
    const value = tokens[1] || "";
    const extra = tokens.slice(2);
    const singleValueVerbs = new Set([
      "start", "on", "stt", "status", "widget", "audio", "mic", "listen",
      "voice", "backend", "reasoning", "summary", "chime", "trans", "transcription", "speed", "thresh",
    ]);
    const noValueVerbs = new Set(["help", "usage", "?", "stop", "off", "doctor", "probe", "vad", "ptt", "nolisten"]);
    if (value && noValueVerbs.has(verb)) {
      ctx.ui.notify(`Unexpected realtime argument for /rt ${verb}: ${value}`, "warning");
      return;
    }
    if (extra.length && singleValueVerbs.has(verb)) {
      ctx.ui.notify(`Unexpected extra realtime argument(s) for /rt ${verb}: ${extra.join(" ")}`, "warning");
      return;
    }

    // Compatibility aliases from the original rough UX.
    if (["help", "usage", "?"].includes(verb)) { showRtUsage(ctx); return; }
    if (["vad", "ptt", "nolisten"].includes(verb)) return startRealtime(ctx, { listenMode: verb });
    if (verb === "stt" && ["stop", "off", "cancel"].includes(value)) {
      disarmSpeechIndicator();
      const hadLocalVad = stopLocalVad();
      await controls.disable(ctx, { restoreModel: true });
      ctx.ui.notify(hadLocalVad ? "local-vad stopped" : "Realtime STT stopped", "info");
      return;
    }
    if (verb === "stt" && (!value || ["start", "vad", "ptt"].includes(value))) {
      return startRealtime(ctx, { sttOnly: true, listenMode: value === "ptt" ? "ptt" : "vad" });
    }
    if (verb === "stt" && ["local-vad-ptt", "local-vad-hold", "ptt-vad"].includes(value)) { await startLocalVad(ctx, { hold: true }); return; }
    if (verb === "stt" && value === "local-vad") { await startLocalVad(ctx); return; }
    if (verb === "stt" && (value === "quickfile" || value === "quick-file")) { await startLocalVad(ctx, { quickfile: true }); return; }
    if (verb === "stt") { ctx.ui.notify("Unsupported realtime STT mode. Use /rt stt [vad|ptt|local-vad|local-vad-ptt|quickfile|stop].", "warning"); return; }

    if (verb === "start" || verb === "on") {
      const mode = value || "vad";
      if (!REALTIME_START_MODES.has(mode)) { ctx.ui.notify("Unsupported realtime start mode. Use /rt start [vad|ptt|nolisten].", "warning"); return; }
      return startRealtime(ctx, { listenMode: mode });
    }
    if (verb === "stop" || verb === "off") { disarmSpeechIndicator(); stopLocalVad(); speechInputState.transition(SPEECH_INPUT_MODES.IDLE); await controls.disable(ctx, { restoreModel: true }); ctx.ui.notify("Realtime off", "info"); return; }
    if (verb === "doctor") { const lines = controls.diagnostics(); if (localVad.active || localVad.lastError || localVad.lastTranscript) lines.push(localVadStatusLine()); ctx.ui.setWidget("realtime-status", lines.slice(0, 8), { placement: "belowEditor" }); ctx.ui.notify(lines.join("\n"), "info"); return; }
    if (verb === "probe") { const r = await controls.probe(); const line = `probe: ${r.ok ? "OK" : "FAIL"} [${r.kind}] ${r.detail} \u00b7 ${r.url}`; controls.showStatus(ctx); ctx.ui.notify(line, r.ok ? "info" : "warning"); return; }
    if (verb === "status") {
      const mode = value || "compact";
      if (!REALTIME_STATUS_MODES.has(mode)) { ctx.ui.notify("Unsupported realtime status mode. Use /rt status [compact|full].", "warning"); return; }
      const full = mode === "full";
      controls.showStatus(ctx);
      const lines = full ? controls.diagnostics() : controls.statusLines();
      ctx.ui.notify(full ? lines.join("\n") : lines[0], "info");
      return;
    }
    if (verb === "widget") {
      const mode = value || "show";
      if (!REALTIME_WIDGET_MODES.has(mode)) { ctx.ui.notify("Unsupported realtime widget mode. Use /rt widget [show|hide].", "warning"); return; }
      if (mode === "hide" || mode === "off") controls.hideStatus(ctx);
      else controls.showStatus(ctx);
      return;
    }
    if (verb === "audio") {
      const mode = value || "toggle";
      if (!REALTIME_AUDIO_MODES.has(mode)) { ctx.ui.notify("Unsupported realtime audio mode. Use /rt audio [on|off|toggle].", "warning"); return; }
      const snapshot = mode === "on" ? controls.setAudio(true, ctx)
        : mode === "off" ? controls.setAudio(false, ctx)
        : controls.toggleAudio(ctx);
      ctx.ui.notify(`Realtime audio ${snapshot.audioEnabled ? "ON" : "OFF"}`, "info");
      return;
    }
    if (verb === "mic") {
      const mode = value || "vad";
      if (!REALTIME_MIC_MODES.has(mode)) { ctx.ui.notify("Unsupported realtime mic mode. Use /rt mic [vad|ptt|off].", "warning"); return; }
      if (mode === "off" || mode === "stop" || mode === "cancel") { await controls.cancelMic(ctx); ctx.ui.notify("Realtime mic cancelled", "info"); return; }
      await controls.listen(ctx, mode);
      speechInputState.transition(SPEECH_INPUT_MODES.REALTIME);
      ctx.ui.notify(mode === "ptt" ? "PTT recording. Press Enter/Esc or /rt mic off." : "VAD listening. Speak; silence should transcribe.", "info");
      return;
    }
    if (verb === "listen") {
      const mode = value || "vad";
      if (!REALTIME_LISTEN_MODES.has(mode)) { ctx.ui.notify("Unsupported realtime listen mode. Use /rt listen [vad|ptt|continuous].", "warning"); return; }
      await controls.listen(ctx, mode);
      speechInputState.transition(SPEECH_INPUT_MODES.REALTIME);
      ctx.ui.notify(mode === "ptt" ? "PTT recording. Press Enter/Esc or /rt mic off." : "VAD listening. Speak; silence should transcribe.", "info");
      return;
    }
    if (verb === "voice") {
      if (!value) { ctx.ui.notify(`Realtime voice ${controls.snapshot().voice}. Options: ${controls.options().voices.join(", ")}`, "info"); return; }
      try { controls.setVoice(value, ctx); ctx.ui.notify(`Realtime voice ${value}`, "info"); }
      catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "trans" || verb === "transcription") {
      if (!value) { ctx.ui.notify(`Realtime transcription model ${controls.snapshot().transcriptionModel}. Use /rt trans <model>.`, "info"); return; }
      try { const snapshot = controls.setTranscriptionModel(value, ctx); ctx.ui.notify(`Realtime transcription model ${snapshot.transcriptionModel}`, "info"); }
      catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "speed") {
      if (!value) { ctx.ui.notify(`Realtime response speed ${controls.snapshot().speed}. Use /rt speed <0.25..1.5>.`, "info"); return; }
      try { const snapshot = controls.setSpeed(value, ctx); ctx.ui.notify(`Realtime response speed ${snapshot.speed}`, "info"); }
      catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "thresh") {
      if (!value) { ctx.ui.notify(`Realtime VAD threshold ${controls.snapshot().vadThreshold}. Use /rt thresh <0..1>. Raise it to reject ambient noise.`, "info"); return; }
      try { const snapshot = controls.setVadThreshold(value, ctx); ctx.ui.notify(`Realtime VAD threshold ${snapshot.vadThreshold}`, "info"); }
      catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "backend") {
      if (!value) { ctx.ui.notify(`Realtime audio backend ${controls.snapshot().audioBackend}. Options: ${controls.options().audioBackends.join(", ")}`, "info"); return; }
      try { controls.setAudioBackend(value, ctx); ctx.ui.notify(`Realtime audio backend ${value}`, "info"); }
      catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "reasoning") {
      if (!value) { ctx.ui.notify(`Realtime reasoning effort ${controls.snapshot().reasoningEffort}. Options: ${controls.options().reasoningEfforts.join(", ")}`, "info"); return; }
      try { controls.setReasoningEffort(value, ctx); ctx.ui.notify(`Realtime reasoning effort: ${value}`, "info"); }
      catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "commentary" || verb === "preamble" || verb === "preambles") {
      if (!value) { ctx.ui.notify(`Realtime commentary rendering ${controls.snapshot().commentaryMode}. Options: ${controls.options().commentaryModes.join(", ")} (gpt-realtime-2.x preambles).`, "info"); return; }
      try { controls.setCommentaryMode(value, ctx); ctx.ui.notify(`Realtime commentary rendering: ${controls.snapshot().commentaryMode}`, "info"); }
      catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "summary") {
      if (!value) { ctx.ui.notify(`Realtime summary context ${controls.snapshot().summaryContext ? "true" : "false"}. Use /rt summary [true|false].`, "info"); return; }
      try {
        const enabled = parseBooleanValue(value);
        controls.setSummaryContext(enabled, ctx);
        ctx.ui.notify(`Realtime summary context ${enabled ? "true" : "false"}`, "info");
      } catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "speak-replies" || verb === "speak_replies" || verb === "replies") {
      if (!value) { ctx.ui.notify(`Realtime speak-replies ${controls.snapshot().speakReplies ? "on" : "off"}. Use /rt speak-replies [on|off] to auto-speak the agent's replies aloud.`, "info"); return; }
      try {
        const enabled = parseBooleanValue(value);
        controls.setSpeakReplies(enabled, ctx);
        ctx.ui.notify(`Realtime speak-replies ${enabled ? "on" : "off"}`, "info");
      } catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "speak-thinking" || verb === "speak_thinking" || verb === "thinking") {
      if (!value) { ctx.ui.notify(`Realtime speak-thinking ${controls.snapshot().speakThinking ? "on" : "off"}. Use /rt speak-thinking [on|off] to also voice reasoning summaries.`, "info"); return; }
      try {
        const enabled = parseBooleanValue(value);
        controls.setSpeakThinking(enabled, ctx);
        ctx.ui.notify(`Realtime speak-thinking ${enabled ? "on" : "off"}`, "info");
      } catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }
    if (verb === "chime") {
      if (!value) { ctx.ui.notify(`Realtime VAD chimes ${controls.snapshot().chimeEnabled ? "true" : "false"}. Use /rt chime [true|false].`, "info"); return; }
      try {
        const enabled = parseBooleanValue(value);
        controls.setChime(enabled, ctx);
        ctx.ui.notify(`Realtime VAD chimes ${enabled ? "true" : "false"}`, "info");
      } catch (e) { ctx.ui.notify(e.message || String(e), "warning"); }
      return;
    }

    showRtUsage(ctx);
  }

  // Realtime is operator-controlled through /rt; it registers no agent tool.

  pi.registerCommand("rt-dev", {
    description: "Realtime dev helper: /rt-dev link [agent-utils checkout], /rt-dev reload [agent-utils checkout], /rt-dev status, /rt-dev unlink.",
    handler: async (args, ctx) => {
      const tokens = String(args || "").trim().split(/\s+/).filter(Boolean);
      const action = (tokens[0] || "status").toLowerCase();
      const source = tokens.slice(1).join(" ") || ctx.cwd;
      try {
        if (["help", "usage", "?"].includes(action)) {
          ctx.ui.notify("Usage: /rt-dev link [agent-utils checkout], /rt-dev reload [agent-utils checkout], /rt-dev status, /rt-dev unlink. Reload links optional local source, stops realtime, then calls Pi reload without restarting the process.", "info");
          return;
        }
        if (action === "link" || action === "on") {
          const result = installRealtimeDevLink(source);
          ctx.ui.notify(`Realtime dev link installed: ${result.linkDir} -> ${result.sourceRoot}. Run /reload-tools or /reload to load local source.`, "info");
          return;
        }
        if (action === "reload") {
          let linkResult = null;
          if (tokens.length > 1) linkResult = installRealtimeDevLink(source);
          if (typeof ctx.reload !== "function") throw new Error("This Pi runtime does not expose ctx.reload(). Use /reload manually after /rt-dev link.");
          await controls.disable(ctx, { restoreModel: true }).catch(() => {});
          ctx.ui.notify(linkResult
            ? `Realtime dev link installed from ${linkResult.sourceRoot}; reloading Pi extensions from local source...`
            : "Reloading Pi extensions for realtime dev without restarting the Pi process...", "info");
          await ctx.reload();
          return;
        }
        if (action === "unlink" || action === "off") {
          const result = removeRealtimeDevLink();
          ctx.ui.notify(result.existed ? `Realtime dev link removed: ${result.linkDir}. Run /reload-tools or /reload to return to package source.` : `Realtime dev link was not present: ${result.linkDir}`, "info");
          return;
        }
        if (action === "status") {
          const status = realtimeDevLinkStatus();
          ctx.ui.notify(status.linked ? `Realtime dev link active: ${status.linkDir} -> ${status.target || status.extension}` : `Realtime dev link inactive: ${status.linkDir}`, "info");
          return;
        }
        ctx.ui.notify("Unsupported /rt-dev action. Use link, status, unlink, or help.", "warning");
      } catch (e) {
        ctx.ui.notify(`Realtime dev link failed: ${e.message || String(e)}`, "error");
      }
    },
  });

  pi.registerCommand("rt", {
    description: "Realtime control. Usage: /rt start|stop|mic|listen|audio|stt|widget|status|doctor|voice|backend|reasoning ...",
    handler: handleRtCommand,
  });

  function rejectLegacyAliasArgs(name, args, ctx) {
    const suffix = String(args || "").trim();
    if (!suffix) return false;
    ctx.ui.notify(`Unexpected argument for ${name}: ${suffix}`, "warning");
    return true;
  }

  pi.registerCommand("rt-on", {
    description: "Enable realtime audio output.",
    handler: async (args, ctx) => {
      if (rejectLegacyAliasArgs("/rt-on", args, ctx)) return;
      return handleRtCommand("audio on", ctx);
    },
  });

  function applyLocalSttSettings(values, ctx, { restoring = false } = {}) {
    // The microphone (source=, server=), delivery (send=) and insert mode (insert=audio|transcription|both|auto)
    // are this session's own, never process.env; the rest are TUI /stt's environment settings.
    const { mic, send, insert, transcriptNotice, stt } = splitLocalVoiceValues(values, "/stt");
    if (!restoring) rejectSurfaceAuthKeys(stt, "/stt", { providerName: stt.provider || process.env.PI_STT_PROVIDER || readPersistedSttSettings().provider || "azure", audioProviders: audioBinding.providers });
    // The shared mapping (lib/stt-session-values.js): pi-daemon sessions keep the same updates
    // as their own overlay instead.
    const { updates, clear } = sttEnvUpdates(stt, { env: process.env, persisted: readPersistedSttSettings(), audioProviders: audioBinding.providers });
    for (const key of clear) delete process.env[key];
    Object.assign(process.env, updates);
    for (const [key, value] of Object.entries(mic)) {
      if (value) localVoice.mic[key] = value;
      else delete localVoice.mic[key];
    }
    if (send !== undefined) localVoice.send = send;
    if (insert !== undefined) localVoice.insert = insert || undefined;
    if (transcriptNotice !== undefined) localVoice.transcriptNotice = transcriptNotice;
    const persisted = readPersistedSttSettings();
    const cfg = parseLocalVadConfig(process.env, persisted);
    const model = resolveSttSettings(process.env, persisted).model ?? "daemon-default";
    const timeoutMs = resolveBatchSttTimeoutMs(process.env, persisted);
    const sttSelection = resolveSttSettings(process.env, persisted);
    ctx?.ui?.notify?.(`stt settings: provider=${sttSelection.providerName && sttSelection.providerName !== sttSelection.provider ? `${sttSelection.providerName}(${sttSelection.provider})` : sttSelection.provider} model=${model} timeout=${timeoutMs}ms ${describeLocalVadConfig(cfg)} shortcuts=${localSttShortcutsEnabled() ? "on" : "off"} ${localVoiceNote()}`, "info");
  }

  async function handleLocalSpeechCommand(args, ctx, { defaultHold = false, commandName = "/stt" } = {}) {
    const parsed = parseEnvStyleArgs(String(args || ""));
    let positionals = parsed.positionals.map((entry) => String(entry));
    // /stt ALIAS, /ptt ALIAS: a voice alias (settings.json agentUtils.voice.aliases) for this run.
    const first = String(positionals[0] ?? "").toLowerCase();
    let alias = null;
    if (first && !VOICE_WORDS.has(first) && Object.hasOwn(localAliases, first)) {
      alias = first;
      positionals = positionals.slice(1);
    }
    if (alias || Object.keys(parsed.values).length) {
      const verb = String(positionals[0] ?? "").toLowerCase();
      if (positionals.length > 1 || (verb && !["start", "on", "vad", "ptt", "hold", "follow"].includes(verb))) {
        ctx.ui.notify(`${commandName}: unexpected '${positionals[verb && ["start", "on", "vad", "ptt", "hold", "follow"].includes(verb) ? 1 : 0]}' with settings. ${localAliasesText()}`, "warning");
        return;
      }
      let plan;
      try {
        plan = planLocalVoice(parsed.values, { alias, aliasValues: alias ? localAliases[alias] : {}, surface: commandName });
        if (Object.keys(plan.kept).length) applyLocalSttSettings(plan.kept, ctx);
        setLocalVoiceOverlay(plan.overlay, ctx);
      } catch (error) { ctx.ui.notify(error?.message || String(error), "warning"); return; }
      if (Object.keys(plan.kept).length) rememberSttValues(plan.kept);
      const mode = plan.overlay?.mode ?? plan.mode;
      const hold = defaultHold || ["ptt", "hold"].includes(verb) || (verb !== "vad" && mode === "ptt");
      pttArmed = hold;
      if (alias || plan.overlay?.output) ctx.ui.notify(`${commandName}${alias ? ` ${alias}` : ""}: ${localVoiceNote()}`, "info");
      return startLocalVad(ctx, { hold, follow: verb === "follow" });
    }
    const value = positionals.join(" ").trim().toLowerCase();
    if (value === "aliases") { ctx.ui.notify(localAliasesText(), "info"); return; }
    if (value === "devices" || value === "sources") {
      // The Pulse sources this session's microphone settings reach.
      const mic = localMic();
      const env = { ...process.env, ...(mic.server ? { PULSE_SERVER: mic.server } : {}) };
      ctx.ui.notify(`${sourcesText(await defaultListSources({ env }), mic.source || null)}\nChoose one with ${commandName} source=NAME.`, "info");
      return;
    }
    if (["help", "usage", "?"].includes(value)) {
      const persisted = readPersistedSttSettings();
      ctx.ui.notify(`${commandName} [ALIAS] [start|vad|ptt|follow|stop|cancel|status|devices|aliases|key=value]. Local batch STT uses ${resolveBatchSttModel(process.env, persisted)} with shared agentUtils.stt settings for /stt and /ptt. source= (device=) and server= choose the Pulse microphone, send=steer|followup|interrupt how a turn reaches a busy agent (steer by default; agentUtils.voice.send); an ALIAS (agentUtils.voice.aliases) and sink=, pan=, tts= (the agent's speech) last until it stops.`, "info");
      return;
    }
    if (value === "status") {
      const persisted = readPersistedSttSettings();
      const cfg = parseLocalVadConfig(process.env, persisted);
      ctx.ui.notify(`${localVadStatusLine()} | configured model=${resolveBatchSttModel(process.env, persisted)} timeout=${resolveBatchSttTimeoutMs(process.env, persisted)}ms ${describeLocalVadConfig(cfg)} shortcuts=${localSttShortcutsEnabled() ? "on" : "off"} ${localVoiceNote()}`, "info");
      return;
    }
    if (["stop", "off"].includes(value)) {
      disarmSpeechIndicator();
      try { setLocalVoiceOverlay(null, ctx); } catch {}
      if (localVad.active && localVad.hold) {
        const ctrl = localVad.controller;
        stopLocalVad({ flush: false });
        await ctrl?.finalizeHeldToEditor?.().catch((e) => { localVad.lastError = e?.message || String(e); });
        ctx.ui.notify("PTT stopped — transcript preserved in the editor; nothing sent.", "info");
      } else {
        const had = stopLocalVad();
        await controls.disable(ctx, { restoreModel: true }).catch(() => {});
        ctx.ui.notify(had ? "local-vad stopped" : "Realtime STT stopped", "info");
      }
      return;
    }
    if (value === "cancel") {
      disarmSpeechIndicator();
      try { setLocalVoiceOverlay(null, ctx); } catch {}
      const ctrl = localVad.controller;
      const had = stopLocalVad({ flush: false });
      try { ctrl?.discardHeld?.(); } catch {}
      await batchSttRequests.cancel();
      ctx.ui.notify(had ? "local speech capture canceled" : "local speech capture was not running", "info");
      return;
    }
    // follow: the mic follows focus between pi-client's splits instead of staying where it began.
    if (value === "follow") {
      try { setLocalVoiceOverlay(null, ctx); } catch {}
      pttArmed = defaultHold;
      return startLocalVad(ctx, { hold: defaultHold, follow: true });
    }
    const holdAliases = ["ptt", "hold", "local-vad-ptt", "local-vad-hold", "ptt-vad"];
    const vadAliases = ["vad", "local-vad", "localvad", "local_vad"];
    const genericStart = !value || ["start", "on"].includes(value);
    const localVadStart = genericStart || holdAliases.includes(value) || (!defaultHold && vadAliases.includes(value));
    const hold = defaultHold || holdAliases.includes(value);
    if (!localVadStart) {
      ctx.ui.notify(`Unsupported ${commandName} mode. Use ${commandName} [vad|ptt|follow|stop|cancel|status]. Full Realtime is available only through /rt.`, "warning");
      return;
    }
    // /ptt (or /stt ptt) arms PTT: after a send, the indicator stays ready
    // for Ctrl-Space until /ptt stop. Continuous /stt is its own enabled mode.
    // A plain start replaces a previous run's own settings (an alias's, sink=, pan=).
    try { setLocalVoiceOverlay(null, ctx); } catch {}
    pttArmed = hold;
    return startLocalVad(ctx, { hold });
  }

  pi.registerCommand("stt", {
    description: "Speech transcription into the editor. /stt [ALIAS] provider=auto|azure|openai|daemon model=... daemon_url=helsinki language=en source=PULSE_SOURCE server=PULSE_SERVER send=steer|followup|interrupt sink= pan=. Shared by /ptt, choice freeform and cascade. /stt ptt holds until release; /stt devices lists microphones, /stt aliases the voice aliases.",
    handler: async (args, ctx) => handleLocalSpeechCommand(args, ctx, { defaultHold: false, commandName: "/stt" }),
  });

  pi.registerShortcut?.("ctrl+space", {
    description: "Toggle local PTT: start recording, then finish and send (editor only)",
    handler: async (ctx) => {
      if (speechSessionClosed || pttShortcutBusy || pttShortcutNonPress || !localSttShortcutsEnabled() || activeChoiceSessionId || blockingPromptDepth) return;
      if (localPttFinishing || (!localVad.active && batchSttRequests.size > 0)) return;
      // With no local voice mode on, the daemon's voice input takes the press when the focused
      // session has it (pi-client's voice-client.js sends /ptt talk there; bd-6ffaf9).
      if (!localVad.active && !session.connected && !session.connecting && !session.mic && !cascade.active && offerDaemonPtt(pi)) return;
      if (session.connected || session.connecting || session.mic || cascade.active || (localVad.active && !localVad.hold)) {
        ctx.ui.notify("Stop the active voice mode before starting PTT with Ctrl-Space.", "info");
        return;
      }
      pttShortcutBusy = true;
      try {
        if (localVad.active && localVad.hold) await finishLocalPtt(ctx);
        else await startLocalVad(ctx, { hold: true, shortcut: true });
      } finally { pttShortcutBusy = false; }
    },
  });

  pi.registerCommand("ptt", {
    description: "Local-VAD push-to-talk (Ctrl-Space toggles from the editor). VAD updates the draft; Ctrl-Space or Enter sends, Space types, Escape preserves, Ctrl-C cancels. /ptt stop disarms. /ptt ALIAS (agentUtils.voice.aliases) or source= server= send= sink= pan= as /stt.",
    handler: async (args, ctx) => handleLocalSpeechCommand(args, ctx, { defaultHold: true, commandName: "/ptt" }),
  });

  pi.registerCommand("cascade", {
    description: "Multi-agent voice group chat. /cascade start [provider=azure|openai|daemon daemon_url=helsinki playback=daemon|local n=N participants=a,b voice= model= base_url= tts_endpoint= speaker= lang= style= styledegree=], /cascade say <text>, /cascade stop|reset|status. STT inherits /stt settings; chat base_url is separate from speech routing.",
    handler: async (args, ctx) => {
      try {
        const raw = String(args || "").trim();
        const parsed = parseEnvStyleArgs(raw);
        const verb = (parsed.positionals[0] || (Object.keys(parsed.values).length ? "start" : "status")).toLowerCase();
        if (verb === "status") { ctx.ui.notify(cascadeStatusLine(), "info"); cascadeWidget(ctx); return; }
        if (verb === "start") {
          // The leading "start" positional is ignored by cascadeRosterFromArgs (it
          // only reads key=value), so the full arg string is safe to pass.
          ensureCascadeController(ctx, raw);
          ctx.ui.notify(`cascade roster: ${describeRoster(cascade.roster)}`, "info");
          if (cascade.roster.participants.length < 2) {
            ctx.ui.notify("cascade has only one participant; add peers with n=2 or participants=var,cedar.", "warning");
          }
          await startCascadeMic(ctx);
          return;
        }
        if (verb === "say") {
          const text = raw.replace(/^say\s*/i, "").trim();
          if (!cascade.controller) ensureCascadeController(ctx, "");
          if (!text) { ctx.ui.notify("Usage: /cascade say <text>", "warning"); return; }
          cascade.lastText = text; cascadePushTranscript("you", text); cascadeWidget(ctx);
          try { await cascade.controller.handleHumanUtterance(text); }
          catch (e) { ctx.ui.notify(`cascade say failed: ${e.message}`, "error"); }
          finally { cascade.speaking = null; cascadeWidget(ctx); }
          return;
        }
        if (verb === "stop") { const was = stopCascade(); await cascade.controller?.cancel?.(); ctx.ui.notify(was ? "cascade stopped." : "cascade speech stopped; mic was not listening.", "info"); cascadeWidget(ctx); return; }
        if (verb === "reset") { cascade.controller?.reset(); cascade.transcript = []; ctx.ui.notify("cascade conversation reset.", "info"); cascadeWidget(ctx); return; }
        ctx.ui.notify("Unsupported /cascade verb. Use start, say, stop, reset, or status.", "warning");
      } catch (e) {
        ctx.ui.notify(`/cascade failed: ${e.message || String(e)}`, "error");
      }
    },
  });

  pi.registerCommand("rt-stt", {
    description: "Compatibility alias for local /stt (full Realtime STT now requires explicit /rt stt ...).",
    handler: async (args, ctx) => handleLocalSpeechCommand(args, ctx, { defaultHold: false, commandName: "/rt-stt" }),
  });

  pi.registerCommand("rt-off", {
    description: "Exit realtime: stop mic, disable audio, restore previous Pi model.",
    handler: async (args, ctx) => {
      if (rejectLegacyAliasArgs("/rt-off", args, ctx)) return;
      return handleRtCommand("stop", ctx);
    },
  });

  pi.registerCommand("rt-devices", {
    description: "List CoreAudio devices (macOS) for PI_RT_INPUT_DEVICE / PI_RT_OUTPUT_DEVICE.",
    handler: async (args, ctx) => {
      if (rejectLegacyAliasArgs("/rt-devices", args, ctx)) return;
      try {
        const av = spawnSync("ffmpeg", ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], { encoding: "utf8", timeout: 5000 });
        const at = spawnSync("sh", ["-lc", "ffmpeg -hide_banner -nostats -loglevel info -f lavfi -i 'anullsrc=r=24000:cl=mono' -t 0.05 -f audiotoolbox -list_devices true - 2>&1 || true"], { encoding: "utf8", timeout: 5000 });
        const out = [
          "# AVFoundation input (PI_RT_INPUT_DEVICE)",
          (av.stderr || av.stdout || "").trim(),
          "",
          "# AudioToolbox output (PI_RT_OUTPUT_DEVICE, with PI_RT_AUDIO_BACKEND=audiotoolbox)",
          (at.stdout || "").trim(),
        ].join("\n");
        ctx.ui.notify(out, "info");
      } catch (e) {
        ctx.ui.notify(`device list failed: ${e.message}`, "error");
      }
    },
  });

  pi.registerCommand("rt-audio", {
    description: "Toggle realtime audio output. Usage: /rt-audio [on|off|toggle]",
    handler: async (args, ctx) => handleRtCommand(`audio ${String(args || "").trim()}`, ctx),
  });

  pi.registerCommand("rt-reasoning", {
    description: "Set realtime reasoning effort: off|minimal|low|medium|high",
    handler: async (args, ctx) => handleRtCommand(`reasoning ${String(args || "").trim()}`, ctx),
  });

  pi.registerCommand("rt-listen", {
    description: "Start mic capture. Usage: /rt-listen [ptt|vad|continuous]. Stop with /rt-stop; discard with /rt-cancel.",
    handler: async (args, ctx) => {
      const suffix = String(args || "").trim() || "ptt";
      return handleRtCommand(`mic ${suffix === "continuous" ? "vad" : suffix}`, ctx);
    },
  });

  pi.registerCommand("rt-stop", {
    description: "Stop mic; if recording PTT, commit audio for transcription. If no mic, close WebSocket.",
    handler: async (args, ctx) => {
      if (rejectLegacyAliasArgs("/rt-stop", args, ctx)) return;
      if (session.mic) {
        await controls.stopMic(ctx, { commit: true });
        ctx.ui.notify("Realtime mic stopped", "info");
      } else {
        config.autoReconnect = false;
        config.desiredListenMode = null;
        session.clearReconnectTimer();
        await session.close(true);
      }
      session.updateStatus(ctx);
    },
  });

  pi.registerCommand("rt-cancel", {
    description: "Stop realtime mic without committing audio.",
    handler: async (args, ctx) => {
      if (rejectLegacyAliasArgs("/rt-cancel", args, ctx)) return;
      return handleRtCommand("mic off", ctx);
    },
  });

  pi.registerCommand("rt-play", {
    description: "Replay cached realtime audio. Usage: /rt-play [latest|rt-N]",
    handler: async (args, ctx) => {
      const id = String(args || "latest").trim() || "latest";
      try {
        const clip = await session.replayAudioClip(id);
        ctx.ui.notify(`Replayed ${clip.id} (${formatDurationMs(clip.durationMs)})`, "info");
      } catch (e) {
        ctx.ui.notify(e.message || String(e), "warning");
      }
    },
  });

  pi.registerCommand("rt-status", {
    description: "Show realtime status and settings. Usage: /rt-status [full]",
    handler: async (args, ctx) => handleRtCommand(`status ${String(args || "").trim()}`, ctx),
  });

  pi.registerCommand("rt-doctor", {
    description: "Show realtime provider/audio diagnostics and troubleshooting hints.",
    handler: async (args, ctx) => {
      if (rejectLegacyAliasArgs("/rt-doctor", args, ctx)) return;
      return handleRtCommand("doctor", ctx);
    },
  });

  pi.registerCommand("rt-hide-status", {
    description: "Hide the realtime status widget.",
    handler: async (args, ctx) => {
      if (rejectLegacyAliasArgs("/rt-hide-status", args, ctx)) return;
      return handleRtCommand("widget hide", ctx);
    },
  });
}
