// `/search` and `pi-fleet search` (bd-571b63): their arguments, and a report a person reads.
import { ago, fleetHosts, parseSince, tokenize } from "./fleet-models.js";
import { searchFleet } from "./chat-search-fleet.js";

export const SEARCH_USAGE = `/search WORDS [options]: what was said, in every chat of every machine.

  /search battery quarter hours      messages with all of these words, best first
  /search '"prompt cache" flush*'    words beside each other; words that begin so
  /search relay --here --new         only this machine, newest first

  --host GLOB   only these machines (repeatable)
  --here        only this machine
  --user        only what was written to the agents, not their answers
  --since 7d    only messages of this long (12h, 7d, 2w)
  --new         newest first
  --max N       this many messages (10)`;

export function parseSearchArgs(args, now = Date.now()) {
  const words = Array.isArray(args) ? [...args] : splitWords(args);
  const request = { hosts: ["*"], limit: 10 };
  const hosts = [];
  const query = [];
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    const value = () => {
      const next = words.shift();
      if (next === undefined) throw new Error(`${word} needs a value`);
      return next;
    };
    if (word === "--host") hosts.push(...value().split(",").filter(Boolean));
    else if (word === "--here") delete request.hosts;
    else if (word === "--user") request.role = "user";
    else if (word === "--new") request.newest = true;
    else if (word === "--since") {
      const age = parseSince(value());
      if (age !== null) request.since = now - age;
    } else if (word === "--max") {
      request.limit = Number(value());
      if (!Number.isInteger(request.limit) || request.limit < 1) throw new Error("--max takes a number from 1");
    } else if (word.startsWith("--")) throw new Error(`unknown option ${word}`);
    else query.push(word);
  }
  if (hosts.length > 0) request.hosts = hosts;
  request.query = query.join(" ");
  if (request.query.trim() === "") throw new Error("what should be searched for?");
  return request;
}

/** A command line's words. An apostrophe in one (`don't`) is no quote, and "words beside each other" keep theirs. */
const splitWords = (text) => (/(^|\s)'/.test(text) ? tokenize(text) : [...String(text).matchAll(/"[^"]*"|\S+/g)].map(([word]) => word));

const when = (ms) => (ago(ms) === "now" ? "just now" : `${ago(ms)} ago`);

/** The hits as Markdown: a line of where and when, then what was said. */
export function searchReport({ hits, more, incomplete = [] }, now = Date.now()) {
  const lines = hits.map(({ host, title, session, entry, role, at, excerpt }) => {
    // (What was said is only text here: no headings, emphasis or links of its own.)
    const plain = excerpt.replace(/[\\`*_[\]<>|~#]/g, "\\$&");
    return `**${title || session}** on ${host}, ${when(now - Date.parse(at))}${role === "user" ? "" : ", the agent"} · \`${session}\` ${entry}\n${plain}`;
  });
  if (hits.length === 0) lines.push("Nothing found.");
  if (more) lines.push("There is more: add a word, or `--max`.");
  if (incomplete.length > 0) lines.push(`Not searched:\n${incomplete.map((why) => `- ${why}`).join("\n")}`);
  return lines.join("\n\n");
}

export async function runSearch(args, deps = {}) {
  const found = await searchFleet(parseSearchArgs(args), { all: fleetHosts(), ...deps });
  return { found, report: searchReport(found) };
}
