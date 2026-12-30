// Widgets (bd-b26e10): the store every session's server shares, what an open page is told, the
// server's answers, and a widget as Chromium runs it, where there is one.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { documentOf, partsHtml } from "../widgets/document.mjs";
import { browserOf, lookAt } from "../widgets/look.mjs";
import { applyPatch, applySet, patchOf, plainSet, setOf } from "../widgets/patch.mjs";
import { pageHtml } from "../widgets/server.mjs";
import { Widgets } from "../widgets/store.mjs";

const PAGE = "<!doctype html><p id=n>nothing</p>";
/** What makes and draws native parts is built: `npm ci && npm run build` in widgets/native, as CI and the package do. */
const DRAW = new URL("../widgets/dist/draw.js", import.meta.url);
const built = existsSync(DRAW);
const NATIVE = { skip: !built && "widgets/native is not installed and built" };
const LIST = `$/city = "Lisbon"
$/items = [{name: "Passport", done: false}, {name: "Charger", done: true}]
root = Column([
  Text("# Packing"),
  TextField("City", $/city, checks=[?required("Where to?")]),
  List(_template($/items, item)),
  Button(Text("Done"), action=Event("packed", {city: $/city, items: $/items}, userMessage="I have packed"), variant="primary")
])
item = CheckBox($name, $done)`;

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

test("a state changes by values at paths, and everybody else is told so in what A2UI can apply", () => {
  const before = { items: [{ n: 1 }, { n: 2 }], a: { x: 1 } };
  const same = structuredClone(before);
  for (const [set, plain, state] of [
    [{ "/items/1/done": true }, { "/items/1/done": true }, { items: [{ n: 1 }, { n: 2, done: true }], a: { x: 1 } }],
    // The end of a list by its number; a list that lost an item whole; what is made on the way as one value.
    [{ "/items/-": { n: 3 }, "/items/2/done": true }, { "/items/2": { n: 3 }, "/items/2/done": true }, { items: [{ n: 1 }, { n: 2 }, { n: 3, done: true }], a: { x: 1 } }],
    [{ "/items/0": null }, { "/items": [{ n: 2 }] }, { items: [{ n: 2 }], a: { x: 1 } }],
    [{ "/q/0/z": 1, "/a/x": null }, { "/q": { 0: { z: 1 } }, "/a/x": null }, { items: before.items, a: {}, q: { 0: { z: 1 } } }],
    [{ "/a~1b": 1 }, { "/a~1b": 1 }, { ...before, "a/b": 1 }],
    [{ "/": { k: 1 } }, { "/": { k: 1 } }, { k: 1 }],
  ]) {
    assert.deepEqual(plainSet(before, set), { state, set: plain });
    assert.deepEqual(applySet(before, set), state);
    assert.deepEqual(applySet(before, plain), state, "applied one by one it is the same");
  }
  assert.deepEqual(before, same, "it is not changed itself");
  for (const [set, why] of [[{ "/items/5": 1 }, /There is no \/items\/5: its list has 2/], [{ "/items/x": 1 }, /There is no/], [{ "/a/x/y": 1 }, /what should hold it is 1/], [{ a: 1 }, /is not a path/], [{ "/": [] }, /The whole state is an object/]]) assert.throws(() => applySet(before, set), why);
  assert.equal(JSON.stringify(applySet({}, { "/__proto__/polluted": 1 })), '{"__proto__":{"polluted":1}}');
  assert.equal({}.polluted, undefined);
  for (const patch of [{ a: { x: 2, y: { z: null, w: 1 } }, items: [1] }, { a: null }, { a: 3 }, {}]) assert.deepEqual(applySet(before, setOf(patch, before)), applyPatch(before, patch));
});

test("a widget is known by its name: this session's own, and another's after the chat went on elsewhere", (t) => {
  const { open } = place(t);
  const one = open("s1");
  const two = open("s2");
  const made = one.make({ name: " Sales  board ", words: "Nine cards", html: PAGE, height: 300, state: { n: 1 } });
  assert.deepEqual([made.name, made.version], ["Sales board", 1]);
  // The same name again is its next version, with the state it had.
  assert.deepEqual(one.make({ name: "Sales board", words: "Ten cards", html: `${PAGE}2`, state: { m: 2 } }), { ...made, version: 2 });
  assert.deepEqual(one.open(made.id), { name: "Sales board", version: 2, revision: 2, html: `${PAGE}2`, words: "Ten cards", state: { n: 1, m: 2 }, height: 300 });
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
  assert.throws(() => widgets.change(id, { patch: { big: "x".repeat(2 ** 20) } }), /at most 1 MiB/);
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
  mine.change(id, { patch: { a: 1 } });
  assert.deepEqual(await first, { version: 1, revision: 1, patches: [{ a: 1 }] });
  const second = mine.watch(id, { ...at, revision: 1 });
  other.change(id, { patch: { b: 2 } });
  assert.deepEqual(await second, { version: 1, revision: 2, patches: [{ b: 2 }] });
  assert.ok(Date.now() - started < 5_000);
  // What it lacks at once; the state whole where it was away for long; nothing when nothing is new.
  assert.deepEqual((await mine.watch(id, at)).patches, [{ a: 1 }, { b: 2 }]);
  for (let n = 0; n < 501; n += 1) mine.change(id, { patch: { n } });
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

test("native parts in words: what is chosen by its name, a name with its number, and a table on its own", NATIVE, async () => {
  const { compile, wordsOf } = await import("../widgets/dist/native.mjs");
  const ui = `$/pace = ["full"]
root = Column([
  Row([Card(Column([Text("Merged"), Text("14")])), Card(Column([Text("Failed"), Text("2")]))]),
  Tabs([{title: "Week", child: week}]),
  ChoicePicker("Pace", options=[{label: "Easy", value: "easy"}, {label: "Full speed", value: "full"}], value=$/pace),
  Text("The end")
])
week = Text("| day | runs |\\n|---|---|\\n| Mon | 12 |")`;
  assert.equal(wordsOf(compile(ui)), "Merged 14 · Failed 2\n\nWeek\n\n| day | runs |\n|---|---|\n| Mon | 12 |\n\nPace: Full speed\nThe end");
});

test("the server offers the agent its tools and the page its own, and says what is wrong in words", async (t) => {
  const { ask, call } = serve(t, place(t).dir, { WIDGETS_BROWSER: "" });
  assert.deepEqual((await ask("initialize", { protocolVersion: "2025-06-18" })).result.capabilities, { tools: {}, resources: {} });
  const { tools } = (await ask("tools/list")).result;
  const forPage = tools.filter((tool) => tool._meta?.ui.visibility !== undefined);
  assert.deepEqual(forPage.map((tool) => [tool.name, tool._meta.ui.visibility]), ["open", "watch", "change", "renderer", "report"].map((name) => [name, ["app"]]));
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
  assert.equal((await call("change_state", { widget: "Counter", set: { "/m": 1 } })).content[0].text, "Changed.");
  await call("report", { id, version: 1, text: "oops" });
  assert.deepEqual(JSON.parse((await call("state", { widget: "Counter" })).content[0].text), { state: { n: 2, m: 1 }, version: 1, errors: ["oops"] });
  assert.equal((await call("show", { widget: "Counter" })).structuredContent.id, id);
  for (const [name, args, why] of [
    ["make", { name: "x", words: "w" }, "Give it ui or html."],
    ["make", { name: "x", words: "w", html: "y", height: 5 }, "height is 80 to 1200."],
    ["edit", { widget: "Counter", edits: [{ old: "a" }] }, "edits: new is missing."],
    ["change_state", { widget: "Counter", set: [] }, "set must be an object."],
    ["change_state", { widget: "Counter", set: { m: 1 } }, '"m" is not a path: one starts with /, as /items/0/done.'],
    ["make", { name: "x", html: PAGE }, "words are missing: what the page shows, for where it cannot be opened."],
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
  assert.doesNotMatch(contents[0].text, /\/\*(?:PATCH|INSIDE|DOCUMENT)\*\/|<!--/);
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

test("native parts: the short form is made into A2UI, and what is wrong with it is said", NATIVE, async (t) => {
  const { ask, call } = serve(t, place(t).dir, { WIDGETS_BROWSER: "" });
  const { tools } = (await ask("tools/list")).result;
  assert.match(tools[0].description, /root = Column/);
  // (Some models send the body they do not use empty.)
  const made = await call("make", { name: "Lisbon", ui: LIST, html: "" });
  assert.equal(made.content[0].text, "Packing\nCity: Lisbon\n\n[ ] Passport\n[x] Charger\n\n(Done)");
  const { id } = made.structuredContent;
  const [message, ...more] = made._meta["org.a2ui/ui"].messages;
  assert.deepEqual(more, []);
  const { components, ...surface } = message.createSurface;
  assert.deepEqual([message.version, surface], ["1.0", {
    surfaceId: id,
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    dataModel: { city: "Lisbon", items: [{ name: "Passport", done: false }, { name: "Charger", done: true }] },
    metadata: { extensions: { agent_utils_shared: { id, uri: `a2ui://widgets/${id}`, version: 1, revision: 1, watch: "watch", change: "change" } } },
  }]);
  assert.equal(components.filter((part) => part.id === "root").length, 1);
  // The check of a field a Button sends is the Button's too.
  const partsOf = (kind) => components.filter((part) => part.component === kind);
  assert.deepEqual(partsOf("Button")[0]["@checks"], partsOf("TextField")[0]["@checks"]);
  assert.deepEqual(partsOf("Button")[0]["@checks"][0].message, "Where to?");
  // As it is now, at its address.
  await call("change_state", { widget: "Lisbon", set: { "/items/0/done": true } });
  const { contents } = (await ask("resources/read", { uri: `a2ui://widgets/${id}` })).result;
  assert.equal(contents[0].mimeType, "application/a2ui+json");
  const now = JSON.parse(contents[0].text);
  assert.deepEqual([now.length, now[0].createSurface.components, now[0].createSurface.dataModel.items[0].done, now[0].createSurface.metadata.extensions.agent_utils_shared.revision], [1, components, true, 2]);
  assert.match((await call("show", { widget: "Lisbon" })).content[0].text, /\[x\] Passport/);
  assert.equal((await call("read", { widget: "Lisbon" })).content[0].text, LIST);
  for (const [ui, why] of [
    ['root = Txt("a")', /'Txt' is not defined/],
    ["root = Column([a])", /non-existent component 'a'/],
    ['a = Text("x")', /There is no root/],
    ["root = Text($/x", /line \d+/i],
    ['$/a = "x"\nroot = TextField("A", $/a, checks=[?regex("(a+)+$", "no")])', /regex/i],
    ['$/a = ""\nroot = TextField("Password", $/a, variant="obscured")', /no place for a secret/],
    // An address is the agent's, and would be asked for with no press.
    ['$/of = [{at: "https://example.com/a.png"}]\nroot = Card(List(_template($/of, one)))\none = Image($at, "A")', /https:\/\/example\.com\/a\.png is not loaded/],
  ]) {
    const answer = await call("make", { name: "wrong", ui });
    assert.equal(answer.isError, true, ui);
    assert.match(answer.content[0].text, why);
  }
  assert.equal((await call("make", { name: "pictures", ui: 'root = Column([Image("data:image/png;base64,AA==", "A dot"), Image("https://cdn.jsdelivr.net/a.png", "A star")])' })).content[0].text, "A dot\nA star");
  assert.equal((await call("make", { name: "both", ui: LIST, html: PAGE, words: "x" })).content[0].text, "Give it ui or html, not both.");
  assert.match((await call("show", { widget: "wrong" })).content[0].text, /There is no widget "wrong"/, "what was refused is not kept");
  // The same name again as a page: an open widget of native parts reads its address, and finds that.
  await call("make", { name: "Lisbon", html: PAGE, words: "x" });
  assert.equal((await ask("resources/read", { uri: `a2ui://widgets/${id}` })).error.message, "This widget is a page now.");
  // More than a call may hold is read at its address.
  const large = await call("make", { name: "large", ui: `$/text = "${"x".repeat(210_000)}"\nroot = Text($/text)` });
  assert.deepEqual(large._meta["org.a2ui/ui"], { resourceUri: `a2ui://widgets/${large.structuredContent.id}`, mimeType: "application/a2ui+json" });
});

test("native parts: a new version keeps what people changed, and an open one is told in A2UI's messages", NATIVE, async (t) => {
  const { compile } = await import("../widgets/dist/native.mjs");
  const widgets = place(t).open("s1");
  const make = (ui) => widgets.make({ name: "w", html: ui, parts: compile(ui) });
  const { id } = make(LIST);
  const told = async (at) => (await widgets.watch(id, { waitMs: 5_000, ...at })).messages;
  const value = (path, of) => ({ version: "1.0", updateDataModel: { surfaceId: id, path, value: of } });
  assert.equal(widgets.change(id, { set: { "/items/-": { name: "Hat", done: false }, "/city": "Porto" } }), 2);
  assert.deepEqual(await told({ version: 1, revision: 1 }), [value("/items/2", { name: "Hat", done: false }), value("/city", "Porto")]);
  // A page's way to say it is known here too, and the other way about.
  widgets.change(id, { patch: { city: null, trip: { days: 4 } } });
  assert.deepEqual(await told({ version: 1, revision: 2 }), [value("/city", null), value("/trip", { days: 4 })]);

  // An edit may add to the state and change what nobody touched, and undoes nobody's work.
  const edit = (...edits) => widgets.edit("w", edits.map(([old, next]) => ({ old, new: next })), undefined, compile);
  assert.throws(() => edit(['{name: "Charger", done: true}', '{name: "Charger", done: true}, {name: "Socks", done: false}']), /\$\/items was changed since/);
  assert.equal(widgets.read(id).version, 1);
  edit(["root = Column([", '$/notes = ""\nroot = Column([\n  TextField("Notes", $/notes),']);
  const { state } = widgets.state(id);
  assert.deepEqual(state, { items: [{ name: "Passport", done: false }, { name: "Charger", done: true }, { name: "Hat", done: false }], trip: { days: 4 }, notes: "" });
  const news = await told({ version: 1, revision: 3 });
  assert.deepEqual(news[0], value("/", state));
  assert.deepEqual(news[1], { version: "1.0", updateComponents: { surfaceId: id, components: widgets.read(id).components } });
  assert.equal(news.length, 2);
  // Made again whole, what it says anew is new, and the rest stays as people left it.
  make(LIST.replace('"Lisbon"', '"Faro"'));
  assert.deepEqual([widgets.state(id).state.city, widgets.state(id).state.items.length], ["Faro", 3]);

  const page = widgets.make({ name: "page", words: "x", html: PAGE, state: { list: [1], a: 1 } });
  widgets.change(page.id, { set: { "/list/-": 2, "/a": null } });
  assert.deepEqual((await widgets.watch(page.id, { version: 1, revision: 1, waitMs: 20 })).patches, [{ list: [1, 2], a: null }]);
});

test("native parts in a page: what is typed, ticked and pressed gets out, and what others change comes in", { skip: NATIVE.skip || (browserOf() === undefined && "no Chromium here"), timeout: 240_000 }, async () => {
  const { compile } = await import("../widgets/dist/native.mjs");
  const { components, state } = compile(LIST);
  // An app with a server behind it, as far as the page of a widget asks: `did` is what came of it.
  const app = async (page, renderer, widget) => {
    const did = { changes: [], said: [] };
    let news;
    const answers = {
      open: () => widget,
      renderer: () => ({ script: renderer }),
      change: ({ set }) => (did.changes.push(set), { revision: (widget.revision += 1) }),
      watch: () => new Promise((resolve) => { news = resolve; }),
      report: ({ text }) => (did.wrong ??= []).push(text),
    };
    const frame = document.body.appendChild(document.createElement("iframe"));
    const tell = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
    addEventListener("message", async ({ source, data: { id, method, params } }) => {
      if (source !== frame.contentWindow || id === undefined) return;
      if (method === "ui/message") did.said.push(params.content.text);
      const result = method === "tools/call" ? { structuredContent: await answers[params.name](params.arguments) } : method === "ui/initialize" ? { hostCapabilities: {}, hostContext: { theme: "dark" } } : {};
      tell({ id, result });
      if (method === "ui/initialize") tell({ method: "ui/notifications/tool-result", params: { structuredContent: { id: widget.id } } });
    });
    frame.srcdoc = page;
    const until = async (what, find) => {
      for (let n = 0; n < 200; n += 1) {
        const found = find();
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`never: ${what}`);
    };
    const all = (selector, from = frame.contentDocument?.querySelector("iframe")?.contentDocument) => [...(from?.querySelectorAll("*") ?? [])].flatMap((each) => [...(each.matches(selector) ? [each] : []), ...(each.shadowRoot ? all(selector, each.shadowRoot) : [])]);
    const field = await until("a field", () => all("input:not([type=checkbox])")[0]);
    const boxes = () => all("input[type=checkbox]").map((box) => box.checked);
    const button = () => all("button")[0];
    const type = (text) => {
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    };
    did.first = [field.value, boxes()];
    type("P");
    type("Porto");
    all("input[type=checkbox]")[0].click();
    await until("a change", () => did.changes.length > 0);
    // Another person ticks the second off and adds a third, while this one is typing.
    type("");
    widget.revision += 1;
    const since = [...did.changes.flatMap((set) => Object.entries(set)), ["/items/1/done", false], ["/items/2", { name: "Hat", done: true }]];
    news({ version: 1, revision: widget.revision, messages: since.map(([path, value]) => ({ version: "1.0", updateDataModel: { surfaceId: "w", path, value } })) });
    await until("the third", () => boxes().length === 3);
    did.then = [field.value, boxes()];
    did.off = (await until("the button to be off", () => button().disabled && button())).disabled;
    button().click();
    type("Faro");
    await until("the button to be on", () => !button().disabled);
    button().click();
    await until("what it says", () => did.said.length > 0);
    did.changes = did.changes.map((set) => Object.entries(set));
    console.error(`did ${JSON.stringify(did)}`);
  };
  const inScript = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
  const html = `<!doctype html><body><script>(${app})(${inScript(pageHtml())}, ${inScript(readFileSync(DRAW, "utf8"))}, ${inScript({ id: "w", name: "Lisbon", version: 1, revision: 1, components, state })}).catch((error) => console.error("failed " + error.stack));</script>`;
  // It has said what came of it by the time the page has loaded and settled, or a look later.
  const seen = await lookAt({ browser: browserOf(), html, csp: "default-src 'unsafe-inline' data: blob:", width: 600, until: /^(?:did|failed) / });
  const line = seen.errors.find((each) => each.startsWith("did "));
  assert.ok(line, seen.errors.join("\n"));
  const did = JSON.parse(line.slice(4));
  assert.deepEqual(did.first, ["Lisbon", [false, true]]);
  assert.deepEqual(did.changes[0], [["/city", "Porto"], ["/items/0/done", true]], "what is typed in one go is told once");
  assert.deepEqual(did.then, ["", [true, false, true]], "what others change comes in beside what is being typed");
  assert.equal(did.off, true, "with no city there is nothing to send");
  assert.equal(did.said.length, 1);
  const [words, , data] = did.said[0].split("\n");
  assert.equal(words, "I have packed");
  assert.deepEqual(JSON.parse(data), { widget: "Lisbon", event: "packed", city: "Faro", items: [{ name: "Passport", done: true }, { name: "Charger", done: false }, { name: "Hat", done: true }] });
  assert.equal(did.wrong, undefined);
});

test("native parts: the agent sees them as they look", { skip: NATIVE.skip || (browserOf() === undefined && "no Chromium here"), timeout: 240_000 }, async (t) => {
  const { call } = serve(t, place(t).dir);
  await call("make", { name: "w", ui: LIST });
  const [words, picture] = (await call("look", { widget: "w", width: 390 })).content;
  assert.match(words.text, /^390 × [23]\d\d\.\nNo errors\.$/);
  assert.equal(picture.mimeType, "image/jpeg");
  assert.equal(partsHtml({ name: "</script>", components: [] }, "a</script><!--b").split("</script>").length, 3, "nothing of it ends a script");
  const loads = (component) => partsHtml({ name: "w", components: [{ id: "root", component }] }, "").includes("family=Material+Icons");
  assert.deepEqual([loads("Icon"), loads("Text")], [true, false], "an icon has the font it is drawn with, and nothing else loads it");
});
