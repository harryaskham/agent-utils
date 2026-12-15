// Spoken-text preprocessing: a command rewrites what a line says before its delivery is decided
// (style=auto, ssml --tag) and before any provider synthesizes it. It runs after narration's
// model has written its line, at the top of the speech controller's speak(), so TUI Pi and
// pi-daemon, /tts and /narrate share it.
//
// `agentUtils.tts.preprocessor.command` (PI_TTS_PREPROCESSOR_COMMAND) runs through `sh -c`, with
// the line on stdin; its stdout is what is said. tools' `speech` turns URLs, commit hashes, IDs,
// paths and long numbers into words ("https://github.com/harryaskham/merlin/pull/25" becomes
// "merlin PR 25"), and pipes may follow it (`speech | sed …`). Whenever the command is missing,
// fails, times out or prints nothing, the line is said as it came.

import { spawn as nodeSpawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 1500;
const MAX_TEXT = 20_000;
const MAX_OUTPUT = 64 << 10;

/** `agentUtils.tts.preprocessor` and its environment overrides: `{ command, timeoutMs }`. */
export function resolvePreprocessorSettings(value, env = process.env) {
  const raw = typeof value === "string" ? { command: value } : value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const fromEnv = env.PI_TTS_PREPROCESSOR_COMMAND;
  const command = String(fromEnv ?? (raw.enabled === false ? "" : raw.command ?? "")).trim();
  const timeout = Number(env.PI_TTS_PREPROCESSOR_TIMEOUT_MS ?? raw.timeoutMs);
  return {
    command,
    timeoutMs: Number.isFinite(timeout) && timeout >= 100 && timeout <= 10_000 ? timeout : DEFAULT_TIMEOUT_MS,
  };
}

/** One run of `sh -c command` with `input` on stdin: `{ code, stdout, stderr }`, or a rejection. */
function runCommand(spawnImpl, command, input, { env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnImpl("sh", ["-c", command], { env, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { reject(error); return; }
    const out = [];
    const err = [];
    let bytes = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abort);
      fn(value);
    };
    const kill = () => { try { child.kill("SIGKILL"); } catch {} };
    const abort = () => { kill(); finish(reject, Object.assign(new Error("aborted"), { code: "aborted" })); };
    const timer = setTimeout(() => { kill(); finish(reject, new Error(`timed out after ${timeoutMs} ms`)); }, timeoutMs);
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener?.("abort", abort, { once: true });
    child.on("error", (error) => finish(reject, error));
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) { kill(); finish(reject, new Error("wrote too much")); return; }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk) => { if (err.length < 16) err.push(chunk); });
    child.on("close", (code) => finish(resolve, { code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/**
 * The preprocessor for one speech controller. `preprocess(text, { signal })` resolves the text to
 * say and never rejects: the line as it came whenever the command cannot rewrite it. `describe()`
 * is a status phrase. `env` is the command's environment, or a function (maybe async) giving it
 * for each run (a pi-daemon session's variables).
 */
export function createSpeechPreprocessor({
  settings = resolvePreprocessorSettings(),
  env = process.env,
  onIssue = () => {},
  spawnImpl = nodeSpawn,
} = {}) {
  const issued = new Set();
  let last = null;
  const name = settings.command.split(/\s+/)[0];

  async function preprocess(text, { signal } = {}) {
    const original = String(text ?? "");
    if (!settings.command || !original.trim()) return original;
    const started = Date.now();
    try {
      const childEnv = typeof env === "function" ? (await env()) ?? process.env : env;
      const { code, stdout, stderr } = await runCommand(spawnImpl, settings.command, original.slice(0, MAX_TEXT), { env: childEnv, timeoutMs: settings.timeoutMs, signal });
      // 127: not on PATH yet (rolling out). Status says so; no warning.
      if (code === 127) throw Object.assign(new Error(`${name} is not on PATH`), { quiet: true });
      if (code !== 0) throw new Error(`exit ${code}${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1).slice(0, 160)}` : ""}`);
      const said = stdout.trim();
      if (!said) throw new Error("it printed nothing");
      last = { ok: true, changed: said !== original.trim(), ms: Date.now() - started };
      return said;
    } catch (error) {
      if (error?.code === "aborted" || signal?.aborted) return original;
      const reason = error?.code === "ENOENT" ? "sh is not on PATH" : error?.message || String(error);
      last = { ok: false, reason };
      if (!error?.quiet && !issued.has(reason)) {
        issued.add(reason);
        try { onIssue(`preprocessor ${name} failed (${reason.slice(0, 200)}); speaking lines as they came`); } catch {}
      }
      return original;
    }
  }

  return {
    preprocess,
    settings,
    describe() {
      if (!settings.command) return "off";
      if (!last) return name;
      return last.ok ? `${name} (${last.changed ? "rewrote" : "kept"} the last line, ${last.ms} ms)` : `${name} (failing: ${last.reason.slice(0, 80)}; lines said as they came)`;
    },
  };
}

/** `/tts preview TEXT`: what preprocessor.command made of a line. */
export function previewText(preprocessor, original, said) {
  if (!preprocessor?.settings?.command) return `preprocessor: off (agentUtils.tts.preprocessor.command); said as typed:\n${original}`;
  const state = preprocessor.describe();
  return said === original ? `preprocessor: ${state}; said as typed:\n${original}` : `preprocessor: ${state}; said as:\n${said}`;
}
