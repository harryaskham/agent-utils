// ag's Suplex plugin (ag.mjs). What stands after a tab, which tabs are things and what is
// said of them is tested with nothing else. The rest runs against a Suplex daemon of the
// test's own (a temporary directory, a private socket) and a dash of the test's own making:
// a server that says what `ag dash` 0.12.0 says of itself (`/api/state`, and its feed's
// `summary`), as the test tells it to. No real `ag dash` is begun: one reads its node's
// agents, which are a person's. Where there is no Suplex, those tests are skipped, and say so.
//
//   node --test ag/suplex/ag.test.mjs
//
//   SUPLEX_BIN    the `suplex` command (else `suplex` on the PATH)
//   SUPLEX_SDK    Suplex's SDK for JavaScript: the path of its sdk/js/index.js (else
//                 `suplex-sdk`, where Node finds it)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compact, edits, entity, idOf, marks, pageOf, shown, TABS } from "./ag.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const suplexBin = process.env.SUPLEX_BIN ?? "suplex";
/** What the SDK is imported by: a file's address, or its name where Node finds it. */
const sdkAt = process.env.SUPLEX_SDK ? pathToFileURL(process.env.SUPLEX_SDK).href : "suplex-sdk";
const sdk = await import(sdkAt).catch(() => null);
const hasSuplex = sdk !== null && spawnSync(suplexBin, ["--version"], { encoding: "utf8" }).status === 0;
/** Why a test that needs a Suplex daemon is skipped. */
const without = "no Suplex here (SUPLEX_BIN, SUPLEX_SDK)";

let dir;
let env;
const children = [];
const programs = [];
const servers = [];

async function until(what, holds, seconds = 20) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const held = await holds();
    if (held) return held;
    if (Date.now() > end) throw new Error(`waited ${seconds} s for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A dash of the test's own making: `{url, state, summary(said), drop(), asked}`. Its state is what the test sets. */
async function dash(port = 0, first = () => {}) {
  const one = { state: { mail: { enabled: true }, sessions: { enabled: true }, switchboard: { enabled: true }, choices: { actionable: 0 }, doctor: { counts: { error: 0, warn: 0, offline: 0, ok: 1 }, status: "ok" } }, asked: [], feeds: new Set() };
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://x");
    one.asked.push(pathname);
    if (pathname === "/api/state") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(one.state));
    if (pathname === "/api/events") {
      // (As the real one begins its feed: with a summary of what it has, at once.)
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`event: summary\nretry: 2000\ndata: ${JSON.stringify({ actionable: one.state.choices.actionable, doctor: one.state.doctor })}\n\n`);
      one.feeds.add(response);
      return request.on("close", () => one.feeds.delete(response));
    }
    if (pathname === "/") return response.writeHead(200, { "content-type": "text/html" }).end("<title>ag</title>");
    return response.writeHead(404).end();
  });
  first(one.state);
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  servers.push(server);
  one.server = server;
  one.url = `http://127.0.0.1:${server.address().port}`;
  one.summary = (said) => {
    for (const feed of one.feeds) feed.write(`event: summary\nretry: 2000\ndata: ${JSON.stringify(said)}\n\nevent: choices\ndata: {"choices":[]}\n\n`);
  };
  one.drop = async () => {
    for (const feed of one.feeds) feed.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return one;
}

/** The plugin, begun as a node's unit begins it: once it is at the door. */
async function plugin(name, more = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `const sdk = await import(${JSON.stringify(sdkAt)}); await (await import(${JSON.stringify(pathToFileURL(join(here, "ag.mjs")).href)})).run(sdk);`], {
    env: { ...env, AG_NAME: name, ...more },
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(child);
  child.said = "";
  child.stderr.on("data", (bytes) => (child.said += bytes));
  await until(`${name} at the door`, () => child.said.includes("at the daemon's door"));
  return child;
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "ag-suplex-"));
  if (!hasSuplex) return;
  await writeFile(join(dir, "config.yaml"), "listen: []\n");
  env = { PATH: process.env.PATH, HOME: dir, XDG_RUNTIME_DIR: join(dir, "run"), SUPLEX_SOCKET: join(dir, "suplex.sock"), SUPLEX_BIN: suplexBin, SUPLEX_SETTINGS: join(dir, "client.yaml") };
  if (process.env.SUPLEX_SDK_BIN) env.SUPLEX_SDK_BIN = process.env.SUPLEX_SDK_BIN;
  children.push(spawn(suplexBin, ["--config", join(dir, "config.yaml"), "--socket", env.SUPLEX_SOCKET, "daemon", "--state-dir", join(dir, "state"), "--master", "none", "--node", "testnode"], { env, stdio: "ignore" }));
  await until("the daemon's socket", () => existsSync(env.SUPLEX_SOCKET));
});

after(async () => {
  await Promise.all(programs.map((suplex) => suplex.end()));
  await Promise.all(
    children.map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return null;
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return gone;
    }),
  );
  for (const server of servers) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function person() {
  const suplex = await sdk.connect({ env });
  programs.push(suplex);
  const session = await suplex.session({ actor: { kind: "person", label: "test" } });
  await session.untilConnected();
  return session;
}
/** The tabs a client lists, in their order: `[title, detail, activity, url]`. */
const listed = async (session, at) => {
  const all = (await session.call("tree.get", { at, depth: 16 }).catch(() => ({ entities: [] }))).entities;
  const by = new Map(all.map((one) => [one.id, one]));
  return (by.get("tabs")?.children ?? []).map((id) => [by.get(id)?.title, by.get(id)?.state?.detail, by.get(id)?.state?.activity, by.get(id)?.state?.url]);
};

test("what stands after a tab is what the dash's badge says, and the tabs it hides are no things", () => {
  const idle = Object.fromEntries(TABS.map(([tab]) => [tab, { activity: "idle" }]));
  assert.deepEqual(marks({}), idle);
  assert.deepEqual(marks(undefined), idle);
  // (As the dash's feed says it, and as its whole state does.)
  assert.deepEqual(marks({ actionable: 2 }).choices, { detail: "2 waiting", activity: "blocked" });
  assert.deepEqual(marks({ choices: { actionable: 1 } }).choices, { detail: "1 waiting", activity: "blocked" });
  assert.deepEqual(marks({ actionable: -1 }).choices, { activity: "idle" });
  const health = (counts) => marks({ doctor: { counts } }).health;
  assert.deepEqual(health({ error: 1, warn: 4, offline: 2 }), { detail: "1 error", activity: "error" });
  assert.deepEqual(health({ error: 3 }), { detail: "3 errors", activity: "error" });
  assert.deepEqual(health({ error: 0, warn: 1, offline: 2 }), { detail: "1 warning", activity: "idle" });
  assert.deepEqual(health({ warn: 2 }), { detail: "2 warnings", activity: "idle" });
  assert.deepEqual(health({ error: 0, warn: 0, offline: 2 }), { detail: "2 offline", activity: "idle" });
  assert.deepEqual(health({ error: 0, warn: 0, offline: 0, ok: 5 }), { activity: "idle" });
  const all = marks({ mail: { idle_pending: 5, pending: 7 }, loops: { loops: 2, goals: 1 }, switchboard: { calls: 1, routed: 4 }, images: { images: 1234 }, audio: { clips: 12345 }, canvases: { canvases: 7 } });
  assert.deepEqual(all.mail, { detail: "5 held", activity: "blocked" });
  assert.deepEqual(marks({ mail: { idle_pending: 0, pending: 3 } }).mail, { detail: "3 held", activity: "idle" });
  assert.deepEqual([all.loops.detail, all.switchboard.detail, all.images.detail, all.audio.detail, all.canvases.detail], ["3", "on call", "1.2k", "12k", "7"]);
  assert.equal(marks({ switchboard: { calls: 0, routed: 4 } }).switchboard.detail, "4");
  assert.deepEqual([all.sessions, all.tts], [{ activity: "idle" }, { activity: "idle" }]);
  assert.deepEqual([compact(999), compact(1000), compact(9999), compact(10000)], ["999", "1.0k", "10.0k", "10k"]);
  // (What is no count is none: a number below nothing, a word.)
  assert.equal(marks({ loops: { loops: 2, goals: -1 } }).loops.detail, "2");
  assert.deepEqual(marks({ loops: { loops: "many" }, images: { images: null } }), idle);

  const titles = (state) => shown(state).map(([, title]) => title);
  assert.deepEqual(titles({ mail: { enabled: true }, sessions: { enabled: true }, switchboard: { enabled: true } }), ["Choices", "Health", "Mail", "Sessions", "Loops", "TTS", "Switchboard", "Images", "Audio", "Canvases"]);
  assert.deepEqual(titles({ sessions: { enabled: true }, switchboard: { enabled: true } }), ["Choices", "Health", "Sessions", "Loops", "TTS", "Switchboard", "Images", "Audio", "Canvases"]);
  assert.deepEqual(titles({ sessions: { enabled: false } }), ["Choices", "Health", "Loops", "TTS", "Images", "Audio", "Canvases"]);
  assert.deepEqual(titles(undefined).length, 7);
  assert.deepEqual([idOf("health"), pageOf("http://box:7795", "health")], ["t_health", "http://box:7795/#health"]);
});

test("what is said of the tabs is what is other than it was, and nothing where nothing is", () => {
  const things = (mark) => shown({}).map((tab) => entity("http://box:7795", tab, mark[tab[0]]));
  const said = new Map();
  const first = things(marks({}));
  // At first: every tab, their order, and that it now knows what it has.
  const begun = edits(said, null, first, false);
  assert.deepEqual([begun.put.length, begun.ended, begun.order, begun.unsure], [7, [], [{ parent: "tabs", children: first.map((one) => one.id) }], null]);
  for (const one of begun.put) said.set(one.id, JSON.stringify(one));
  const order = first.map((one) => one.id).join(" ");
  // The same again: nothing. (And before it has said that it knows what it has, that alone.)
  assert.equal(edits(said, order, things(marks({})), true), null);
  assert.deepEqual(edits(said, order, things(marks({})), false), { unsure: null });
  // One tab other than it was: that one alone, no order, and nothing of what it knows.
  const waits = edits(said, order, things(marks({ actionable: 3 })), true);
  assert.deepEqual(Object.keys(waits), ["put", "ended"]);
  assert.deepEqual([waits.put.map((one) => [one.id, one.state.detail]), waits.ended], [[["t_choices", "3 waiting"]], []]);
  // One that is no more: gone, and the order of the rest.
  const fewer = edits(said, order, first.slice(1), true);
  assert.deepEqual([fewer.put, fewer.ended, fewer.order[0].children.length], [[], ["t_choices"], 6]);
});

test("the dash's tabs are things in every client's list, read once and never after: nothing stands after a tab, and the dash's feed is not joined", async (t) => {
  if (!hasSuplex) return t.skip(without);
  // Begun before its dash is there: found when it is.
  const port = await new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  const child = await plugin("plain", { AG_URL: `http://127.0.0.1:${port}` });
  const session = await person();
  const at = "plain@testnode";
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await listed(session, at), []);
  const ag = await dash(port, (state) => {
    state.choices.actionable = 2;
    state.switchboard.enabled = false;
  });
  const page = (tab) => `${ag.url}/#${tab}`;
  assert.deepEqual(await until("its tabs", async () => ((await listed(session, at)).length === 9 ? listed(session, at) : null)), [
    ["Choices", undefined, "idle", page("choices")],
    ["Health", undefined, "idle", page("health")],
    ["Mail", undefined, "idle", page("mail")],
    ["Sessions", undefined, "idle", page("sessions")],
    ["Loops", undefined, "idle", page("loops")],
    ["TTS", undefined, "idle", page("tts")],
    ["Images", undefined, "idle", page("images")],
    ["Audio", undefined, "idle", page("audio")],
    ["Canvases", undefined, "idle", page("canvases")],
  ]);
  // (A dash whose feed is followed reads the fleet's questions every 20 s: it is not followed unless asked for.)
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(ag.asked, ["/api/state"]);
  assert.ok(child.said.includes("ag: its dash is read"), child.said);
  // And one begun with its dash there reads it once, and not again a moment later.
  ag.asked.length = 0;
  await plugin("again", { AG_URL: ag.url });
  await until("its tabs", async () => (await listed(session, "again@testnode")).length === 9);
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.deepEqual(ag.asked, ["/api/state"]);
});

test("asked for (AG_MARKS=1), what stands after a tab follows the dash's own feed", async (t) => {
  if (!hasSuplex) return t.skip(without);
  const ag = await dash();
  ag.state.choices.actionable = 2;
  await plugin("ag", { AG_URL: ag.url, AG_MARKS: "1" });
  const session = await person();
  const at = "ag@testnode";
  const page = (tab) => `${ag.url}/#${tab}`;
  assert.deepEqual(await until("its tabs", async () => ((await listed(session, at)).length === 10 ? listed(session, at) : null)), [
    ["Choices", "2 waiting", "blocked", page("choices")],
    ["Health", undefined, "idle", page("health")],
    ["Mail", undefined, "idle", page("mail")],
    ["Sessions", undefined, "idle", page("sessions")],
    ["Loops", undefined, "idle", page("loops")],
    ["TTS", undefined, "idle", page("tts")],
    ["Switchboard", undefined, "idle", page("switchboard")],
    ["Images", undefined, "idle", page("images")],
    ["Audio", undefined, "idle", page("audio")],
    ["Canvases", undefined, "idle", page("canvases")],
  ]);
  // A place, with no list of where a person went from it; and the schema says so to a client.
  const all = (await session.call("tree.get", { at, depth: 16 })).entities;
  const health = all.find((one) => one.id === "t_health");
  assert.deepEqual([health.kind, health.level, health.parent, health.state], ["tab", "tab", "tabs", { url: page("health"), title: "Health", named: true, activity: "idle" }]);
  assert.equal((await session.call("backend.list", {})).backends.find((one) => one.at === at).schema.kinds.tab.stays, true);
  // A pane of one is a page a client loads itself, at the tab.
  const opened = await session.call("view.open", { at, id: "t_health", viewer: { device: "d_test", node: "testnode" }, classes: ["url"] });
  assert.deepEqual(opened.offers.map((offer) => [offer.class, offer.endpoint]), [["url", page("health")]]);

  // What the feed says is what stands after a tab: a question answered, a node in error.
  ag.summary({ actionable: 0, doctor: { counts: { error: 1, warn: 0, offline: 0 }, status: "error" }, mail: { idle_pending: 4, pending: 4 }, images: { images: 12 } });
  const after = await until("what the feed said", async () => ((await listed(session, at))[1][1] === "1 error" ? listed(session, at) : null));
  assert.deepEqual(after.slice(0, 3).concat([after[7]]), [
    ["Choices", undefined, "idle", page("choices")],
    ["Health", "1 error", "error", page("health")],
    ["Mail", "4 held", "blocked", page("mail")],
    ["Images", "12", "idle", page("images")],
  ]);
  // The same said again is nothing said: no thing is other than it was. (Its revision is what would move.)
  const revs = async () => (await session.call("tree.get", { at, depth: 16 })).entities.map((one) => one.rev).join(" ");
  const was = await revs();
  ag.summary({ actionable: 0, doctor: { counts: { error: 1, warn: 0, offline: 0 }, status: "error" }, mail: { idle_pending: 4, pending: 4 }, images: { images: 12 } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await revs(), was);
  // (Its state was read once, when the feed was joined: nothing is asked on a clock.)
  assert.equal(ag.asked.filter((path) => path === "/api/state").length, 1, ag.asked.join(" "));
});

test("a dash that hides Mail, Sessions and Switchboard has no such things; one whose feed is followed and goes is found again, and what it then shows is what there is", async (t) => {
  if (!hasSuplex) return t.skip(without);
  const ag = await dash();
  ag.state.mail.enabled = false;
  ag.state.sessions.enabled = false;
  ag.state.switchboard.enabled = false;
  const child = await plugin("quiet", { AG_URL: ag.url, AG_PAGES: "http://box.example:7795/", AG_MARKS: "1" });
  const session = await person();
  const at = "quiet@testnode";
  const titles = async () => (await listed(session, at)).map(([title]) => title);
  assert.deepEqual(await until("its tabs", async () => ((await titles()).length === 7 ? titles() : null)), ["Choices", "Health", "Loops", "TTS", "Images", "Audio", "Canvases"]);
  assert.equal((await listed(session, at))[0][3], "http://box.example:7795/#choices");

  // The dash goes: its tabs stay as they were. It comes back showing Mail and Sessions, with a question that waits.
  const port = new URL(ag.url).port;
  await ag.drop();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal((await titles()).length, 7);
  const back = await dash(Number(port), (state) => {
    state.switchboard.enabled = false;
    state.choices.actionable = 1;
  });
  const now = await until("the dash found again", async () => ((await titles()).length === 9 ? listed(session, at) : null), 40);
  assert.deepEqual(now.map(([title]) => title), ["Choices", "Health", "Mail", "Sessions", "Loops", "TTS", "Images", "Audio", "Canvases"]);
  assert.deepEqual(now[0].slice(0, 3), ["Choices", "1 waiting", "blocked"]);
  // And one that hides them again has them gone.
  back.state.mail.enabled = false;
  back.state.sessions.enabled = false;
  for (const feed of back.feeds) feed.destroy();
  assert.equal((await until("Sessions gone", async () => ((await titles()).length === 7 ? titles() : null), 40)).includes("Sessions"), false);
  assert.ok(!child.said.includes("Error"), child.said);
});

test("the contract's own check passes it", async (t) => {
  if (!hasSuplex) return t.skip(without);
  const ag = await dash();
  const socket = join(dir, "check.sock");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `const sdk = await import(${JSON.stringify(sdkAt)}); await (await import(${JSON.stringify(pathToFileURL(join(here, "ag.mjs")).href)})).run(sdk);`], {
    env: { ...env, SUPLEX_BACKEND_SOCKET: socket, AG_NAME: "checked", AG_URL: ag.url },
    stdio: "ignore",
  });
  children.push(child);
  // (Not waited for with the loop held: the dash the plugin reads is in this process.)
  const check = await new Promise((resolve) => {
    const run = spawn(suplexBin, ["backend", "check", "--listen", socket], { env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(run);
    const got = { stdout: "", stderr: "" };
    run.stdout.on("data", (bytes) => (got.stdout += bytes));
    run.stderr.on("data", (bytes) => (got.stderr += bytes));
    run.once("exit", (status) => resolve({ ...got, status }));
  });
  child.kill();
  const lines = check.stdout.split("\n");
  assert.equal(check.status, 0, lines.filter((line) => line.startsWith("FAIL")).join("\n") || check.stderr);
  const counted = /(\d+) passed, (\d+) failed/.exec(check.stdout);
  assert.ok(counted && Number(counted[1]) >= 15 && counted[2] === "0", lines.filter((line) => !line.startsWith("pass")).join("\n"));
});
