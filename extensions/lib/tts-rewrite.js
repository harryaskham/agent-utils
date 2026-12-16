// Rewrite profiles: what a spoken line says, rewritten by a shell pipe before its delivery is
// decided (style=auto, ssml --tag) and before any provider synthesizes it. It runs after
// narration's model has written its line, at the top of the speech controller's speak(), so TUI
// Pi and pi-daemon, /tts and /narrate share it. Prefixes and suffixes are added after it.
//
// `agentUtils.tts.rewrite` names the profiles, each a command run through `sh -c` with the line
// on stdin; its stdout is what is said:
//
//   "rewrite": {
//     "profile": "tts-friendly",
//     "profiles": {
//       "summary": { "command": "pi -p … 'Message:' | speech", "timeoutMs": 15000 },
//       "prefix": "{ printf '%s: ' \"$PI_TTS_SESSION_NAME\"; speech; }"
//     }
//   }
//
// `off` (nothing) and `tts-friendly` (tools' `speech`: URLs, hashes, IDs, paths and units said as
// words) are built in. A session picks its own (`/tts rewrite=summary`, ag's switchboard), else
// it follows `profile` (PI_TTS_REWRITE). The command also gets PI_TTS_REWRITE (the profile),
// PI_TTS_KIND (tts or narrate) and PI_TTS_SESSION_NAME. Whenever it is missing, fails, times out
// or prints nothing, the line is said as it came.

import { spawn as nodeSpawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 1500;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const MAX_TEXT = 20_000;
const MAX_OUTPUT = 64 << 10;
const MAX_PROFILES = 32;
/** A profile's name: what `/tts rewrite=NAME` and ag's switchboard send. */
export const REWRITE_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** Names that mean "the profile settings name" for a session. */
const FOLLOW_SETTINGS = new Set(["default", "settings", "auto"]);

export const BUILTIN_REWRITE_PROFILES = Object.freeze({
  off: Object.freeze({ command: "", description: "lines said as written" }),
  "tts-friendly": Object.freeze({ command: "speech", description: "URLs, hashes, IDs, paths and units said as words (tools' speech)" }),
});

const timeoutOf = (value, fallback) => {
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= MIN_TIMEOUT_MS && ms <= MAX_TIMEOUT_MS ? ms : fallback;
};

/**
 * `agentUtils.tts.rewrite` and PI_TTS_REWRITE: `{ profile, profiles, problems }`. `profiles` maps
 * each name to `{ command, timeoutMs, description }`: the built-ins with settings' over them.
 * `problems` says what of the settings was left out.
 */
export function resolveRewriteSettings(value, env = process.env) {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const problems = [];
  const timeoutMs = timeoutOf(raw.timeoutMs, DEFAULT_TIMEOUT_MS);
  const profiles = {};
  for (const [name, profile] of Object.entries(BUILTIN_REWRITE_PROFILES)) profiles[name] = { ...profile, timeoutMs };
  const given = raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles) ? raw.profiles : {};
  for (const [name, entry] of Object.entries(given).slice(0, MAX_PROFILES)) {
    if (!REWRITE_PROFILE_NAME.test(name) || FOLLOW_SETTINGS.has(name.toLowerCase())) { problems.push(`profile name '${name.slice(0, 40)}' left out`); continue; }
    const spec = typeof entry === "string" ? { command: entry } : entry && typeof entry === "object" && !Array.isArray(entry) ? entry : null;
    if (!spec || (spec.command != null && typeof spec.command !== "string")) { problems.push(`profile ${name} has no command`); continue; }
    profiles[name] = {
      command: String(spec.command ?? "").trim(),
      timeoutMs: timeoutOf(spec.timeoutMs, timeoutMs),
      description: typeof spec.description === "string" ? spec.description.trim().slice(0, 200) : profiles[name]?.description ?? "",
    };
  }
  let profile = String(env.PI_TTS_REWRITE ?? raw.profile ?? "off").trim() || "off";
  if (!Object.hasOwn(profiles, profile)) {
    problems.push(`default profile '${profile.slice(0, 40)}' is not defined; using off`);
    profile = "off";
  }
  return { profile, profiles, problems };
}

/** One run of `sh -c command` with `input` on stdin: `{ code, stdout, stderr }`, or a rejection. */
function runCommand(spawnImpl, command, input, { env, cwd, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnImpl("sh", ["-c", command], { env, ...(cwd ? { cwd } : {}), stdio: ["pipe", "pipe", "pipe"] }); }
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
 * One session's rewriter. `rewrite(text, { signal, kind })` resolves the text to say and never
 * rejects: the line as it came whenever the profile's command cannot rewrite it. `choose(name)`
 * picks the session's own profile (`default`: settings' again) and throws for an unknown one.
 * `env` is the command's environment, or a function (maybe async) giving it for each run (a
 * pi-daemon session's variables); `vars()` adds the session's own (PI_TTS_SESSION_NAME) and
 * `cwd()` is where it runs.
 */
export function createSpeechRewriter({
  settings = resolveRewriteSettings(),
  env = process.env,
  vars = () => ({}),
  cwd = () => undefined,
  onIssue = () => {},
  spawnImpl = nodeSpawn,
  initial,
} = {}) {
  const issued = new Set();
  let own;
  let last = null;

  const current = () => {
    const name = own !== undefined && Object.hasOwn(settings.profiles, own) ? own : settings.profile;
    return { name, source: name === own ? "session" : "settings", profile: settings.profiles[name], stale: own !== undefined && name !== own ? own : undefined };
  };

  const names = () => Object.keys(settings.profiles);

  /** The session's own profile, by name; `default`, `settings`, empty or null: settings' again. */
  function choose(name) {
    const wanted = name == null ? "" : String(name).trim();
    if (!wanted || FOLLOW_SETTINGS.has(wanted.toLowerCase())) { own = undefined; last = null; return current(); }
    if (!Object.hasOwn(settings.profiles, wanted)) throw new Error(`unknown rewrite profile '${wanted.slice(0, 40)}' (one of ${names().join(", ")}, or default)`);
    own = wanted;
    last = null;
    return current();
  }

  if (initial != null) { try { choose(initial); } catch { own = String(initial); } }

  async function rewrite(text, { signal, kind = "tts" } = {}) {
    const original = String(text ?? "");
    const { name, profile } = current();
    if (!profile?.command || !original.trim()) return original;
    const program = profile.command.split(/\s+/)[0];
    const started = Date.now();
    try {
      const base = typeof env === "function" ? (await env()) ?? process.env : env;
      let extra = {};
      try { extra = (await vars()) || {}; } catch {}
      const childEnv = { ...base, ...extra, PI_TTS_REWRITE: name, PI_TTS_KIND: String(kind || "tts") };
      let dir;
      try { dir = await cwd(); } catch {}
      const { code, stdout, stderr } = await runCommand(spawnImpl, profile.command, original.slice(0, MAX_TEXT), { env: childEnv, cwd: dir, timeoutMs: profile.timeoutMs, signal });
      // 127: not on PATH yet (rolling out). Status says so; no warning.
      if (code === 127) throw Object.assign(new Error(`${program} is not on PATH`), { quiet: true });
      if (code !== 0) throw new Error(`exit ${code}${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1).slice(0, 160)}` : ""}`);
      const said = stdout.trim();
      if (!said) throw new Error("it printed nothing");
      last = { name, ok: true, changed: said !== original.trim(), ms: Date.now() - started };
      return said;
    } catch (error) {
      if (error?.code === "aborted" || signal?.aborted) return original;
      const reason = error?.code === "ENOENT" ? "sh is not on PATH" : error?.message || String(error);
      last = { name, ok: false, reason };
      const key = `${name}\n${reason}`;
      if (!error?.quiet && !issued.has(key)) {
        issued.add(key);
        try { onIssue(`rewrite ${name} failed (${reason.slice(0, 200)}); speaking lines as they came`); } catch {}
      }
      return original;
    }
  }

  return {
    rewrite,
    choose,
    current,
    names,
    settings,
    /** The session's own choice, as saved: a name, or undefined when it follows settings. */
    own: () => own,
    /** A status phrase: `summary (session; rewrote the last line, 2100 ms)`. */
    describe() {
      const { name, source, profile, stale } = current();
      const notes = [source === "session" ? "session" : "settings"];
      if (stale) notes.push(`${stale} is no longer defined`);
      if (profile?.command && last?.name === name) {
        notes.push(last.ok ? `${last.changed ? "rewrote" : "kept"} the last line, ${last.ms} ms` : `failing: ${last.reason.slice(0, 80)}; lines said as they came`);
      }
      return `${name} (${notes.join("; ")})`;
    },
    /** `/tts rewrite`: each profile, the current one marked. */
    list() {
      const { name } = current();
      const lines = names().map((each) => {
        const profile = settings.profiles[each];
        const what = profile.description || (profile.command ? profile.command.slice(0, 80) : "lines said as written");
        return `${each === name ? "●" : "○"} ${each}${each === settings.profile ? " (settings)" : ""}: ${what}`;
      });
      return [`rewrite: ${this.describe()}`, ...lines, ...settings.problems.map((problem) => `! ${problem}`), "Set: /tts rewrite NAME (default: settings')"].join("\n");
    },
  };
}

/** `/tts preview TEXT`: what the session's rewrite profile made of a line. */
export function previewText(rewriter, original, said) {
  const state = rewriter.describe();
  if (!rewriter.current().profile?.command) return `rewrite: ${state}; said as typed:\n${original}`;
  return said === original ? `rewrite: ${state}; said as typed:\n${original}` : `rewrite: ${state}; said as:\n${said}`;
}
