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

/**
 * `values` with the named voice's own settings under them, so what was typed beside the name wins. The session's speed
 * stays unless the voice has one: it is the listener's.
 */
export function withNamedVoice(values, voice) {
  const { voice: _, ...typed } = values;
  const held = { provider: voice.provider, voice: voice["provider-voice"] ?? voice.voice, style: voice.style ?? "none", role: voice.role ?? "none" };
  if (voice.provider === "azure") held.embedding = voice.embedding ?? "none";
  else { held.model = voice.model ?? "none"; held.instructions = voice.instructions ?? "none"; }
  for (const key of ["lang", "speed", "pitch", "volume", "styledegree"]) if (voice[key] !== undefined) held[key] = voice[key];
  return { ...held, ...typed };
}

/**
 * Where the named voice is, for a configuration that already has its provider. A server of its own is sent the key
 * that its `api-key-env` names, or none at all (`false`): never the usual one.
 */
export function namedConnection(voice, env = process.env) {
  if (!voice.endpoint) return {};
  const name = voice["api-key-env"];
  if (name && !env[name]) throw new Error(`the voice ${voice.name} needs its key in ${name}`);
  // Azure without a key either signs in through Entra or says what is missing.
  return { endpoint: voice.endpoint, apiKey: name ? env[name] : voice.provider === "azure" ? null : false, providerName: undefined };
}
