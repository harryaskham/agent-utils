// Fewer tools in every request, from the next Pi update (bd-238139): one blocking question tool,
// and xvfb_* and android_* found with tool_search instead of declared.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { INPUT_DOC, createChoiceTools } from "../extensions/lib/durable-choice.js";
import { runningPi } from "../extensions/lib/next-tools.js";
import { defersModuleTools, onDemandTools } from "../extensions/lib/on-demand-tools.js";

/** One tool call of a Durable session: its question document, settled by `settle`. */
function call(settle) {
  const doc = INPUT_DOC.definition.initial();
  return {
    doc,
    api: {
      conversationId: 1,
      taskId: 5,
      commit: async (change) => JSON.parse(JSON.stringify((await change({ doc: async () => doc })) ?? null)),
      watchDoc: async () => {
        Object.assign(doc, settle);
        return { value: doc, start() {}, stop: async () => undefined };
      },
    },
  };
}
const askUser = (options) => createChoiceTools({ next: true, media: {}, ...options }).find((tool) => tool.name === "ask_user");

test("one tool asks and waits: interactive_choice today, ask_user from the next Pi update", () => {
  const names = (next) => createChoiceTools({ next }).map((tool) => tool.name);
  assert.deepEqual(names(false), ["interactive_choice", "async_choice", "async_choice_status", "async_choice_cancel"]);
  assert.deepEqual(names(true), ["ask_user", "async_choice", "async_choice_status", "async_choice_cancel"]);
  // Rerun after a restart, and one at a time, as pi-daemon's own.
  assert.deepEqual([askUser().replay, askUser().executionMode], ["safe", "sequential"]);
  assert.deepEqual(askUser().parameters.required, ["question"]);
});

test("ask_user does what pi-daemon's does: plain labels, or an answer in words", async () => {
  const picked = call({ status: "answered", answer: "red" });
  const result = await askUser().execute({ question: "Which lane?", choices: ["red", "green"] }, picked.api, {});
  assert.equal(result.output[0].text, "red");
  assert.equal(result.isError, undefined);
  assert.deepEqual(picked.doc, { status: "answered", question: "Which lane?", choices: ["red", "green"], freeText: true, answer: "red" });

  const words = call({ status: "answered", answer: "ship it on Monday" });
  assert.equal((await askUser().execute({ question: "When?" }, words.api, {})).output[0].text, "ship it on Monday");
  assert.deepEqual(words.doc, { status: "answered", question: "When?", answer: "ship it on Monday" }, "no choices: any answer is one");

  const cancelled = await askUser().execute({ question: "When?" }, call({ status: "cancelled" }).api, {});
  assert.deepEqual([cancelled.isError, cancelled.output[0].text], [true, "The user cancelled the question."]);
  const sixteen = Array.from({ length: 16 }, (_, index) => `lane ${index}`);
  assert.equal((await askUser().execute({ question: "Which?", choices: sixteen }, call({ status: "answered", answer: "lane 15" }).api, {})).output[0].text, "lane 15");
});

test("ask_user does what interactive_choice does: summaries, a background, values, own words, a timeout", async () => {
  const args = { question: "Ship?", context: "All green.", choices: [{ label: "yes", headline: "Ship it", summary: "tonight", value: { at: 1 } }, "no"] };
  const picked = call({ status: "answered", answer: "Ship it" });
  const result = await askUser().execute(args, picked.api, {});
  assert.equal(result.output[0].text, 'yes ({"at":1})');
  assert.deepEqual(result.details, { status: "selected", index: 0, id: "1", label: "yes", value: { at: 1 } });
  assert.deepEqual([picked.doc.choices, picked.doc.summaries, picked.doc.callerContext], [["Ship it", "no"], { "Ship it": "tonight" }, "All green."]);

  assert.equal((await askUser().execute(args, call({ status: "answered", answer: "after lunch" }).api, {})).output[0].text, "after lunch");
  const late = await askUser().execute({ ...args, timeoutMs: 5 }, call({}).api, {});
  assert.deepEqual([late.isError, late.output[0].text, late.details.status], [undefined, "No answer: the question timed out.", "timeout"]);
});

test("ask_user refuses a question without words, and one choice", async () => {
  for (const args of [{ question: "  " }, { question: "x", choices: ["only"] }, { question: "x", choices: [{ headline: "no label" }, "b"] }]) {
    const { api, doc } = call({ status: "answered", answer: "x" });
    assert.equal((await askUser().execute(args, api, {})).isError, true);
    assert.equal(doc.question, "", "nothing is asked");
  }
});

function tuiPi({ search = true, active = ["read"] } = {}) {
  const tools = new Map(search ? [["tool_search", { name: "tool_search" }]] : []);
  const started = [];
  let now = [...active];
  return {
    tools,
    get active() {
      return now;
    },
    start: () => started.forEach((handler) => handler()),
    registerTool: (tool) => {
      tools.set(tool.name, tool);
      if (tool.exposure === undefined) now.push(tool.name);
    },
    registerCommand() {},
    on: (event, handler) => event === "session_start" && started.push(handler),
    getActiveTools: () => now,
    setActiveTools: (names) => (now = names),
    getAllTools: () => [...tools.values()],
  };
}

test("TUI Pi: from the next update these tools are deferred, with tool_search switched on for them", () => {
  const today = tuiPi();
  onDemandTools(today, { next: false })({ name: "lab" });
  assert.deepEqual(today.tools.get("lab"), { name: "lab" });
  today.start();
  assert.deepEqual(today.active, ["read", "lab"]);

  const next = tuiPi();
  onDemandTools(next, { next: true })({ name: "lab" });
  assert.equal(next.tools.get("lab").exposure, "deferred");
  next.start();
  next.start();
  assert.deepEqual(next.active, ["read", "tool_search"]);

  const without = tuiPi({ search: false });
  onDemandTools(without, { next: true })({ name: "lab" });
  without.start();
  assert.deepEqual(without.active, ["read", "lab"], "declared, not lost, where there is no tool_search");
});

test("pi-daemon: deferred only where its tool_search finds a module's tools", () => {
  const symbol = Symbol.for("pi-daemon.moduleToolSearch");
  assert.equal(defersModuleTools({ next: true, host: { [symbol]: true } }), true);
  assert.equal(defersModuleTools({ next: true, host: {} }), false);
  assert.equal(defersModuleTools({ next: false, host: { [symbol]: true } }), false);
  // The module as a worker loads it.
  const module = fileURLToPath(new URL("../extensions/durable/tools.mjs", import.meta.url));
  const load = (env, host) =>
    JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `${host ? 'globalThis[Symbol.for("pi-daemon.moduleToolSearch")] = true;' : ""} const { extension } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(Object.fromEntries(extension.tools.map((tool) => [tool.name, tool.deferred === true]))));`], { encoding: "utf8", env: { ...process.env, AGENT_UTILS_DURABLE_TOOLS: "", ...env } }));
  const next = load({ AGENT_UTILS_NEXT_TOOLS: "1" }, true);
  assert.deepEqual(Object.keys(next).filter((name) => next[name]).sort(), ["android_cli_doctor", "android_cli_help", "android_cli_install", "android_cli_update", "android_emulator_screenshot", "android_emulator_stream", "xvfb_ensure", "xvfb_status", "xvfb_stop"]);
  assert.equal(next.search_web, false);
  const named = load({ AGENT_UTILS_NEXT_TOOLS: "1", AGENT_UTILS_DURABLE_TOOLS: "+android" }, true);
  assert.deepEqual([named.android_cli_doctor, named.xvfb_ensure], [false, true], "naming a family declares it");
  for (const [env, host] of [[{ AGENT_UTILS_NEXT_TOOLS: "1" }, false], [{ AGENT_UTILS_NEXT_TOOLS: "0" }, true]]) assert.ok(Object.values(load(env, host)).every((deferred) => !deferred));
});

test("a compiled Pi's version is read beside the program", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "compiled-pi-"));
  try {
    await mkdir(path.join(root, "pi"));
    await writeFile(path.join(root, "pi/package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.12.0" }));
    assert.equal(runningPi("tui", "/$bunfs/root/pi", path.join(root, "pi/pi")), "1.12.0");
    assert.equal(runningPi("durable", "/$bunfs/root/pi", path.join(root, "pi/pi")), undefined);
    assert.equal(runningPi("tui", undefined, path.join(root, "elsewhere")), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
