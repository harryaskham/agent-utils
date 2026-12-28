// Widgets (bd-b26e10): the store every session's server shares, what an open page is told, the
// server's answers, and a widget as Chromium runs it, where there is one.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { documentOf } from "../widgets/document.mjs";
import { browserOf } from "../widgets/look.mjs";
import { applyPatch, patchOf } from "../widgets/patch.mjs";
import { pageHtml } from "../widgets/server.mjs";
import { Widgets } from "../widgets/store.mjs";

const PAGE = "<!doctype html><p id=n>nothing</p>";

function place(t) {
  const dir = mkdtempSync(join(tmpdir(), "widgets-"));
  const opened = [];
  t.after(() => {
    for (const widgets of opened) widgets.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = (session) => {
    const widgets = new Widgets(dir, session);
    opened.push(widgets);
    return widgets;
  };
  return { dir, open };
}

/** The server as a host runs it. */
function serve(t, dir, env = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../widgets/server.mjs", import.meta.url))], {
    env: { ...process.env, WIDGETS_DIR: dir, PI_DAEMON_SESSION_ID: "s1", ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const waiting = new Map();
  let last = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  const ask = (method, params) =>
    new Promise((resolve) => {
      waiting.set((last += 1), resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: last, method, params })}\n`);
    });
  const call = async (name, args) => (await ask("tools/call", { name, arguments: args })).result;
  return { ask, call };
}

test("a state changes by merge patches, and a patch is what makes one state into another", () => {
  assert.deepEqual(applyPatch({ a: 1, b: { c: 2, d: 3 } }, { b: { c: null, e: [1] }, f: "x" }), { a: 1, b: { d: 3, e: [1] }, f: "x" });
  assert.deepEqual(applyPatch({ a: [1, 2] }, { a: [3] }), { a: [3] });
  // A key like `__proto__` is a key.
  const odd = applyPatch({}, JSON.parse('{"__proto__":{"polluted":1}}'));
  assert.equal({}.polluted, undefined);
  assert.equal(JSON.stringify(odd), '{"__proto__":{"polluted":1}}');
  const before = { cards: { a: { at: 1, by: "me" }, b: { at: 2 } }, open: true, list: [1] };
  for (const after of [before, { cards: { b: { at: 3 }, c: {} }, list: [1, 2] }, {}, { cards: 4, open: undefined }]) {
    const patch = patchOf(before, after);
    assert.deepEqual(patch === undefined ? before : applyPatch(before, patch), JSON.parse(JSON.stringify(after)));
  }
  assert.equal(patchOf(before, structuredClone(before)), undefined);
});

test("a widget is known by its name: this session's own, and another's after the chat went on elsewhere", (t) => {
  const { open } = place(t);
  const one = open("s1");
  const two = open("s2");
  const made = one.make({ name: " Sales  board ", words: "Nine cards", html: PAGE, height: 300, state: { n: 1 } });
  assert.deepEqual([made.name, made.version], ["Sales board", 1]);
  // The same name again is its next version, with the state it had.
  assert.deepEqual(one.make({ name: "Sales board", words: "Ten cards", html: `${PAGE}2`, state: { m: 2 } }), { ...made, version: 2 });
  assert.deepEqual(one.open(made.id), { name: "Sales board", version: 2, revision: 2, html: `${PAGE}2`, state: { n: 1, m: 2 }, height: 300 });
  assert.equal(one.read(made.id, 1).html, PAGE);
  // Another session finds it until it has one of that name itself, and making that changes nobody's.
  assert.equal(two.named("Sales board").id, made.id);
  const own = two.make({ name: "Sales board", words: "x", html: "<p>" });
  assert.notEqual(own.id, made.id);
  assert.equal(two.named("Sales board").id, own.id);
  assert.equal(one.named("Sales board").id, made.id);
  assert.throws(() => one.named("Other"), /There is no widget "Other"\. This session has: Sales board\./);
  assert.throws(() => open("s3").named("Other"), /make creates one/);
});

test("an edit applies whole or not at all", (t) => {
  const widgets = place(t).open("s1");
  const { id } = widgets.make({ name: "w", words: "words", html: "<b>one</b><i>two</i><i>two</i>" });
  assert.equal(widgets.edit("w", [{ old: "one", new: "1" }, { old: "<b>1", new: "<b>$&" }]).version, 2);
  assert.deepEqual(widgets.read(id), { version: 2, html: "<b>$&</b><i>two</i><i>two</i>", words: "words" });
  assert.throws(() => widgets.edit("w", [{ old: "<b>", new: "<u>" }, { old: "two", new: "2" }]), /Edit 2: its old text is in the widget 2 times/);
  assert.throws(() => widgets.edit("w", [{ old: "none", new: "" }]), /0 times/);
  assert.equal(widgets.read(id).version, 2);
  assert.throws(() => widgets.make({ name: "w", words: " ", html: "x" }), /words are missing/);
  assert.throws(() => widgets.make({ name: "w", words: "x", html: "x".repeat(2 ** 21 + 1) }), /at most 2 MiB/);
  assert.throws(() => widgets.change(id, { big: "x".repeat(2 ** 20) }), /at most 1 MiB/);
  assert.deepEqual(widgets.state(id), { state: {}, revision: 0 });
});

test("an open page is told what changed, by whichever session's server", async (t) => {
  const { open } = place(t);
  const mine = open("s1");
  const other = open("s2");
  const { id } = mine.make({ name: "w", words: "x", html: PAGE });
  const at = { version: 1, revision: 0, waitMs: 10_000 };
  const started = Date.now();
  const first = mine.watch(id, at);
  mine.change(id, { a: 1 });
  assert.deepEqual(await first, { version: 1, revision: 1, patches: [{ a: 1 }] });
  const second = mine.watch(id, { ...at, revision: 1 });
  other.change(id, { b: 2 });
  assert.deepEqual(await second, { version: 1, revision: 2, patches: [{ b: 2 }] });
  assert.ok(Date.now() - started < 5_000);
  // What it lacks at once; the state whole where it was away for long; nothing when nothing is new.
  assert.deepEqual((await mine.watch(id, at)).patches, [{ a: 1 }, { b: 2 }]);
  for (let n = 0; n < 501; n += 1) mine.change(id, { n });
  assert.deepEqual(await mine.watch(id, at), { version: 1, revision: 503, state: { a: 1, b: 2, n: 500 } });
  assert.deepEqual(await mine.watch(id, { version: 1, revision: 503, waitMs: 20 }), { version: 1, revision: 503, patches: [] });
  const stop = new AbortController();
  const stopped = mine.watch(id, { version: 1, revision: 503, waitMs: 60_000, signal: stop.signal });
  stop.abort();
  assert.deepEqual((await stopped).patches, []);
  // What went wrong is the newest version's.
  mine.report(id, 1, "x is not defined");
  mine.report(id, 1, "x is not defined");
  assert.deepEqual(other.errors(id), ["x is not defined"]);
  mine.edit("w", [{ old: "nothing", new: "something" }]);
  other.report(id, 1, "late");
  assert.deepEqual(mine.errors(id), []);
});

test("the server offers the agent its tools and the page its own, and says what is wrong in words", async (t) => {
  const { ask, call } = serve(t, place(t).dir, { WIDGETS_BROWSER: "" });
  assert.deepEqual((await ask("initialize", { protocolVersion: "2025-06-18" })).result.capabilities, { tools: {}, resources: {} });
  const { tools } = (await ask("tools/list")).result;
  const forPage = tools.filter((tool) => tool._meta?.ui.visibility !== undefined);
  assert.deepEqual(forPage.map((tool) => [tool.name, tool._meta.ui.visibility]), ["open", "watch", "change", "report"].map((name) => [name, ["app"]]));
  assert.deepEqual(tools.filter((tool) => !forPage.includes(tool)).map((tool) => [tool.name, tool._meta?.ui.resourceUri]), [
    ["make", "ui://widgets/page"],
    ["show", "ui://widgets/page"],
    ["edit", undefined],
    ["read", undefined],
    ["state", undefined],
    ["change_state", undefined],
  ]);
  assert.doesNotMatch(tools[0].description, /`look`/, "without a browser there is nothing to look with");

  const made = await call("make", { name: "Counter", words: "0 clicks", html: PAGE });
  assert.deepEqual([made.content, made.structuredContent.title, made.structuredContent.version], [[{ type: "text", text: "0 clicks" }], "Counter", 1]);
  const { id } = made.structuredContent;
  assert.equal((await call("open", { id })).structuredContent.html, PAGE);
  assert.deepEqual((await call("change", { id, patch: { n: 2 } })).structuredContent, { revision: 1 });
  assert.equal((await call("change_state", { widget: "Counter", patch: { m: 1 } })).content[0].text, "Changed.");
  await call("report", { id, version: 1, text: "oops" });
  assert.deepEqual(JSON.parse((await call("state", { widget: "Counter" })).content[0].text), { state: { n: 2, m: 1 }, version: 1, errors: ["oops"] });
  assert.equal((await call("show", { widget: "Counter" })).structuredContent.id, id);
  for (const [name, args, why] of [
    ["make", { name: "x", html: "y" }, "words is missing."],
    ["make", { name: "x", words: "w", html: "y", height: 5 }, "height is 80 to 1200."],
    ["edit", { widget: "Counter", edits: [{ old: "a" }] }, "edits: new is missing."],
    ["change_state", { widget: "Counter", patch: [] }, "patch must be an object."],
    ["read", { widget: "Counter", page: 1 }, "There is no page. It takes widget, version."],
    ["read", { widget: "Counter", version: 3 }, '"Counter" has versions 1 to 1.'],
    ["open", { id: "w_none" }, "This widget is not on this machine."],
  ]) {
    const answer = await call(name, args);
    assert.deepEqual([answer.isError, answer.content[0].text], [true, why]);
  }
  assert.equal((await ask("tools/call", { name: "look", arguments: {} })).error.code, -32602);
  const { contents } = (await ask("resources/read", { uri: "ui://widgets/page" })).result;
  assert.equal(contents[0].mimeType, "text/html;profile=mcp-app");
  assert.equal(contents[0].text, pageHtml());
  assert.deepEqual(Object.keys(contents[0]._meta.ui.csp), ["resourceDomains"], "a page fetches no data");
  assert.doesNotMatch(contents[0].text, /\/\*(?:PATCH|INSIDE|DOCUMENT)\*\//);
});

test("a widget's document keeps its doctype and gives nothing of its state to the parser", () => {
  const html = documentOf("  <!DOCTYPE html>\n<p>x", "function () {\n}", { state: { a: "</script><b>" } });
  assert.match(html, /^ {2}<!DOCTYPE html><script>/);
  assert.equal(html.split("</script>").length, 2);
  assert.match(html, /"lines":1/);
  assert.match(documentOf("<p>x", "f", {}), /^<!doctype html><script>/);
});

test("a widget passes on the Escape it has no use for, and moves the keyboard only within itself", { skip: browserOf() === undefined && "no Chromium here", timeout: 240_000 }, async (t) => {
  const { call } = serve(t, place(t).dir);
  // (Opened alone, as the agent looks at it, a widget is its own parent, and what it sends goes to itself.)
  const html = `<!doctype html><input id="field"><p>Text</p><script>
    let uses = true;
    const send = window.postMessage;
    window.postMessage = (data, to) => { if (data.widget?.escape) console.error(uses ? "passed on what it used" : "passed on"); send.call(window, data, to); };
    const press = (key) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    addEventListener("keydown", (event) => { if (uses) event.preventDefault(); });
    press("Escape");
    setTimeout(() => { uses = false; press("Escape"); press("a"); }, 200);
    document.hasFocus = () => false;
    field.focus();
    if (document.activeElement === field) console.error("took the keyboard");
    document.hasFocus = () => true;
    field.focus();
    if (document.activeElement !== field) console.error("cannot move it within itself");
  </script>`;
  await call("make", { name: "keys", words: "x", html });
  const { text } = (await call("look", { widget: "keys", width: 390 })).content[0];
  assert.equal(text.split("passed on").length, 2, text);
  assert.doesNotMatch(text, /passed on what it used|took the keyboard|cannot move it/);
});

test("the agent sees its widget as it looks, and what went wrong in it", { skip: browserOf() === undefined && "no Chromium here", timeout: 240_000 }, async (t) => {
  const { call } = serve(t, place(t).dir);
  const html = `<!doctype html><body style="padding:20px"><p id="n"></p><div style="height:400px"></div><script>
    pi.watch((state) => { n.textContent = state.word; });
    if (pi.state.word !== "hello" || pi.state !== pi.state) console.error("not the state");
    try { (function () { "use strict"; pi.state.word = "other"; })(); } catch { console.error("read only"); }
    fetch("https://example.com/").catch(() => console.error("no network"));
    n.missing.x;
  </script>`;
  await call("make", { name: "w", words: "x", html, state: { word: "hello" } });
  const [words, picture] = (await call("look", { widget: "w", width: 390 })).content;
  assert.equal(picture.mimeType, "image/jpeg");
  assert.deepEqual([...Buffer.from(picture.data, "base64").subarray(0, 2)], [0xff, 0xd8]);
  assert.match(words.text, /^390 × 4\d\d\./);
  assert.match(words.text, /Cannot read properties of undefined/);
  assert.match(words.text, /no network/);
  assert.match(words.text, /read only/);
  assert.doesNotMatch(words.text, /not the state/);
  await call("make", { name: "tall", words: "x", html: "<div style='height:500px;width:900px'></div>", height: 200 });
  assert.match((await call("look", { widget: "tall" })).content[0].text, /It is 900 wide and scrolls sideways\.\nIts content is 500 tall, in a height of 200: it scrolls\.\nNo errors\./);
});
