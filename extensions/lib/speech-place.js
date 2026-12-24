// Where a voice is placed between left and right: here, or by the server it plays on.
//
// Each session's voice has a place of its own. Placed here it is two channels, the same sound at two levels:
// twice the bytes to a phone over Wi-Fi, for nothing new. A server that can place a voice itself (Pulse Server,
// module-pulse-place) is sent one channel and told where, by the same rule (tts.js, panMonoPcm16le).
//
// The server is asked in the background and speech never waits for the answer: until one is here, and wherever
// the answer is no, the voice is placed here as before.

import { spawn } from "node:child_process";

export const PLACE_PROPERTY = "pulse.place";
const ASK_AGAIN_MS = 5 * 60_000;
const ANSWER_MS = 5_000;

export function createPlaces({ spawnImpl = spawn, now = Date.now } = {}) {
  const servers = new Map();
  const ask = (server, known, env) => {
    known.askedAt = now();
    let proc, said = "";
    const answered = (can) => { known.can = can; };
    try {
      proc = spawnImpl("pactl", [...(server ? [`--server=${server}`] : []), "send-message", "/pulse/place", "can"], { stdio: ["ignore", "pipe", "ignore"], env });
    } catch { answered(false); return; }
    const timer = setTimeout(() => { try { proc.kill?.("SIGKILL"); } catch {} }, ANSWER_MS);
    timer.unref?.();
    proc.unref?.();
    proc.stdout?.on?.("data", (chunk) => { said = `${said}${chunk}`.slice(0, 64); });
    proc.once?.("error", () => { clearTimeout(timer); answered(false); });
    proc.once?.("close", (code) => { clearTimeout(timer); answered(code === 0 && said.trim().replace(/^"|"$/g, "") === "1"); });
  };
  /** Whether `server` is known to place a voice of one channel. Asks it, for the next time, when that is not known or old. */
  return function places(server, env = process.env) {
    const key = String(server || env.PULSE_SERVER || "");
    let known = servers.get(key);
    if (!known) servers.set(key, known = { can: false, askedAt: -Infinity });
    if (now() - known.askedAt >= ASK_AGAIN_MS) ask(key, known, env);
    return known.can;
  };
}
