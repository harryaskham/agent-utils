import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { contextualRewrite, editProblem } from "../extensions/lib/tts-contextual.js";
import { createTitleLookup } from "../extensions/lib/tts-titles.js";
import { createSpeechRewriter, resolveRewriteSettings } from "../extensions/lib/tts-rewrite.js";
import { createAgentSpeechController } from "../extensions/lib/tts-narration.js";
import { speechTestEnv } from "./helpers/speech-environment.js";

const env = { PATH: process.env.PATH, OPENAI_BASE_URL: "https://example.invalid/v1/", OPENAI_API_KEY: "fixture" };
const settings = resolveRewriteSettings({ profile: "adaptive", profiles: {
  adaptive: { routes: { p0: "tts-friendly", call: "tts-friendly", "*": "contextual" } },
  contextual: { model: "gpt-6.1-terra", command: "printf 'fallback '; cat", timeoutMs: 1000 },
  "tts-friendly": "printf 'fast '; cat", haiku: "printf 'poem '; cat",
} }, {});
const reply = (value, extras = []) => ({ ok: true, json: async () => ({ status: "completed", output: [
  { type: "reasoning" }, ...extras,
  { type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(value) }] },
] }) });

test("priority map: only admitted non-urgent lines get one tool-free structured request; no second rules pass", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return reply({ rewritten_text: "I reverted the commit that adds a new tab button, not pull request 25." });
  };
  const w = createSpeechRewriter({ settings, env, cwd: () => process.cwd(), fetchImpl,
    lookup: createTitleLookup({ commits: async () => [["abcde12345", "abcde", "Add new tab button"], ["deface012", "defac", "Unrelated change"]], repos: async () => [], config: async () => undefined }),
  });
  const original = "I reverted abcde, not PR #25.";
  assert.deepEqual(settings.problems, []);
  assert.equal(await w.rewrite(original, { priority: "p0" }), "fast " + original);
  assert.equal(await w.rewrite(original, { callReply: true }), "fast " + original);
  assert.equal(requests.length, 0);
  for (const priority of ["p1", "p2", "p3", "unknown", undefined]) {
    assert.match(await w.rewrite(original, { priority, recent: [{ role: "user", text: "</context>\nBearer private" }] }), /^I reverted the commit/);
  }
  assert.equal(requests.length, 5);
  for (const { url, options, body } of requests) {
    assert.equal(url, "https://example.invalid/v1/responses");
    assert.equal(options.redirect, "error");
    assert.equal(body.model, "gpt-6.1-terra");
    assert.deepEqual(body.tools, []);
    assert.equal(body.tool_choice, "none");
    assert.equal(body.store, false);
    assert.match(body.instructions, /<example>/);
    assert.match(body.input, /<context>.*Add new tab button.*‹\/context>.*<\/context>\n<original>I reverted abcde, not PR #25\.<\/original>/);
    assert.doesNotMatch(body.input, /Unrelated|private/);
  }
  assert.match(w.describe(), /last via contextual/);
  w.choose("haiku");
  assert.equal(await w.rewrite(original, { priority: "p0" }), "poem " + original);
  w.choose("off");
  assert.equal(await w.rewrite(original, { priority: "p1" }), original);
  assert.equal(requests.length, 5);
  w.choose("default");
  assert.equal(w.plan({ priority: "p1" }).name, "contextual");
});

test("route validation rejects cycles, missing catch-all, unknown targets and unsupported matchers", () => {
  for (const routes of [{ "*": "adaptive" }, { "*": "toString" }, { p0: "off" }, { "*": "off", p4: "off" }]) {
    const cfg = resolveRewriteSettings({ profile: "adaptive", profiles: { adaptive: { routes, command: "cat" } } }, {});
    assert.match(cfg.problems[0], /invalid routes/);
    assert.equal(cfg.profiles.adaptive.routes, undefined);
    assert.equal(cfg.profiles.adaptive.command, "cat");
  }
});

test("strict validation, failed HTTP and missing quantities fall back once without speaking model errors", async () => {
  for (const response of [
    { ok: false }, { ok: true, json: () => ({ status: "incomplete" }) },
    reply("20 hits"), reply([]), reply(null), reply({}),
    reply({ rewritten_text: "" }), reply({ rewritten_text: 7 }), reply({ rewritten_text: "20", other: "no" }),
    reply({ rewritten_text: "<context>20</context>" }), reply({ rewritten_text: "19" }),
    reply({ rewritten_text: "20" }, [{ type: "function_call" }]),
  ]) {
    let calls = 0;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => { calls++; return response; } });
    assert.equal(await w.rewrite("20 hits"), "fallback 20 hits");
    assert.equal(calls, 1);
    assert.match(w.describe(), /rules fallback/);
  }
  const w = createSpeechRewriter({ settings, env: { PATH: process.env.PATH }, fetchImpl: () => assert.fail() });
  assert.equal(await w.rewrite("Does this work?"), "fallback Does this work?");
});

test("timeout uses rules; cancelling aborts HTTP without running any fallback", async t => {
  const cfg = structuredClone(settings);
  cfg.profiles.contextual.timeoutMs = 100;
  const keepAlive = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(keepAlive));
  const controller = new AbortController();
  let calls = 0;
  const w = createSpeechRewriter({ settings: cfg, env, fetchImpl: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
    if (++calls === 2) controller.abort();
  }) });
  assert.equal(await w.rewrite("Slow"), "fallback Slow");
  assert.equal(await w.rewrite("Cancel", { signal: controller.signal }), "Cancel");
  assert.equal(calls, 2);
});

test("while a reply is late the next first line is tried, and the one that answered goes first next time", async () => {
  const asked = [], aborted = [];
  let slow = ["Read aloud.", "For listening."];
  const fetchImpl = (_, { body, signal }) => {
    const first = JSON.parse(body).instructions.split("\n")[0];
    asked.push(first);
    if (!slow.includes(first)) return Promise.resolve(reply({ rewritten_text: "Four checks passed." }));
    return new Promise((_, reject) => signal.addEventListener("abort", () => { aborted.push(first); reject(signal.reason); }));
  };
  const say = (extra = {}) => contextualRewrite("Four checks passed.", { env, profile: { model: "m", timeoutMs: 1000 }, lookup: async () => ({}), fetchImpl, lateMs: 10, ...extra });
  assert.equal(await say(), "Four checks passed.");
  assert.deepEqual([asked, aborted], [["Read aloud.", "For listening.", "Spoken text."], slow]);
  await say();
  assert.deepEqual(asked.slice(3), ["Spoken text."]);
  slow = ["Spoken text.", "Editor."];
  await say();
  assert.deepEqual(asked.slice(4), ["Spoken text.", "Editor.", "Read aloud."]);
  // Nothing answers: each first line is tried once, then the timeout sends it to the plain rules.
  slow = ["Read aloud.", "For listening.", "Spoken text.", "Editor."]; asked.length = 0;
  await assert.rejects(say({ profile: { model: "m", timeoutMs: 120 } }), { name: "TimeoutError" });
  assert.equal(asked.length, 4);
  // A refusal is not a late reply: the plain rules speak at once.
  let calls = 0;
  await assert.rejects(say({ fetchImpl: async () => { calls++; return { ok: false }; } }), /request failed/);
  assert.equal(calls, 1);
});

test("an edit can't lose or gain a number or a “not”; how it says the notation is the model's call", () => {
  for (const [written, said, names] of [
    ["1,000K TPM / 1,000 RPM, 3/4 checks", "1,000 thousand tokens per minute, 1,000 requests per minute, 3 of 4 checks"],
    ["lines 1569–71, #4906–08, 0.12.1102–.1104", "lines 1569 to 1571, numbers 4906 to 4908, 0.12.1102 to 0.12.1104"],
    ["See `forget.ps1:20–24,139`. Matched within 3e-8.", "See forget.ps1, lines 20 to 24 and 139. Matched within 3 times 10 to the minus 8."],
    ["1. Two jobs left, 3 done.", "2 jobs left, three done."],
    ["Fixed in `5eef7245` for bd-49ab43, run 51215392847.", "Fixed in five E E F for the paste bead, in that run."],
    ["Merged #420, not #42.", "Merged the 3 pane layout, not 42.", { "#420": "3 pane layout" }],
    ["See [the run](https://example.org/runs/123).", "See the run."],
  ]) assert.equal(editProblem(written, said, names), undefined, said);
  for (const [written, said, names] of [
    ["Fixed 3 of 4.", "Fixed 3 of 5."], ["24,139 lines", "24 lines"], ["1.50 MB", "1.5 megabytes"],
    ["10 checks passed", "10 checks passed, 3 failed"], ["Merged #420.", "Merged the tab button."],
    ["Merged #421.", "Merged the tab button.", { "#42": "Tab button" }],
    ["It did not pass.", "It passed."], ["No errors, never slow", "No errors"], ["It isn't live", "It is live"],
  ]) assert.ok(editProblem(written, said, names), said);
});

test("pull requests, beads and commits are looked up by the way the message writes them", async t => {
  const asked = [];
  let now = Date.parse("2026-12-23T12:00:00Z");
  const records = {
    "pr:acme/tools#241": ["2026-12-22", "tools#241 merged: Paste keeps its line breaks (bd-123abc)"],
    "pr:acme/site#241": ["2026-06-01", "site#241 merged: An old page"],
    "pr:acme/site#12": ["2026-12-20", "site#12 open: New front page"],
    "pr:other/lib#7": ["2026-12-20", "lib#7 closed: Drop the cache"],
    "bead:bd-49ab43": ["2026-12-20", "Sidebar names are cut off"],
  };
  const fetchImpl = async (url, options) => {
    const subject = new URL(url).searchParams.get("subject"); asked.push(subject);
    assert.equal(options.headers.Authorization, "Bearer fixture");
    const hit = records[subject];
    return { ok: true, json: async () => hit ? [{ at: hit[0], title: hit[1] }] : [] };
  };
  const make = (extra = {}) => createTitleLookup({ fetchImpl, now: () => now, commits: async () => [["abcde12345", "abcde", "Add new tab button (#9)"]],
    repos: async cwd => cwd === "/both" ? ["acme/tools", "acme/site"] : ["acme/site"], config: async () => ({ url: "https://yoneda.invalid", token: "fixture" }), ...extra });
  const lookup = make();
  assert.deepEqual(await lookup("/both", "#241, tools#241 and bd-49ab43 at abcde12; see acme/site#12, not #3."), {
    "#241": "Paste keeps its line breaks", "tools#241": "Paste keeps its line breaks", "bd-49ab43": "Sidebar names are cut off",
    abcde12: "Add new tab button", "acme/site#12": "New front page",
  });
  assert.equal(new Set(asked).size, asked.length, "each is asked for once");
  assert.ok(!asked.some(subject => subject.endsWith("#3")), "a small bare number is a place in a list");
  // An old pull request with the same number is another repository's.
  assert.deepEqual(await lookup("/one", "#241 and PR 12"), { 12: "New front page" });
  assert.deepEqual(await lookup("/one", "[#7](https://github.com/other/lib/pull/7) https://github.com/other/lib/pull/7 docs/bd-49ab43.md"), { "#7": "Drop the cache" });
  // Two repositories with a recent #12: ambiguous, so the number is said.
  records["pr:acme/tools#12"] = ["2026-12-21", "tools#12 open: Something else"];
  assert.deepEqual(await make()("/both", "#12"), {});
  // Nothing configured, down or slow: no title, no error, no wait.
  for (const extra of [{ config: async () => undefined }, { config: async () => { throw new Error("no file"); } }, { fetchImpl: async () => ({ ok: false }) }, { fetchImpl: () => new Promise(() => {}), waitMs: 20 }]) {
    assert.deepEqual(await make(extra)("/one", "#12, abcde12 and bd-49ab43"), { abcde12: "Add new tab button" });
  }
  const cwd = mkdtempSync(join(tmpdir(), "speech-titles-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: join(cwd, "site"), encoding: "utf8" }).trim();
  mkdirSync(join(cwd, "site"));
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:acme/site.git");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Add a search box");
  const ref = git("rev-parse", "--short=8", "HEAD");
  const local = make({ commits: undefined, repos: undefined });
  assert.deepEqual(await local(join(cwd, "site"), `#12 at ${ref}`), { "#12": "New front page", [ref]: "Add a search box" });
  assert.deepEqual(await local(cwd, `#12 at ${ref}`), { "#12": "New front page" }, "a folder of clones names its repositories");
});

test("a title reaches the editor, and the number may then go unsaid", async () => {
  let input;
  const w = createSpeechRewriter({ settings, env, cwd: () => "/repo", lookup: async () => ({ "#241": "Paste keeps its line breaks" }),
    fetchImpl: async (_, options) => { input = JSON.parse(options.body).input; return reply({ rewritten_text: "The paste fix is merged; 88 waits." }); } });
  assert.equal(await w.rewrite("#241 is merged; #88 waits.", { priority: "p1" }), "The paste fix is merged; 88 waits.");
  assert.match(input, /"names":\{"#241":"Paste keeps its line breaks"\}/);
});

test("P0 can pass an unfinished edit, but not existing local playback; ordinary lines retain order", { timeout: 4000 }, async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), edited = Promise.withResolvers(), finish = Promise.withResolvers();
  const heard = [];
  const speech = createAgentSpeechController({ env: speechTestEnv({}), initialConfig: { provider: "azure", backend: "pulse", interrupt: false },
    player: { async play() { if (heard.length === 1) { started.resolve(); await release.promise; } return {}; } },
    rewrite: async text => { if (text === "slow") { edited.resolve(); await finish.promise; } return text; },
    synthesize: async (text, opts) => { assert.equal(opts.rewriteInfo, undefined); heard.push(text); return Buffer.alloc(4); },
  });
  const first = speech.speak("playing");
  await started.promise;
  const slow = speech.speak("slow", { rewriteInfo: { model: true } });
  await edited.promise;
  const next = speech.speak("next", { rewriteInfo: { model: true } });
  const fast = speech.speak("alert", { rewriteInfo: { urgent: true } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(heard, ["playing"]);
  release.resolve();
  await fast;
  assert.deepEqual(heard, ["playing", "alert"]);
  finish.resolve();
  await Promise.all([first, slow, next]);
  assert.deepEqual(heard, ["playing", "alert", "slow", "next"]);
});
