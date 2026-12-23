// Changes to the tools agents are offered wait for the next Pi update (bd-238139).
//
// A changed tool list makes every live conversation send itself again in full at its next request
// (measured at a fleet restart on 22 Nov 2026: 20 of 20 conversations, against 0 of 143 where the
// tools stayed the same). A Pi update restarts everything anyway, so tool changes ride with it:
// they are merged now, and offered once the Pi that runs is newer than the one the fleet had when
// they were written.
//
//   nextTools()            true once this process runs a newer Pi than TOOLS_AS_OF
//   AGENT_UTILS_NEXT_TOOLS 1 or 0 decides it instead (to try the changes, or hold them back)
//
// Only what the model is told is held back (names, descriptions, parameters). The code behind it
// takes the new arguments at once. When the fleet has moved on, remove the callers' old branch.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/** The Pi each host ran when these changes were written: what runs in pi-daemon, and TUI Pi. */
export const TOOLS_AS_OF = Object.freeze({ durable: "1.10.0", tui: "1.11.0" });

const PACKAGES = { durable: "@earendil-works/pi-durable", tui: "@earendil-works/pi-coding-agent" };

const parts = (version) => /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""))?.slice(1).map(Number);

/** Whether version `a` is newer than `b`; false when either cannot be read. */
export function newerVersion(a, b) {
  const [x, y] = [parts(a), parts(b)];
  if (x === undefined || y === undefined) return false;
  for (let index = 0; index < 3; index += 1) if (x[index] !== y[index]) return x[index] > y[index];
  return false;
}

/** The version in `file` when it is `name`'s package.json; else undefined. */
function versionIn(file, name) {
  try {
    const found = JSON.parse(readFileSync(file, "utf8"));
    return found.name === name && typeof found.version === "string" ? found.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The version of Pi's package the running program uses, found from its entry file: the package
 * itself, or the one in a `node_modules` above it. A compiled Pi has its package.json beside the
 * program. Undefined where it cannot be told.
 */
export function runningPi(host, entry = process.argv[1], program = process.execPath) {
  const name = PACKAGES[host];
  if (name === undefined) return undefined;
  return fromEntry(name, entry) ?? (typeof program === "string" && program !== "" ? versionIn(path.join(path.dirname(program), "package.json"), name) : undefined);
}

function fromEntry(name, entry) {
  if (typeof entry !== "string" || entry === "") return undefined;
  let directory;
  try {
    directory = path.dirname(realpathSync(entry));
  } catch {
    return undefined;
  }
  for (;;) {
    for (const file of [path.join(directory, "node_modules", name, "package.json"), path.join(directory, "package.json")]) {
      const version = versionIn(file, name);
      if (version !== undefined) return version;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** Whether the tools as changed since {@link TOOLS_AS_OF} are offered. */
export function nextTools(host = "durable", { env = process.env, version } = {}) {
  const set = String(env.AGENT_UTILS_NEXT_TOOLS ?? "").trim();
  if (/^(1|true|yes|on)$/i.test(set)) return true;
  if (/^(0|false|no|off)$/i.test(set)) return false;
  return newerVersion(version ?? runningPi(host), TOOLS_AS_OF[host]);
}
