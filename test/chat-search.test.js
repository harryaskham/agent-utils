// Search over what was said (bd-571b63): the index over real session stores, what it finds and
// leaves out, the hosts, the tools and /search.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";

import { answerRequest, excerptOf, indexPath, matchOf, readChat, searchChats } from "../extensions/lib/chat-search.js";
import { parseSearchArgs, searchReport } from "../extensions/lib/chat-search-command.js";
import { askHost, readFleetChat, searchFleet, searchedHosts } from "../extensions/lib/chat-search-fleet.js";
import { createChatSearch } from "../extensions/durable/chats.mjs";

const NOON = Date.parse("2026-12-20T12:00:00Z");

/** A state directory with the tables pi-daemon keeps, and `say()` to put messages in. */
function machine(t) {
  const state = mkdtempSync(join(tmpdir(), "chat-search-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const catalog = new DatabaseSync(join(state, "catalog.sqlite"));
  catalog.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, title TEXT, cwd TEXT, is_archived INTEGER NOT NULL DEFAULT 0)");
  const stores = new Map();
  t.after(() => [catalog, ...stores.values()].forEach((db) => db.isOpen && db.close()));
  const store = (id) => {
    if (!stores.has(id)) {
      mkdirSync(join(state, "sessions", id), { recursive: true });
      const db = new DatabaseSync(join(state, "sessions", id, "session.sqlite"));
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL CHECK (json_valid(record))) STRICT");
      catalog.prepare("INSERT INTO sessions (id, title, cwd) VALUES (?, ?, ?)").run(id, `About ${id}`, `/src/${id}`);
      stores.set(id, db);
    }
    return stores.get(id);
  };
  let next = 1;
  const put = (id, kind, model, { conversation = 1, entry = next } = {}) => {
    next = Math.max(next, entry) + 1;
    store(id).prepare("INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (?, ?, ?, ?)").run(entry, conversation, entry, JSON.stringify({ kind, model, id: entry, conversationId: conversation }));
    return entry;
  };
  return {
    state,
    put,
    close: (id) => stores.get(id).close(),
    user: (id, text, at = NOON, where) => put(id, "pi.user", [{ role: "user", content: text, timestamp: at }], where),
    agent: (id, text, at = NOON, where) => put(id, "pi.assistant", [{ role: "assistant", content: [{ type: "thinking", thinking: "secretly" }, { type: "toolCall", id: "c", name: "bash", arguments: { command: "grep toolword" } }, { type: "text", text }], timestamp: at }], where),
    compact: (id, where) => put(id, "pi.compaction", [{ role: "user", content: "summaryword", timestamp: NOON }], where),
    find: (query, options = {}) => searchChats({ state, query, ...options }),
  };
}
const entries = ({ hits }) => hits.map(({ entry }) => entry).sort((a, b) => a - b);

test("finds the words of messages, and none of the thinking, tool calls, results or summaries", (t) => {
  const { user, agent, put, compact, find } = machine(t);
  const asked = user("a", "How long does the battery last?");
  const answered = agent("b", "The batteries last a day.\n\nThen **charge** them.");
  put("a", "pi.tool-result", [{ role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "battery resultword" }] }]);
  compact("a");
  assert.deepEqual(entries(find("battery")), [asked, answered], "a word is found by its stem");
  assert.deepEqual(entries(find("battery charge")), [answered], "all words must be there");
  for (const word of ["secretly", "toolword", "resultword", "summaryword"]) assert.deepEqual(find(word).hits, [], word);
  const [hit] = find("charge").hits;
  assert.deepEqual({ ...hit, score: undefined }, { session: "b", conversation: 1, entry: answered, role: "assistant", at: "2026-12-20T12:00:00.000Z", title: "About b", cwd: "/src/b", excerpt: "The batteries last a day. Then **charge** them.", score: undefined });
});

test("a later search finds what was said since, and forgets a session that is gone", (t) => {
  const { state, user, close, find } = machine(t);
  const first = user("a", "one relay");
  assert.deepEqual(entries(find("relay")), [first]);
  const second = user("a", "another relay", NOON, { entry: 40 });
  // An entry may be committed after one with a later id.
  const between = user("a", "a third relay", NOON, { entry: 30 });
  const other = user("b", "relay elsewhere", NOON, { entry: 50 });
  assert.deepEqual(entries(find("relay")), [first, between, second, other]);
  close("b");
  rmSync(join(state, "sessions", "b"), { recursive: true });
  assert.deepEqual(entries(find("relay")), [first, between, second]);
  assert.equal(statSync(indexPath(state)).mode & 0o777, 0o600);
  const index = new DatabaseSync(indexPath(state), { readOnly: true });
  assert.equal(index.prepare("SELECT count(*) AS n FROM words WHERE words MATCH 'elsewhere'").get().n, 0);
  index.close();
});

test("a search that runs out of time says what is not read yet, and the next goes on from there", (t) => {
  const { user, find } = machine(t);
  for (let n = 0; n < 1200; n += 1) user("a", `relay ${n}`);
  const partial = find("relay", { waitMs: -1, limit: 50 });
  assert.equal(partial.waiting, 1);
  assert.equal(find("relay", { waitMs: -1 }).waiting, 1);
  assert.equal(find("relay 1199").waiting, undefined);
  assert.equal(find("1199").hits.length, 1);
});

test("one store that cannot be read is named, and the rest is searched", (t) => {
  const { state, user, find } = machine(t);
  const there = user("a", "relay");
  mkdirSync(join(state, "sessions", "broken"));
  new DatabaseSync(join(state, "sessions", "broken", "session.sqlite")).exec("CREATE TABLE other (x)");
  const found = find("relay");
  assert.deepEqual(entries(found), [there]);
  assert.match(found.failed[0], /^broken: no such table/);
});

test("narrows by session, role and time, orders by time, and says when there is more", (t) => {
  const { user, agent, find } = machine(t);
  const DAY = 86_400_000;
  const old = user("a", "relay relay relay", NOON - 9 * DAY);
  const mid = agent("a", "the relay", NOON - DAY);
  const last = user("b", "a relay among many other words that make it a lesser match", NOON);
  assert.deepEqual(entries(find("relay", { session: "a" })), [old, mid]);
  assert.deepEqual(entries(find("relay", { role: "assistant" })), [mid]);
  assert.deepEqual(entries(find("relay", { since: "2026-12-15" })), [mid, last]);
  assert.deepEqual(entries(find("relay", { until: "2026-12-15" })), [old]);
  assert.deepEqual(find("relay", { newest: true }).hits.map(({ entry }) => entry), [last, mid, old]);
  assert.equal(find("relay", { limit: 2 }).more, true);
  assert.equal(find("relay", { limit: 3 }).more, false);
  assert.throws(() => find("relay", { since: "soon" }), /since must be a date/);
  assert.throws(() => find(" ?! "), /needs a word/);
});

test("the conversation that asks is searched only up to its last compaction", (t) => {
  const { user, compact, find } = machine(t);
  const before = user("a", "the relay before");
  const elsewhere = user("a", "the relay in a subagent", NOON, { conversation: 2 });
  compact("a");
  const after = user("a", "the relay after");
  assert.deepEqual(entries(find("relay")), [before, elsewhere, after]);
  assert.deepEqual(entries(find("relay", { here: { session: "a", conversation: 1 } })), [before, elsewhere]);
  assert.deepEqual(entries(find("relay", { session: "a", conversation: 1, here: { session: "a", conversation: 1 } })), [before]);
});

test("a message that a move or a fork copied is shown once", (t) => {
  const { user, find } = machine(t);
  for (const id of ["a", "b", "c"]) user(id, "the relay is copied", NOON);
  user("a", "another relay", NOON + 1);
  assert.equal(find("relay").hits.length, 2);
});

test("whatever is typed is a search, never a syntax error", (t) => {
  const { user, find } = machine(t);
  const said = user("a", 'the prompt cache: it\'s flushed (AND "kept") in src/ahp.ts, not lost');
  assert.equal(matchOf('"prompt cache" flush* AND'), '"prompt cache" AND "flush*" * AND "AND"');
  for (const query of ['"prompt cache" flush*', "src/ahp.ts", "it's", "AND kept", '"kept flushed', "(kept)", "NEAR(", "kept:", "^kept", "-kept"]) {
    const found = find(query);
    assert.deepEqual(entries(found), query === "NEAR(" ? [] : [said], query);
  }
  assert.deepEqual(find('"cache prompt"').hits, []);
});

test("an excerpt is the part around the word", () => {
  const text = `${"before ".repeat(100)}the batteries here${" after".repeat(100)}`;
  const excerpt = excerptOf(text, "battery");
  assert.match(excerpt, /^….*the batteries here.*…$/);
  assert.ok(excerpt.length < 330);
  assert.equal(excerptOf("short\n\n  text", "none"), "short text");
});

test("reads the messages around one, in its own conversation", (t) => {
  const { state, user, agent, put } = machine(t);
  const all = [user("a", "one"), agent("a", "two"), user("a", "three"), agent("a", "four"), user("a", "five")];
  user("a", "aside", NOON, { conversation: 2 });
  put("a", "pi.system", [{ role: "system", content: "system" }]);
  const read = (options) => readChat({ state, session: "a", ...options });
  assert.deepEqual(read({ entry: all[2], before: 1, after: 1 }).messages.map(({ entry, role, text }) => [entry, role, text]), [[all[1], "assistant", "two"], [all[2], "user", "three"], [all[3], "assistant", "four"]]);
  assert.deepEqual(read({ entry: all[2], before: 9, after: 9 }).messages.map(({ text }) => text), ["one", "two", "three", "four", "five"]);
  assert.throws(() => read({ entry: 999 }), /has no entry 999/);
  assert.throws(() => readChat({ state, session: "../a", entry: 1 }), /no session/);
  assert.deepEqual(answerRequest('{"method":"read","session":"no","entry":1}', { PI_DAEMON_STATE_DIR: state }), { error: "this machine has no session no" });
  assert.match(answerRequest("nonsense").error, /JSON/);
});

const HOSTS = [{ name: "here", local: true }, { name: "dev-1", local: false }, { name: "dev-2", local: false }, { name: "phone", local: false, search: false }];
const hit = (entry, score, at) => ({ session: "s", conversation: 1, entry, role: "user", at, title: "T", cwd: "/", excerpt: `hit ${entry}`, score });

test("the hosts: this one, the named ones, or all but those marked not to be searched", () => {
  const names = (hosts) => searchedHosts(hosts, HOSTS).map(({ name }) => name);
  assert.deepEqual(names(undefined), ["here"]);
  assert.deepEqual(names(["*"]), ["here", "dev-1", "dev-2"]);
  assert.deepEqual(names(["dev-*"]), ["dev-1", "dev-2"]);
  assert.deepEqual(names(["phone"]), ["phone"]);
  assert.throws(() => names(["nowhere"]), /no host/);
});

test("the hosts' hits are one list, and a host that fails is named without losing the rest", async () => {
  const asked = [];
  const ask = async (host, request) => {
    asked.push([host.name, request]);
    if (host.name === "dev-2") throw new Error("cannot be reached over SSH");
    return host.local ? { hits: [hit(1, -2, "2026-12-01"), hit(2, -1, "2026-12-03")], more: false } : { hits: [hit(3, -1.5, "2026-12-02")], more: false, waiting: 2, sessions: 4 };
  };
  const here = { session: "s", conversation: 1 };
  const found = await searchFleet({ query: "x", hosts: ["*"], here }, { all: HOSTS, ask });
  assert.deepEqual(found.hits.map(({ host, entry, score }) => [host, entry, score]), [["here", 1, undefined], ["dev-1", 3, undefined], ["here", 2, undefined]]);
  assert.deepEqual(found.incomplete, ["dev-1: some sessions are not read yet; search again in a moment", "dev-2: cannot be reached over SSH"]);
  assert.deepEqual(asked.map(([name, request]) => [name, request.here]), [["here", here], ["dev-1", undefined], ["dev-2", undefined]]);
  const newest = await searchFleet({ query: "x", hosts: ["*"], newest: true, limit: 2 }, { all: HOSTS, ask });
  assert.deepEqual([newest.hits.map(({ entry }) => entry), newest.more], [[2, 3], true]);
  await assert.rejects(searchFleet({ query: "x", hosts: ["dev-2"] }, { all: HOSTS, ask }), /cannot be reached/);
  assert.equal((await readFleetChat({ host: "dev-1", session: "s", entry: 3 }, { all: HOSTS, ask })).host, "dev-1");
});

test("a host is asked in a process of its own; over SSH what is asked is never in the command", async (t) => {
  const { state, user } = machine(t);
  user("a", "the relay");
  const before = process.env.PI_DAEMON_STATE_DIR;
  process.env.PI_DAEMON_STATE_DIR = state;
  t.after(() => (before === undefined ? delete process.env.PI_DAEMON_STATE_DIR : (process.env.PI_DAEMON_STATE_DIR = before)));
  assert.equal((await askHost(HOSTS[0], { method: "search", query: "relay" })).hits.length, 1);
  await assert.rejects(askHost(HOSTS[0], { method: "search", query: "" }), /needs a word/);

  const started = [];
  const start = (code, out, err) => (command, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    started.push({ command, args, input: child.stdin });
    child.stdout.end(out);
    child.stderr.end(err);
    setTimeout(() => child.emit("close", code), 10);
    return child;
  };
  const request = { method: "search", query: "$(rm -rf /)" };
  assert.deepEqual(await askHost(HOSTS[1], request, { start: start(0, '{"hits":[]}', "") }), { hits: [] });
  assert.equal(started[0].command, "ssh");
  assert.deepEqual(started[0].args.slice(-3), ["--", "dev-1", "pi-fleet chats"]);
  assert.deepEqual(JSON.parse(started[0].input.read()), request);
  await assert.rejects(askHost(HOSTS[1], request, { start: start(255, "", "ssh: timed out") }), /^Error: cannot be reached over SSH$/);
  await assert.rejects(askHost(HOSTS[1], request, { start: start(1, "", "Error: no module\n\nNode.js v22") }), /cannot search chats yet/);
});

test("the tools are found, not declared, and answer programs with what they found", async () => {
  const asked = [];
  const ask = async (host, request) => {
    asked.push(request);
    return request.method === "read" ? { session: "s", conversation: 1, title: "T", messages: [] } : { hits: [hit(1, -1, "2026-12-01")], more: false };
  };
  const { extension } = createChatSearch({ all: () => HOSTS, ask });
  assert.equal(extension.namespace.name, "chats");
  const [search, read] = extension.tools;
  for (const tool of extension.tools) {
    assert.equal(tool.deferred, true);
    assert.match(tool.name, /^chats__/);
  }
  const api = { conversationId: 4, env: { exec: async (_command, { onOutput }) => (onOutput("sess\n", undefined, { stream: "stdout" }), { ok: true, value: { exitCode: 0 } }) } };
  const result = await search.execute({ query: "x", where: "this chat" }, api, {});
  assert.deepEqual(JSON.parse(result.output[0].text), result.structuredOutput);
  assert.equal(result.structuredOutput.hits[0].host, "here");
  assert.deepEqual(asked[0], { method: "search", query: "x", session: "sess", conversation: 4, here: { session: "sess", conversation: 4 } });
  await search.execute({ query: "x", where: "everywhere" }, api, {});
  assert.equal(asked.length, 4);
  assert.deepEqual((await read.execute({ session: "s", entry: 1 }, api, {})).structuredOutput.host, "here");
});

test("/search: its options, its report, and how it is used when it cannot be", async () => {
  const now = NOON;
  assert.deepEqual(parseSearchArgs('"prompt cache" don\'t --since 2d --new --max 3', now), { query: '"prompt cache" don\'t', hosts: ["*"], limit: 3, newest: true, since: now - 2 * 86_400_000 });
  assert.deepEqual(parseSearchArgs("'\"prompt cache\" flush*' --here --user"), { query: '"prompt cache" flush*', limit: 10, role: "user" });
  assert.deepEqual(parseSearchArgs("x --host dev-1,dev-2").hosts, ["dev-1", "dev-2"]);
  for (const bad of ["", "--here", "x --max none", "x --nothing", "x --host"]) assert.throws(() => parseSearchArgs(bad), Error, bad);
  const report = searchReport({ hits: [{ ...hit(7, 0, new Date(now - 3 * 3_600_000).toISOString()), host: "dev-1", excerpt: "# a *word* `x`" }], more: true, incomplete: ["dev-2: off"] }, now);
  assert.equal(report, "**T** on dev-1, 3h ago · `s` 7\n\\# a \\*word\\* \\`x\\`\n\nThere is more: add a word, or `--max`.\n\nNot searched:\n- dev-2: off");
  assert.equal(searchReport({ hits: [], more: false }), "Nothing found.");
  const notices = [];
  const { commands } = createChatSearch({ all: () => HOSTS, ask: async () => ({ hits: [], more: false }) });
  await commands.search.run("x", { notify: (text) => notices.push(text) });
  await commands.search.run("", { notify: (text) => notices.push(text) });
  assert.equal(notices[0], "Nothing found.");
  assert.match(notices[1], /what should be searched for\?[\s\S]*\/search WORDS/);
});
