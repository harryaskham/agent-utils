// Durable adaptor: voice input run by pi-daemon (bd-6ffaf9). /call holds a voice call with the
// agent, /stt dictates and /ptt is push-to-talk; the agent gets end_call. The daemon records
// each session's microphone (its own device= and server=), transcribes and submits the speech;
// clients follow the call's document (voice-client.js shows it with the TUI's speech chip).
//
// List this file in a pi-daemon profile's `extensions:`, beside tts.mjs (whose speech mutes the
// microphone while it plays). The behaviour lives in ../lib/durable-voice.js over the libraries
// TUI /stt uses. Settings: settings.json `agentUtils.stt`, then the worker's environment
// (PI_STT_*, PI_RT_LOCAL_VAD_*, PULSE_SOURCE, PULSE_SERVER, PI_RT_RECORD_CMD), then each
// session's /call key=value. Voice aliases come from settings.json `agentUtils.voice.aliases` (or
// the older `agentUtils.call.aliases`): `/call bt`, `/stt bt`, `/ptt bt`, whose settings, sink=
// and pan= included, last until they stop. `agentUtils.voice.send` (steer by default) is how a
// turn reaches a busy agent: steer, followup or interrupt. Needs pi-daemon 1.10
// or later (module commands with the Durable harness; sessions with live background tasks resume
// at startup).
import { readFileSync } from "node:fs";
import { createAudioProviders } from "../lib/audio-providers.js";
import { readPersistedSttSettings } from "../lib/realtime-settings.js";
import { agentSettingsPath, readAgentSettings } from "../pi-graphics/agent-io.js";
import { createVoiceCommands, createVoiceTask, createVoiceTools } from "../lib/durable-voice.js";
import { durableAudioStream } from "../lib/durable-audio-stream.js";
import { audioModelsFromSettings } from "../lib/voice-audio-input.js";
import { aliasesFromSettings, voiceInsertFromSettings, voiceSendFromSettings, voiceTranscriptNoticeFromSettings } from "../lib/voice-settings.js";

function readSlice(read) {
  try { return read(); } catch { return {}; }
}

/** settings.json `agentUtils` (voice aliases and delivery), read once at load. */
function readAgentUtils() {
  try { return readAgentSettings(agentSettingsPath())?.agentUtils ?? {}; } catch { return {}; }
}
const agentUtils = readAgentUtils();

/** Absolute Pulse binaries the Nix package records next to this module (pacat records too). */
function packagedExecutables() {
  try {
    const value = JSON.parse(readFileSync(new URL("./runtime-paths.json", import.meta.url), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, path]) => typeof path === "string" && path.startsWith("/")))
      : {};
  } catch { return {}; }
}

const video = durableAudioStream({ video: true, executables: packagedExecutables(), audioModels: audioModelsFromSettings(agentUtils) });
const stream = durableAudioStream({ executables: packagedExecutables(), audioModels: audioModelsFromSettings(agentUtils) });
const task = createVoiceTask({
  env: process.env,
  persisted: readSlice(readPersistedSttSettings),
  audioProviders: createAudioProviders({}),
  executables: packagedExecutables(),
  aliases: aliasesFromSettings(agentUtils),
  callDefaults: agentUtils.call,
  speechDefaults: agentUtils.tts,
  send: voiceSendFromSettings(agentUtils, process.env),
  insert: voiceInsertFromSettings(agentUtils, process.env),
  transcriptNotice: voiceTranscriptNoticeFromSettings(agentUtils, process.env),
  audioModels: audioModelsFromSettings(agentUtils, process.env),
});

// The call task, and the agent's end_call.
export const extension = { name: "agent-utils-voice", tasks: [task, stream.task, video.task], hooks: [stream.hook, video.hook], tools: createVoiceTools({ task }) };

// /call, /stt and /ptt.
export const commands = { ...createVoiceCommands({ task }), audio: stream.command, video: video.command };
