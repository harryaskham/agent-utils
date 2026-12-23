// What the pull requests, beads and commits in a message are called, so speech can say that
// instead of a number. Commits come from the session's own Git log, the rest from Yoneda (one
// small request each, cached). Whatever is unknown, late or ambiguous is left out: the number is said.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactNarrationText } from "./tts-narration.js";

const run = promisify(execFile);
const WAIT_MS = 2000;
const KEEP_MS = 300_000;
const MAX_LOOKUPS = 24;
const DAY_MS = 86_400_000;

const git = async (cwd, args, options = {}) => (await run("git", ["--no-pager", ...args], {
  cwd, env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }, timeout: 400, maxBuffer: 64 << 10, ...options,
})).stdout;

// %h is at least five characters and Git lengthens it to avoid ambiguous
// prefixes, including collisions outside this small window. Never fetch history.
async function recentCommits(cwd) {
  const log = await git(cwd, ["--no-lazy-fetch", "log", "-64", "--no-show-signature", "--abbrev=5", "--format=%H%x09%h%x09%s", "HEAD", "--"]);
  return log.split("\n").map(line => line.split("\t"));
}

const repoOf = url => /[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?\s*$/.exec(url)?.[1];

/** The repositories a bare “#12” can mean here: the session's own, or the clones in its folder. */
async function localRepos(cwd) {
  const own = await git(cwd, ["config", "--get", "remote.origin.url"]).then(repoOf, () => undefined);
  if (own) return [own];
  const dirs = (await readdir(cwd, { withFileTypes: true })).filter(entry => entry.isDirectory()).slice(0, 24);
  const found = await Promise.all(dirs.map(({ name }) => readFile(join(cwd, name, ".git", "config"), "utf8")
    .then(text => repoOf(/\[remote "origin"\][^[]*?\burl = (.+)/.exec(text)?.[1] ?? ""), () => undefined)));
  return [...new Set(found.filter(Boolean))].slice(0, 8);
}

/** Yoneda as Home Manager configures it on every host. No file: no titles. */
async function yonedaConfig() {
  const dir = join(homedir(), ".config", "yoneda");
  const text = await readFile(join(dir, "config.yaml"), "utf8");
  const url = /^\s+daemon-url:\s*(https?:\/\/\S+)/m.exec(text)?.[1];
  return url && { url: url.replace(/\/+$/, ""), token: await readFile(join(dir, "token"), "utf8").then(t => t.trim(), () => "") };
}

/** A map with an age limit; failures are kept for a tenth of it, so an outage isn't asked about line by line. */
function cached(load, now, keep = KEEP_MS) {
  const entries = new Map();
  return key => {
    const hit = entries.get(key);
    if (hit && now() < hit.expires) return hit.value;
    if (entries.size >= 500) entries.delete(entries.keys().next().value);
    const entry = { expires: now() + keep, value: Promise.resolve().then(() => load(key)).catch(() => { entry.expires = now() + keep / 10; }) };
    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  };
}

/**
 * `lookup(cwd, text)` resolves `{ "#12": title, "bd-1a2b3c": title, "5eef724": title }`, keyed as
 * the message writes each. It never rejects and never takes longer than `waitMs`.
 */
export function createTitleLookup({ fetchImpl = globalThis.fetch, commits = recentCommits, repos = localRepos, config = yonedaConfig, now = Date.now, waitMs = WAIT_MS } = {}) {
  const log = cached(commits, now, 180_000);
  const near = cached(repos, now);
  const settings = cached(config, now);
  const record = cached(async query => {
    const server = await settings("yoneda");
    if (!server) return;
    const response = await fetchImpl(`${server.url}/api/records?subject_exact=1&limit=1&fields=at,title&${query}`, {
      signal: AbortSignal.timeout(5000), redirect: "error", headers: server.token ? { Authorization: `Bearer ${server.token}` } : {},
    });
    if (!response.ok) throw new Error("no answer");
    return (await response.json())[0];
  }, now);
  const pull = async (repo, number) => {
    const found = await record(`kind=pr&subject=${encodeURIComponent(`pr:${repo}#${number}`)}`);
    return found && { at: Date.parse(found.at), title: found.title.replace(/^\S+#\d+ [\w ]{1,20}: /, "") };
  };

  async function pullTitle(cwd, repo, number, linked) {
    if (linked) return (await pull(linked, number))?.title;
    if (!repo && +number < 10) return;     // “#3” in a list, more often than a pull request
    const here = cwd ? await near(cwd) ?? [] : [];
    if (repo?.includes("/")) return (await pull(repo, number))?.title;
    if (repo) {
      const full = here.find(name => name.endsWith(`/${repo}`)) ?? (here[0] && `${here[0].split("/")[0]}/${repo}`);
      return full && (await pull(full, number))?.title;
    }
    // A bare number must fit one repository only, and be something people still talk about.
    const found = (await Promise.all(here.map(name => pull(name, number)))).filter(hit => hit && now() - hit.at < 14 * DAY_MS);
    return found.length === 1 ? found[0].title : undefined;
  }

  return async (cwd, text) => {
    const names = {};
    const jobs = new Map();
    const add = (key, job) => { if (jobs.size < MAX_LOOKUPS && !jobs.has(key)) jobs.set(key, job); };
    const links = new Map();
    for (const [, label, repo, number] of text.matchAll(/\[([^\]\n]*)\]\(https?:\/\/[^\s/]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)[^)\s]*\)/g)) {
      if (new RegExp(`\\b${number}\\b`).test(label)) links.set(number, repo);
    }
    const prose = text.replace(/https?:\/\/[^\s)>`]+/g, " ");
    for (const [key, repo, number] of prose.matchAll(/(?<![\w&/.-])((?:[\w.-]+\/)?[\w.-]*\w)?#(\d{1,6})\b(?![-/]\w)/g)) add(key, () => pullTitle(cwd, repo, number, links.get(number)));
    for (const [, number] of prose.matchAll(/\b(?:PRs?|pull requests?) (\d{1,6})\b(?![.,]\d)/gi)) add(number, () => pullTitle(cwd, undefined, number, links.get(number)));
    for (const [bead] of prose.matchAll(/(?<![\w/.-])bd-[0-9a-z]{3,8}\b(?![/-])/g)) add(bead, async () => (await record(`kind=bead-title&subject=bead:${bead}`))?.title);
    for (const [ref] of prose.matchAll(/(?<![\w/#.-])[a-f\d]{5,40}(?![\w/-])/gi)) {
      if (ref.length < 7 && !/[a-f]/i.test(ref)) continue;
      add(ref, async () => {
        const id = ref.toLowerCase();
        const matches = (cwd ? await log(cwd) ?? [] : []).filter(([hash, short, title]) => title && id.startsWith(short) && hash.startsWith(id));
        return matches.length === 1 ? matches[0][2] : undefined;
      });
    }
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, waitMs); });
    await Promise.race([late, Promise.all([...jobs].map(async ([key, job]) => {
      const title = await job().catch(() => undefined);
      if (title) names[key] = redactNarrationText(title).replace(/(?:\s*\((?:bd-\w+|#\d+)\))+\s*$/, "").replace(/\s+/g, " ").slice(0, 140);
    }))]);
    clearTimeout(timer);
    return { ...names };
  };
}
