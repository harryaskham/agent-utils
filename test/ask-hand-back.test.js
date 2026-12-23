// A question asked in prose goes back to its agent once (extensions/lib/ask-hand-back.js through
// choice.mjs), where agentUtils.choice.handBack says so.
import test from "node:test";
import assert from "node:assert/strict";

import {
  HAND_BACK_DELIVERY_TASK,
  HAND_BACK_TASK,
  HAND_BACK_TEXT,
  createAskHandBack,
  endsByAsking,
  goesBack,
  handBackSetting,
  within,
} from "../extensions/lib/ask-hand-back.js";
import { extension, observe } from "../extensions/durable/choice.mjs";

const ASKS = "Both builds pass.\n\nWhich one should I release?";
const user = (id, data, text = "go") => ({ id, kind: "pi.user", ...(data ? { data } : {}), model: [{ role: "user", content: text }] });
const answer = (id, content, stopReason = "stop") => ({ id, kind: "pi.assistant", model: [{ role: "assistant", stopReason, timestamp: 1000 + id, content: typeof content === "string" ? [{ type: "text", text: content }] : content }] });
const call = (id, name, args = {}) => answer(id, [{ type: "toolCall", id: `c${id}`, name, arguments: args }], "toolUse");

/** One conversation as the hook and the tasks see it. */
function conversation(entries, id = 1) {
  const created = [];
  const submitted = [];
  const outcomes = [];
  const reader = {
    conversationId: id,
    entry: async (entryId) => entries.find((entry) => entry.id === entryId),
    entries: async ({ minEntryId = 0, maxEntryId = Infinity }, limit, cursor = 0) => {
      const range = entries.filter((entry) => entry.id >= minEntryId && entry.id <= maxEntryId);
      return { items: range.slice(cursor, cursor + limit), next: cursor + limit < range.length ? cursor + limit : undefined };
    },
  };
  const runtime = {
    ...reader,
    taskId: 9,
    conversation: async () => ({ waitForIdle: async () => {}, submit: async (draft) => submitted.push(draft) }),
    commit: async (change) => outcomes.push(await change({ createTask: async (task, input, options) => created.push({ task, input, options }) })),
  };
  return { reader, runtime, created, submitted, outcomes };
}

/** Run the hook for a run of these entries, then the tasks it leads to. */
async function endRun(handBack, entries, { cwd, first = entries[0].id, since = [] } = {}) {
  const parts = createAskHandBack({ read: () => ({ handBack }), home: "/home/h", waitMs: 20 });
  const at = conversation([...entries, ...since]);
  const last = entries.at(-1);
  if (cwd) parts.observe({ type: "message_end", entry: last }, { conversationId: 1, cwd });
  const asked = await parts.hooks[0].handlers.afterRun({ reason: "answer", first, answer: last.id, last: last.id }, at.reader, {});
  for (const { task, input } of asked?.tasks ?? []) await task.definition.phases.decide({ input }, at.runtime, {});
  for (const { task, input } of at.created) await task.definition.phases.deliver({ input }, at.runtime, {});
  return at;
}

test("a reply that ends by asking its reader something, and those that do not", () => {
  for (const text of [
    ASKS,
    "Merged.\n\n**Shall I tag it now?**",
    "Two things are left:\n- Do you want the old page kept?\n- Which colour do you prefer?",
    "I'd leave it out. Should I? It is one line either way.",
    "Is the first one right, or the second?)",
  ]) assert.equal(endsByAsking(text), true, text);
  for (const text of [
    "", undefined, "Done.",
    "Which one should I release? I took the first, and it is live.\n\nEverything passes.",
    "Why did it fail? The disk was full. It is fixed. Nothing is left.",
    "It asks this:\n\n```\nDo you want to continue?\n```",
    "It now says:\n\n> Which one do you want?",
    "Tell me if you'd like the other one.",
    "What is left?",
  ]) assert.equal(endsByAsking(text), false, String(text));
});

test("agentUtils.choice.handBack: off unless true or a list of directories", () => {
  for (const value of [undefined, false, null, "yes", {}, [], ["relative"], [1]]) assert.equal(handBackSetting(value, "/home/h"), false);
  assert.equal(handBackSetting(true), true);
  assert.deepEqual(handBackSetting(["~/yoneda", " /w/x/ "], "/home/h"), ["/home/h/yoneda", "/w/x"]);
  assert.equal(within("/w/x", ["/w/x"]) && within("/w/x/deep/er", ["/w/x"]), true);
  for (const cwd of ["/w/xy", "/w", "/", undefined, "x"]) assert.equal(within(cwd, ["/w/x"]), false, String(cwd));
});

test("the run goes back only when no question tool was called and its question is the operator's", () => {
  assert.equal(goesBack([user(1), call(2, "bash"), answer(3, ASKS)]), true);
  assert.equal(goesBack([user(1, { origin: { kind: "automation" } }), answer(2, ASKS)]), true, "a goal's nudge or a loop's tick: still the operator's to answer");
  for (const tool of ["async_choice", "ask_user", "interactive_choice"]) assert.equal(goesBack([user(1), call(2, tool), answer(3, ASKS)]), false, tool);
  assert.equal(goesBack([user(1), call(2, "codemode", { code: "await tools.async_choice({ question: 'x' })" }), answer(3, ASKS)]), false, "asked from a script");
  assert.equal(goesBack([user(1), call(2, "codemode", { code: "return 1" }), answer(3, ASKS)]), true);
  assert.equal(goesBack([user(1, { origin: { kind: "agent" } }), answer(2, ASKS)]), false, "another agent's question");
  assert.equal(goesBack([user(1, { origin: { kind: "systemNotification" }, handBack: true }), answer(2, ASKS)]), false, "it was told already");
});

test("on: the agent is told once, as the system's notice and never as the operator's words", async () => {
  const at = await endRun(true, [user(1), answer(2, ASKS)]);
  assert.equal(at.submitted.length, 1);
  const [draft] = at.submitted;
  assert.equal(draft.content, HAND_BACK_TEXT);
  assert.deepEqual(draft.entry, { kind: "pi.user", data: { origin: { kind: "systemNotification" }, handBack: true } });
  assert.deepEqual([draft.requestId, draft.whenBusy], ["ask-hand-back:2", "followUp"]);
  assert.equal(at.created[0].options.background, true, "the run ends without waiting for it");
  // the run the hand-back starts, ending with a question again
  assert.equal((await endRun(true, [user(3, draft.entry.data), answer(4, ASKS)])).submitted.length, 0);
});

test("off, a run that failed or was answered with a tool round, and an unreadable run: nothing", async () => {
  assert.equal((await endRun(false, [user(1), answer(2, ASKS)])).submitted.length, 0);
  const { hooks } = createAskHandBack({ read: () => ({ handBack: true }) });
  const { reader } = conversation([user(1), answer(2, ASKS)]);
  assert.equal(await hooks[0].handlers.afterRun({ reason: "terminate", first: 1, answer: 2, last: 2 }, reader, {}), undefined);
  const closed = { ...reader, entries: async () => { throw new Error("closed"); } };
  assert.equal(await hooks[0].handlers.afterRun({ reason: "answer", first: 1, answer: 2, last: 2 }, closed, {}), undefined);
  const broken = createAskHandBack({ read: () => { throw new Error("settings"); } });
  assert.equal(await broken.hooks[0].handlers.afterRun({ reason: "answer", first: 1, answer: 2, last: 2 }, reader, {}), undefined);
});

test("a list of directories: only the sessions in or below them, and none whose directory is not known", async () => {
  const entries = [user(1), answer(2, ASKS)];
  assert.equal((await endRun(["~/yoneda"], entries, { cwd: "/home/h/yoneda/plugins" })).submitted.length, 1);
  assert.equal((await endRun(["~/yoneda"], entries, { cwd: "/home/h/other" })).submitted.length, 0);
  const unknown = await endRun(["~/yoneda"], entries);
  assert.equal(unknown.submitted.length, 0);
  assert.deepEqual(unknown.outcomes.map((outcome) => outcome.outcome.result), [{ handedBack: false }]);
});

test("the operator has spoken since: nothing is sent; another program's message does not count", async () => {
  assert.equal((await endRun(true, [user(1), answer(2, ASKS)], { since: [user(3, undefined, "The first one.")] })).submitted.length, 0);
  assert.equal((await endRun(true, [user(1), answer(2, ASKS)], { since: [user(3, { origin: { kind: "automation" } })] })).submitted.length, 1);
});

test("a long run is read to its end, page by page", async () => {
  const entries = [user(1), ...Array.from({ length: 250 }, (_, i) => call(i + 2, "bash")), call(252, "ask_user"), answer(253, ASKS)];
  assert.equal((await endRun(true, entries)).submitted.length, 0);
});

test("choice.mjs brings the tasks, the hook and the observer, and stays off by default", () => {
  assert.deepEqual(extension.tasks.map((task) => task.definition.name).slice(1), [HAND_BACK_TASK, HAND_BACK_DELIVERY_TASK]);
  assert.equal(extension.hooks[0].task, "pi.generation");
  assert.equal(typeof observe, "function");
});
