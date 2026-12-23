// A voice by one word: `/tts voice=reverb`. The words are the `tts` command's (~/.config/tts/voices.yaml), and
// `tts voices --json` is asked for them, so the shell and Pi can't disagree and nobody else reads the file.
import { execFileSync } from "node:child_process";

const WORD = /^[a-z0-9][a-z0-9_-]*$/;

function listed(env) {
  try {
    const out = execFileSync("tts", ["voices", "--json"], { env, timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(out).voices;
  } catch { return undefined; } // no `tts`, or one from before named voices
}

/** The voice that `word` names, or undefined. Only a small-letter word can be a name, so any other costs nothing. */
export function namedVoice(word, { env = process.env, list = listed } = {}) {
  word = String(word ?? "").trim();
  if (!WORD.test(word) || ["none", "null", "unset"].includes(word)) return undefined;
  return list(env)?.find((voice) => voice.name === word);
}

/** What a voice brings beside its service, each with the ways `/tts` spells it. */
const DELIVERY = {
  speed: ["speed"], lang: ["lang"], pitch: ["pitch"], volume: ["volume"], role: ["role"], style: ["style"],
  styleDegree: ["styledegree", "style_degree"], embedding: ["embedding", "speaker", "speakerprofileid", "speaker_profile_id"],
};

/**
 * `values` with the named voice's own settings under them, so what was typed beside the name wins. The speed of
 * `session` stays unless the voice has one, on another service too: it is the listener's.
 */
export function withNamedVoice(values, voice, session = {}) {
  const { voice: _, ...typed } = values;
  const held = { provider: voice.provider, voice: voice["provider-voice"] ?? voice.voice, style: voice.style ?? "none", styledegree: voice.styledegree ?? "none", role: voice.role ?? "none" };
  if (voice.provider === "azure") held.embedding = voice.embedding ?? "none";
  else { held.model = voice.model ?? "none"; held.instructions = voice.instructions ?? "none"; }
  for (const key of ["lang", "speed", "pitch", "volume"]) {
    const value = voice[key] ?? (key === "speed" || voice.provider === "azure" ? session[key] : undefined);
    if (value != null) held[key] = value;
  }
  for (const spellings of Object.values(DELIVERY)) if (spellings.some((key) => Object.hasOwn(typed, key))) delete held[spellings[0]];
  return { ...held, ...typed };
}

/** How the session speaks by its own settings: all of `config`'s, or those that `typed` has. */
export function ownDelivery(config, typed) {
  const fields = Object.keys(DELIVERY).filter((field) => !typed || DELIVERY[field].some((key) => Object.hasOwn(typed, key)));
  return Object.fromEntries(fields.map((field) => [field, config[field]]));
}

/** `config` as it was before a named voice brought its own speed, language and so on. */
export function leaveNamedVoice({ beforeVoice, ...config }) {
  return { ...config, ...beforeVoice };
}

/**
 * Where the named voice is, for a configuration that already has its provider. A server of its own is sent the key
 * that its `api-key-env` names, or none at all (`false`): never the usual one.
 */
export function namedConnection(voice, env = process.env) {
  // An OpenAI-style server gets none of the session's own: Reverb refuses instructions, and an embedding is Azure's.
  const delivery = voice.provider === "azure" ? {} : { lang: undefined, pitch: undefined, volume: undefined, embedding: null };
  if (!voice.endpoint) return delivery;
  const name = voice["api-key-env"];
  if (name && !env[name]) throw new Error(`the voice ${voice.name} needs its key in ${name}`);
  // Azure without a key either signs in through Entra or says what is missing.
  return { ...delivery, endpoint: voice.endpoint, apiKey: name ? env[name] : voice.provider === "azure" ? null : false, providerName: undefined };
}
