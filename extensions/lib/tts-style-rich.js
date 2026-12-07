// Rich style=auto: each spoken line's delivery decided per segment by `ssml --tag` (tools'
// ssml-cli 0.3+, global.audio.tts.ssml_tag): the line is split into sentences, and a classifier
// picks each one's express-as style and degree, rate, pitch, volume, pause after and stressed
// word from closed sets. It never edits the text or the voice.
//
// Two runs of the installed `ssml`, the line on stdin:
//   1. `--tag --print-plan`: the plan as JSON; exit 1 if any classifier batch failed.
//   2. `--plan - --fragment`: the plan rendered offline into `<lang>` elements only, with the
//      caller's speed, pitch and volume inside each segment's prosody.
// The fragment then goes inside the plugin's own <voice> and embedding (tts.js
// buildAzureSpeechSsml `fragment`, which admits only delivery elements), so the voice comes from
// the agent's settings alone (Harry's rule: never override a voice through SSML).
//
// Until the installed ssml has --tag (an older ssml, or none), and whenever tagging fails, the
// resolver falls back to one style per line (tts-style-auto.js): graceful during rollout.

import { spawn as nodeSpawn } from "node:child_process";

export const DEFAULT_SSML_COMMAND = "ssml";
export const DEFAULT_RICH_TIMEOUT_MS = 6000;
/** ssml's own models; any other voice is an Azure neural voice (`--model azure`). */
const SSML_MODELS = new Set(["MAI-Voice-2.1-Flash", "MAI-Voice-2.1", "MAI-Voice-2", "MAI-Voice-2-Flash"]);
const DEFAULT_SSML_MODEL = "MAI-Voice-2.1-Flash";
const PROBE_RETRY_MS = 5 * 60_000;
const CACHE_LIMIT = 64;
const MAX_TEXT = 4000;
const MAX_STDOUT = 4 << 20;
const MAX_STDERR = 16 << 10;
/** Characters XML 1.0 forbids (ssml refuses them): C0 controls but tab, newline and return; U+FFFE/F. */
const ILLEGAL_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;
/** ANSI escape sequences, as tool output narrated aloud may carry. */
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

/** The line as ssml can tag it: no ANSI sequences or characters XML forbids. */
export function taggableText(text) {
  return String(text ?? "").replace(ANSI, "").replace(ILLEGAL_XML, " ").trim().slice(0, MAX_TEXT);
}

/** An error that says whether to fall back to one style per line (`fallback`) or speak plainly. */
export class RichTagError extends Error {
  constructor(message, { fallback = true, code } = {}) {
    super(message);
    this.fallback = fallback;
    this.code = code;
  }
}

/**
 * ssml's arguments for a speech configuration: the voice the plugin will speak with (so the
 * voice's own styles are offered), its language, speed, pitch and volume. Undefined when there
 * is no voice to name.
 */
export function ssmlSpeechArgs(config = {}) {
  const voice = String(config.voice || config.model || "").trim();
  if (!voice) return undefined;
  let model;
  if (voice.includes(":")) {
    const suffix = voice.slice(voice.lastIndexOf(":") + 1);
    model = SSML_MODELS.has(suffix) ? suffix : DEFAULT_SSML_MODEL;
  } else if (voice.startsWith("MAI-")) model = SSML_MODELS.has(voice) ? voice : DEFAULT_SSML_MODEL;
  else model = "azure";
  const args = ["--voice", voice, "--model", model];
  const lang = String(config.lang || "").trim();
  if (lang) args.push("--lang", lang);
  const speed = Number(config.speed);
  if (config.speed != null && Number.isFinite(speed) && speed > 0) args.push("--speed", String(speed));
  const pitch = Number(config.pitch);
  if (config.pitch != null && Number.isFinite(pitch)) args.push("--pitch", String(pitch));
  const volume = Number(config.volume);
  if (config.volume != null && Number.isFinite(volume)) args.push("--volume", String(volume));
  return args;
}

/** ssml's style scopes (0.4+): one style for the whole line (its default), per paragraph, per sentence. */
export const STYLE_SCOPES = ["text", "paragraph", "sentence"];

/**
 * A segment's style as ssml renders it: its own, else the plan's (0.4+ puts a line-wide style
 * there); "none" opts out. Undefined for plain delivery.
 */
export function segmentStyle(plan, segment) {
  const own = typeof segment?.style === "string" && segment.style ? segment.style : undefined;
  const style = own ?? (typeof plan?.style === "string" && plan.style ? plan.style : undefined);
  if (!style || style === "none") return undefined;
  const degree = own ? segment.degree : segment?.degree ?? plan?.degree;
  return { style, degree: Number.isFinite(Number(degree)) && degree != null ? Number(degree) : 1 };
}

/** What a plan did, for status lines: segments, the styles used, pauses and stressed words. */
export function summarizePlan(plan) {
  const segments = Array.isArray(plan?.segments) ? plan.segments : [];
  const styles = [...new Set(segments.map((segment) => segmentStyle(plan, segment)?.style).filter(Boolean))];
  return {
    segments: segments.length,
    styles,
    pauses: segments.filter((segment) => Number(segment?.pause_ms) > 0).length,
    emphasis: segments.reduce((count, segment) => count + (Array.isArray(segment?.emphasis) ? segment.emphasis.length : 0), 0),
    prosody: segments.filter((segment) => ["rate", "pitch"].some((key) => Number(segment?.[key]) !== 0 && segment?.[key] != null) || (segment?.volume != null && Number(segment.volume) !== 100)).length,
  };
}

/** One run of `command args` with `input` on stdin, within `signal`. */
function runCommand(spawnImpl, command, args, input, { env, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnImpl(command, args, { env, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { reject(error); return; }
    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", abort);
      fn(value);
    };
    const abort = () => {
      try { child.kill("SIGKILL"); } catch {}
      finish(reject, new RichTagError("aborted", { fallback: false, code: "aborted" }));
    };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener?.("abort", abort, { once: true });
    child.on("error", (error) => finish(reject, error));
    child.stdout.on("data", (chunk) => {
      outBytes += chunk.length;
      if (outBytes > MAX_STDOUT) { try { child.kill("SIGKILL"); } catch {} finish(reject, new RichTagError("ssml wrote too much")); return; }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk) => { if (errBytes < MAX_STDERR) { err.push(chunk); errBytes += chunk.length; } });
    child.on("close", (code) => finish(resolve, { code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/**
 * The rich tagger. `tag(text, config, { signal })` resolves `{ fragment, plan, summary, ms }` or
 * rejects with a RichTagError; `availability()` is whether the installed ssml can tag ("ok", or
 * why not), probed once and again every 5 minutes while it cannot (a `cltv switch` brings it).
 * `env` is ssml's environment, or a function (maybe async) giving it for each run: a pi-daemon
 * session's variables, where its classifier's keys are (the worker's own has none).
 */
export function createRichTagger({
  command = DEFAULT_SSML_COMMAND,
  env = process.env,
  timeoutMs = DEFAULT_RICH_TIMEOUT_MS,
  // --style-scope (ssml 0.4+); unset keeps ssml's own default (one style for the whole line).
  styleScope,
  spawnImpl = nodeSpawn,
  now = Date.now,
} = {}) {
  let probe;
  let probedAt = 0;
  let state = "unprobed";
  // Whether the installed ssml takes --style-scope (0.4+); an older one would refuse it (exit 2).
  let scopes = false;
  const cache = new Map();
  const environment = async () => {
    if (typeof env !== "function") return env;
    try { return (await env()) ?? process.env; } catch { return process.env; }
  };

  async function availability() {
    if (state === "ok") return state;
    if (probe) return probe;
    if (state !== "unprobed" && now() - probedAt < PROBE_RETRY_MS) return state;
    probe = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const { code, stdout } = await runCommand(spawnImpl, command, ["--help"], "", { env: await environment(), signal: controller.signal });
        if (code !== 0) state = `${command} --help failed`;
        else if (!["--tag", "--print-plan", "--fragment", "--plan"].every((flag) => stdout.includes(flag))) state = `${command} has no --tag yet (tools ssml-cli 0.3+)`;
        else { state = "ok"; scopes = stdout.includes("--style-scope"); }
      } catch (error) {
        state = error?.code === "ENOENT" ? `${command} is not installed` : `${command} --help failed (${String(error?.message || error).slice(0, 120)})`;
      } finally {
        clearTimeout(timer);
        probedAt = now();
        probe = undefined;
      }
      return state;
    })();
    return probe;
  }

  async function tag(text, config = {}, { signal } = {}) {
    const body = taggableText(text);
    if (!body) throw new RichTagError("nothing to tag");
    const speech = ssmlSpeechArgs(config);
    if (!speech) throw new RichTagError("no voice to tag for");
    const ready = await availability();
    if (ready !== "ok") throw new RichTagError(ready, { code: "unavailable" });
    const scope = scopes && STYLE_SCOPES.includes(styleScope) ? ["--style-scope", styleScope] : [];
    const key = JSON.stringify([speech, scope, body]);
    const cached = cache.get(key);
    if (cached) { cache.delete(key); cache.set(key, cached); return { ...cached, cached: true }; }
    const started = now();
    const childEnv = await environment();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener?.("abort", abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
      const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
      const tagged = await runCommand(spawnImpl, command, [...speech, "--tag", ...scope, "--print-plan", "--classifier-timeout", String(seconds)], body, { env: childEnv, signal: controller.signal });
      if (tagged.code !== 0) throw new RichTagError(`ssml --tag failed (${tagged.stderr.trim().split("\n").at(-1)?.replace(/^ssml:\s*/, "").slice(0, 200) || `exit ${tagged.code}`})`);
      let plan;
      try { plan = JSON.parse(tagged.stdout); } catch { throw new RichTagError("ssml --tag printed no plan"); }
      const rendered = await runCommand(spawnImpl, command, [...speech, "--plan", "-", "--fragment"], JSON.stringify(plan), { env: childEnv, signal: controller.signal });
      if (rendered.code !== 0) throw new RichTagError(`ssml --plan failed (${rendered.stderr.trim().split("\n").at(-1)?.replace(/^ssml:\s*/, "").slice(0, 200) || `exit ${rendered.code}`})`);
      const fragment = rendered.stdout.trim();
      if (!fragment.startsWith("<lang")) throw new RichTagError("ssml --fragment printed no <lang> elements");
      const result = { fragment, plan, summary: summarizePlan(plan), ms: now() - started };
      cache.set(key, result);
      while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      return result;
    } catch (error) {
      if (signal?.aborted) throw new RichTagError("aborted", { fallback: false, code: "aborted" });
      // A slow tagger: speak plainly now rather than wait for the one-style classifier too.
      if (timedOut) throw new RichTagError(`ssml --tag timed out after ${timeoutMs} ms`, { fallback: false, code: "timeout" });
      if (error instanceof RichTagError) throw error;
      if (error?.code === "ENOENT") { state = `${command} is not installed`; probedAt = now(); }
      throw new RichTagError(`ssml failed (${String(error?.message || error).slice(0, 200)})`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
    }
  }

  return { tag, availability, state: () => state, command, timeoutMs };
}
