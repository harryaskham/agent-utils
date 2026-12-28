// Searching the chats of this machine and of the others (bd-571b63). Each machine searches its own
// (chat-search.js), in a process of its own: here chat-search-answer.js, on another one the same as
// `pi-fleet chats` over SSH. The request is JSON on its input and the answer JSON on its output.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { compilePattern, fleetHosts } from "./fleet-models.js";

const ANSWER = fileURLToPath(new URL("./chat-search-answer.js", import.meta.url));
/** A machine that is off is given this long to answer. */
const CONNECT_SECONDS = 5;
const MAX_ANSWER = 4 * 1024 * 1024;

/** Run one request on a host. Fails with words a person can read. */
export function askHost(host, request, { signal, start = spawn, timeoutMs = 60_000 } = {}) {
  const [command, args] = host.local
    ? [process.execPath, ["--disable-warning=ExperimentalWarning", ANSWER]]
    : ["ssh", ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${CONNECT_SECONDS}`, "--", host.name, "pi-fleet chats"]];
  return new Promise((resolve, reject) => {
    const child = start(command, args, { stdio: ["pipe", "pipe", "pipe"], signal, timeout: timeoutMs });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      out += chunk;
      if (out.length > MAX_ANSWER) child.kill();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (err = (err + chunk).slice(-2000)));
    child.stdin.on("error", () => undefined);
    child.on("error", reject);
    child.on("close", (code) => {
      let answer;
      try {
        answer = JSON.parse(out);
      } catch {
        // (SSH itself ends with 255. A program that fails says why on its line with an error.)
        const lines = err.trim().split("\n");
        const why = lines.find((line) => /error|not found|cannot/i.test(line)) ?? (lines.at(-1) || `it ended with ${code}`);
        return reject(new Error(host.local ? why : code === 255 ? "cannot be reached over SSH" : "its agent-utils cannot search chats yet"));
      }
      if (answer.error !== undefined) reject(new Error(answer.error));
      else resolve(answer);
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/**
 * The hosts a search covers: this machine, or with `hosts` (name patterns, `*` for all) those. One
 * marked `"search": false` in client.hosts, such as a phone on its battery, only by its own name.
 */
export function searchedHosts(hosts, all = fleetHosts()) {
  if (hosts === undefined || hosts.length === 0) return all.filter((host) => host.local);
  const patterns = hosts.map(compilePattern);
  const found = all.filter((host) => (host.search === false ? hosts.includes(host.name) : patterns.some((matches) => matches({ modelId: host.name }))));
  if (found.length === 0) throw new Error(`no host of client.hosts matches ${hosts.join(", ")}`);
  return found;
}

/** Search the hosts at once. One that fails is named with why; the others' hits are the answer. */
export async function searchFleet({ hosts, ...request }, { ask = askHost, all, signal } = {}) {
  const asked = searchedHosts(hosts, all);
  const limit = request.limit ?? 10;
  const answers = await Promise.all(
    asked.map(async (host) => {
      try {
        // (`here` is a conversation of this machine.)
        const { here, ...rest } = request;
        return { host: host.name, ...(await ask(host, { method: "search", ...rest, ...(host.local && here !== undefined ? { here } : {}) }, { signal })) };
      } catch (error) {
        signal?.throwIfAborted();
        if (asked.length === 1) throw error;
        return { host: host.name, error: error.message };
      }
    }),
  );
  const hits = answers.flatMap(({ host, hits: found = [] }) => found.map((hit) => ({ host, ...hit })));
  hits.sort(request.newest ? (a, b) => b.at.localeCompare(a.at) : (a, b) => a.score - b.score);
  // What was not searched and why, the hosts of one reason together.
  const reasons = new Map();
  const missing = (host, why) => reasons.set(why, [...(reasons.get(why) ?? []), host]);
  for (const { host, error, waiting, failed = [] } of answers) {
    if (error !== undefined) missing(host, error);
    if (waiting !== undefined) missing(host, "some sessions are not read yet; search again in a moment");
    for (const why of failed) missing(host, why);
  }
  return {
    hits: hits.slice(0, limit).map(({ score: _, ...hit }) => hit),
    more: hits.length > limit || answers.some(({ more }) => more),
    ...(reasons.size === 0 ? {} : { incomplete: [...reasons].map(([why, names]) => `${names.join(", ")}: ${why}`) }),
  };
}

/** The messages around a hit, from the host that has them. */
export async function readFleetChat({ host, ...request }, { ask = askHost, all, signal } = {}) {
  const [at] = searchedHosts(host === undefined ? undefined : [host], all);
  return { host: at.name, ...(await ask(at, { method: "read", ...request }, { signal })) };
}
