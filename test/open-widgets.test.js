// Widgets that stay in view (extensions/durable/widgets.mjs, pi-daemon bd-6a9d68): `asks` makes a question
// of one, `keep` lists it in the session's UI slot, and the widgets server hears of neither.
import test from "node:test";
import assert from "node:assert/strict";

import { extension } from "../extensions/durable/widgets.mjs";
import { INPUT_DOC } from "../extensions/lib/durable-choice.js";
import { WIDGETS_DOC, WIDGETS_SLOT, WIDGET_TASK, createWidgetTask, sendsOf, widgetOf, widgetWraps } from "../extensions/lib/open-widgets.js";
import { UI_DOC } from "../extensions/lib/voice-slot.js";

const button = (event, variant) => ({ component: "Button", action: { event: { name: event } }, ...(variant ? { variant } : {}) });
/** What `make` answers with, as pi-daemon hands it to a wrap. */
const made = ({ id = "w_1", title = "Trip", components = [button("trip", "primary")], page = "ui://widgets/page", words = "Where: Lisbon", parts = true, ...more } = {}) => ({
  output: [{ type: "text", text: words }],
  details: {
    server: "widgets", tool: "make", page,
    structured: { id, title, version: 1, ...more },
    ...(parts ? { a2ui: { messages: [{ version: "1.0", createSurface: { surfaceId: id, components, metadata: { extensions: { agent_utils_shared: { id, uri: `a2ui://widgets/${id}` } } } } }] } } : {}),
  },
});

/** A session as far as the wraps use it. */
function session() {
  const docs = new Map();
  const tasks = [];
  const at = (token, owner) => `${token.definition.kind}:${owner ?? ""}`;
  const working = (store) => ({
    async doc(token, owner) {
      if (token.definition.scope === "task" && typeof owner !== "number") throw new TypeError("task id must be a number");
      const key = at(token, owner);
      if (!store.has(key)) store.set(key, token.definition.initial());
      return store.get(key);
    },
    async createTask(task, input, options) {
      tasks.push({ id: 10 + tasks.length, name: task.definition.name, input, options });
      return tasks.at(-1).id;
    },
  });
  /** A commit that throws leaves nothing. */
  const commit = async (change) => {
    const store = structuredClone(docs);
    const answer = await change(working(store));
    docs.clear();
    for (const [key, value] of store) docs.set(key, value);
    return answer;
  };
  const task = createWidgetTask();
  const wraps = Object.fromEntries(widgetWraps({ task, now: () => 5 }).map(({ tool, wrap }) => [tool, wrap]));
  let calls = 0;
  return {
    docs, tasks, task, commit,
    /** Call make or show, whose server answers with `result`. */
    async call(name, args, result, conversationId = 1) {
      const heard = [];
      const tool = wraps[`mcp__widgets__${name}`]({ name, parameters: { type: "object", properties: { name: { type: "string" } } }, async execute(given) { heard.push(given); return result; } });
      const answer = await tool.execute(args, { conversationId, callId: `call-${(calls += 1)}`, commit }, {});
      return { ...answer, heard, tool };
    },
    question: (id) => docs.get(at(INPUT_DOC, Number(id))),
    kept: () => docs.get(at(UI_DOC))?.slots[WIDGETS_SLOT]?.open,
    asking: () => docs.get(at(WIDGETS_DOC))?.asking,
  };
}

test("asks makes a question of a widget: one that holds no turn, and that its own button answers", async () => {
  const { call, question, tasks, kept, asking } = session();
  const { heard, tool, details, output } = await call("make", { name: "Trip", asks: " Say where\n you'd like to go " }, made());
  assert.deepEqual(heard, [{ name: "Trip" }], "the server hears of neither");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["name", "asks", "keep"]);
  assert.deepEqual(tasks, [{ id: 10, name: WIDGET_TASK, input: { id: "w_1", name: "Trip" }, options: { ownership: { kind: "conversation" }, conversationId: 1, background: true } }]);
  assert.deepEqual(question(10), {
    ...INPUT_DOC.definition.initial(), question: "Say where you'd like to go", blocking: false,
    widget: { id: "w_1", server: "widgets", name: "Trip", call: "call-1", parts: "a2ui://widgets/w_1", page: "ui://widgets/page", result: { id: "w_1", title: "Trip", version: 1 }, words: "Where: Lisbon" },
  });
  assert.equal(details.structured.question, "10");
  assert.match(output.at(-1).text, /go on, or end your turn/);
  assert.equal(kept(), undefined);

  // Shown again with another question: the one before it ends.
  await call("show", { widget: "Trip", asks: "And when?" }, made());
  assert.equal(question(10).status, "cancelled");
  assert.deepEqual(asking(), { w_1: "11" });
  // A new version, with nothing said: it still asks, of the widget as it is now.
  const again = await call("make", { name: "Trip" }, made({ words: "Where: Naples" }));
  assert.equal(again.details.structured.question, "11");
  assert.equal(question(11).widget.words, "Where: Naples");
  await call("show", { widget: "Trip", keep: false }, made());
  assert.equal(question(11).status, "cancelled");
  assert.deepEqual(asking(), {});
});

test("keep lists a widget in the session's slot, in its place, until that is ended", async () => {
  const { call, kept, tasks, docs } = session();
  await call("make", { name: "Build", keep: true }, made({ id: "w_1", title: "Build", parts: false }));
  const second = await call("make", { name: "Board", keep: true, asks: "Your move" }, made({ id: "w_2", title: "Board" }), 3);
  assert.deepEqual([second.details.structured.kept, second.details.structured.question], [true, "10"]);
  await call("make", { name: "Build" }, made({ id: "w_1", title: "Build", parts: false, words: "812 of 1425" }));
  assert.deepEqual(kept().map(({ id, words, conversation, parts, page, sends }) => [id, words, conversation, parts, page, sends]), [
    ["w_1", "812 of 1425", "1", undefined, "ui://widgets/page", undefined],
    ["w_2", "Where: Lisbon", "3", "a2ui://widgets/w_2", "ui://widgets/page", undefined],
  ]);
  await call("show", { widget: "Build", keep: false }, made({ id: "w_1", title: "Build", parts: false }));
  assert.deepEqual(kept().map(({ id }) => id), ["w_2"]);
  await call("show", { widget: "Board", keep: false }, made({ id: "w_2", title: "Board" }));
  assert.equal(kept(), undefined, "no slot when nothing is kept");
  assert.equal(tasks.length, 1);

  // More than a slot holds is said, and changes nothing.
  let count = 0;
  await assert.rejects(async () => { for (; count < 200; count += 1) await call("make", { name: "x", keep: true }, made({ id: `w_${count}`, title: "x".repeat(150), note: "y".repeat(900) })); }, /no more fit/);
  assert.equal(kept().length, count);
  assert.ok(Buffer.byteLength(JSON.stringify([...docs.values()].find((doc) => doc.slots).slots[WIDGETS_SLOT])) <= 16 * 1024);
});

test("what neither asks nor is kept is as it was, and so is one that failed", async () => {
  const { call, docs } = session();
  const plain = made();
  assert.equal((await call("make", { name: "Trip" }, plain)).details, plain.details);
  assert.deepEqual(docs.get(`${UI_DOC.definition.kind}:`)?.slots ?? {}, {});
  await call("make", { name: "Trip", asks: "Where?", keep: true }, { ...made(), isError: true });
  assert.equal([...docs.keys()].some((key) => key.startsWith(INPUT_DOC.definition.kind)), false);
});

test("of its buttons, the primary ones send it, if it has others too; a large result is left to its server", () => {
  assert.equal(sendsOf([button("trip", "primary")]), undefined);
  assert.equal(sendsOf([button("a"), button("b")]), undefined, "none is primary: any does");
  assert.deepEqual(sendsOf([button("more"), button("trip", "primary"), button("trip", "primary")]), ["trip"]);
  assert.deepEqual(widgetOf(made({ components: [button("more"), button("trip", "primary")] })).sends, ["trip"]);
  assert.equal(widgetOf(made({ note: "x".repeat(5_000) })).result, undefined);
  assert.equal(widgetOf({ output: [], details: { server: "widgets", structured: { id: "w_1", title: "No place" } } }), undefined);
});

test("answered in words, its task tells the agent; by a press, that has told it already", async (t) => {
  const key = Symbol.for("pi-daemon.call");
  const before = globalThis[key];
  t.after(() => { if (before === undefined) delete globalThis[key]; else globalThis[key] = before; });
  globalThis[key] = { submit: (_runtime, conversation, draft) => conversation.submit(draft) };
  for (const [settled, told] of [[{ status: "answered", answer: "the red one" }, ['the red one\n\n{"widget":"Trip","event":"answered in words"}']], [{ status: "answered", answer: "Plan it", pressed: true }, []], [{ status: "cancelled" }, []]]) {
    const { call, commit, task, tasks, docs, asking } = session();
    await call("make", { name: "Trip", asks: "Where?" }, made());
    await commit(async (tx) => { Object.assign(await tx.doc(INPUT_DOC, 10), settled); });
    const said = [];
    let ended;
    const runtime = {
      taskId: 10, conversationId: 1, signal: new AbortController().signal,
      async commit(change) { const next = await commit(change); if (next?.status) ended = next; return next; },
      snapshot: async (token, id) => docs.get(`${token.definition.kind}:${id}`),
      watchDoc: async (token, id) => ({ value: docs.get(`${token.definition.kind}:${id}`), start() {}, stop: async () => {} }),
      conversation: async () => ({ submit: async (draft) => { said.push(draft.content); } }),
    };
    await task.definition.phases.wait({ input: tasks[0].input }, runtime, {});
    assert.deepEqual(said, told);
    assert.equal(ended.outcome.result.status, settled.status);
    assert.deepEqual(asking(), {});
  }
});

test("the module brings the task and both wraps", () => {
  assert.deepEqual([extension.tasks.length, extension.wraps.map(({ tool }) => tool)], [1, ["mcp__widgets__make", "mcp__widgets__show"]]);
});
