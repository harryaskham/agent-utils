import test from "node:test";
import assert from "node:assert/strict";

import { createChoiceExtension } from "../extensions/choice.js";
import {
  ASYNC_CHOICE_ENTRY_TYPE,
  ASYNC_CHOICE_MESSAGE_TYPE,
  ASYNC_CHOICE_VIEW_SESSION,
  asyncChoiceQuestions,
  formatAsyncDelivery,
  renderAsyncChoicesView,
} from "../extensions/lib/async-choice.js";
import {
  DECISION_FALLBACK_MS,
  createCacophonyDecisionBridge,
  decisionContext,
  decisionOutcome,
  decisionPollDelay,
  resolveCacophonyDecisionConfig,
  settleRetryDelay,
} from "../extensions/lib/cacophony-decision.js";
import { ChoiceStateMachine, CHOICE_SESSION_EVENT, INPUT_ACTION_EVENT, INPUT_ACTIONS, normalizeChoices } from "../extensions/lib/choice.js";
import { ChoiceView, choiceTextWidth } from "../extensions/lib/choice-layout.js";
import { DURABLE_QUESTION_DONE_EVENT, DURABLE_QUESTION_EVENT } from "../extensions/lib/ahp-choice.js";
import { fakeCaco } from "./helpers/fake-caco.js";

process.env.PI_CHOICE_CACO_ENABLED = "0";

const theme = { fg: (_role, text) => text, bold: (text) => text };
const speakerStub = () => ({ spoken: [], speak(text) { this.spoken.push(text); return Promise.resolve(); }, interrupt() {}, dispose() {}, beginChoice() {}, endChoice() {} });

function bus() {
  const handlers = new Map();
  const emitted = [];
  return {
    emitted,
    on(name, fn) { handlers.set(name, [...(handlers.get(name) || []), fn]); },
    off(name, fn) { handlers.set(name, (handlers.get(name) || []).filter((value) => value !== fn)); },
    emit(name, value) { emitted.push({ name, value }); for (const fn of [...(handlers.get(name) || [])]) fn(value); },
  };
}

function fakeBridge() {
  const calls = { registrations: [], requested: [], updated: [], resolved: [], disposed: 0 };
  let provider;
  return {
    version: 1,
    enabled: true,
    calls,
    registerInputProvider(value) {
      provider = value;
      calls.registrations.push(value);
      return {
        requested: (request) => calls.requested.push(request),
        updated: (request) => calls.updated.push(request),
        resolved: (result) => calls.resolved.push(result),
        dispose: () => { calls.disposed += 1; },
      };
    },
    get provider() { return provider; },
  };
}

function harness({ settings = {}, ahpBridge = false, decisionBridge = false, entries = [], mode = "tui" } = {}) {
  const commands = new Map();
  const shortcuts = new Map();
  const tools = new Map();
  const handlers = new Map();
  const events = bus();
  const widgets = new Map();
  const statuses = new Map();
  const notifications = [];
  const sent = [];
  const appended = [];
  let activeTools = ["read", "bash"];
  const ui = { component: null, closed: [], renders: 0 };
  const ctx = {
    mode,
    ui: {
      setWidget(name, value) { if (value === undefined) widgets.delete(name); else widgets.set(name, value); },
      setStatus(name, value) { if (value === undefined) statuses.delete(name); else statuses.set(name, value); },
      notify(message, level = "info") { notifications.push({ message, level }); },
      onTerminalInput() { return () => {}; },
      custom(factory) {
        return new Promise((resolve) => {
          const tui = { terminal: { columns: 120, rows: 30, write() {} }, requestRender() { ui.renders += 1; }, mode: "fullscreen" };
          ui.component = factory(tui, theme, {}, (value) => { ui.closed.push(value); ui.component = null; resolve(value); });
        });
      },
    },
    sessionManager: { getBranch: () => entries },
  };
  const pi = {
    events,
    registerCommand(name, def) { commands.set(name, def); },
    registerShortcut(key, def) { shortcuts.set(key, def); },
    registerTool(def) { tools.set(def.name, def); activeTools.push(def.name); },
    getActiveTools: () => [...activeTools],
    setActiveTools(names) { activeTools = [...names]; },
    registerMessageRenderer() {},
    sendMessage(message, options) { sent.push({ message, options }); },
    appendEntry(customType, data) { appended.push({ type: "custom", customType, data }); },
    on(name, fn) { handlers.set(name, fn); },
  };
  const speaker = speakerStub();
  createChoiceExtension({
    speaker,
    ahpBridge,
    decisionBridge,
    cacophonyBridge: false,
    preferenceStore: { load: async () => ({}), save: async () => {} },
    env: { PI_CHOICE_SPEECH_ENABLED: "0" },
    persistedSettings: { choice: { timeoutMs: 0, ...settings, async: { deliverDebounceMs: 0, ...(settings.async || {}) } }, tts: {} },
  })(pi);
  handlers.get("session_start")?.({}, ctx);
  const key = (data) => ui.component?.handleInput(data);
  const post = (params) => tools.get("async_choice").execute("call", params, null, null, ctx);
  return { pi, ctx, ui, key, post, tools, commands, shortcuts, handlers, events, widgets, statuses, notifications, sent, appended, speaker, get activeTools() { return activeTools; } };
}

const choices = [{ label: "Alpha" }, { label: "Beta", summary: "second" }, { label: "Gamma" }];

test("async_choice posts many questions without blocking and shows a waiting indicator", async () => {
  const h = harness();
  assert.ok(h.activeTools.includes("async_choice"));
  assert.ok(h.activeTools.includes("async_choice_status"));
  assert.ok(h.shortcuts.has("ctrl+alt+q"));
  const result = await h.post({ questions: [
    { question: "Which database?", choices, key: "db" },
    { question: "Which region?", choices: [{ label: "West" }, { label: "East" }], key: "region" },
  ] });
  assert.equal(result.details.status, "posted");
  assert.equal(result.details.ids.length, 2);
  assert.equal(result.details.pendingCount, 2);
  assert.match(result.content[0].text, /Posted 2 async questions/);
  const widget = h.widgets.get("agent-utils-async-choices");
  assert.equal(typeof widget, "function");
  assert.match(widget(null, theme).render(120)[0], /2 questions waiting/);
  assert.match(h.notifications.at(-1).message, /Agent asked 2 questions/);
  assert.equal(h.appended.filter((entry) => entry.data.type === "posted").length, 2);
  assert.equal(h.sent.length, 0, "posting never injects a message");
});

test("choices view answers questions in place, auto-advances, and steers each answer to the agent", async () => {
  const h = harness();
  const { details } = await h.post({ questions: [
    { question: "Which database?", choices, key: "db" },
    { question: "Which region?", choices: [{ label: "West" }, { label: "East" }] },
  ] });
  await h.shortcuts.get("ctrl+alt+q").handler(h.ctx);
  assert.ok(h.ui.component, "view opened");
  assert.equal(h.widgets.has("agent-utils-async-choices"), false, "indicator hidden while answering");
  const started = h.events.emitted.find((event) => event.name === CHOICE_SESSION_EVENT && event.value.status === "started");
  assert.equal(started.value.sessionId, ASYNC_CHOICE_VIEW_SESSION);
  const lines = h.ui.component.render(120);
  assert.ok(lines.some((line) => line.includes("Questions · 2")));
  assert.ok(lines.some((line) => line.includes("Which database?")));
  for (const line of lines) assert.ok(choiceTextWidth(line) <= 120, `line fits: ${line}`);

  h.key("2");
  assert.equal(h.sent.length, 1);
  const [{ message, options }] = h.sent;
  assert.equal(message.customType, ASYNC_CHOICE_MESSAGE_TYPE);
  assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
  assert.deepEqual(message.details.ids, [details.ids[0]]);
  assert.match(message.content, /\[key=db\] "Which database\?" → selected 2: "Beta"/);
  assert.match(message.content, /1 still pending/);
  assert.ok(h.ui.component, "view stays open on the next question");
  assert.ok(h.ui.component.render(120).some((line) => line.includes("Which region?")));

  h.key("\u001b[B");
  h.key("\r");
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].message.content, /selected 2: "East"/);
  assert.equal(h.ui.component, null, "view closes when everything is answered");
  assert.ok(h.notifications.some((note) => /All async questions answered/.test(note.message)));
  assert.equal(h.events.emitted.filter((event) => event.name === CHOICE_SESSION_EVENT).at(-1).value.status, "ended");

  const status = await h.tools.get("async_choice_status").execute("s", { ids: ["db"] }, null, null, h.ctx);
  assert.equal(status.details.questions[0].status, "answered");
  assert.equal(status.details.questions[0].answer.label, "Beta");
});

test("view supports question switching, freeform reply, two-step dismiss and Esc close without answering", async () => {
  const h = harness();
  await h.post({ questions: [
    { question: "First?", choices },
    { question: "Second?", choices },
    { question: "Third?", choices },
  ] });
  await h.commands.get("choices").handler("", h.ctx);
  h.key("\u001b[C");
  assert.ok(h.ui.component.render(120).some((line) => line.includes("▶ 2. Second?")));
  h.key("i");
  for (const ch of "use the cache") h.key(ch);
  h.key("\r");
  assert.match(h.sent.at(-1).message.content, /"Second\?" → replied in their own words: "use the cache"/);
  // Focus advanced to Third; dismiss requires confirmation.
  h.key("x");
  assert.equal(h.sent.length, 1);
  h.key("x");
  assert.equal(h.sent.length, 2);
  assert.match(h.sent.at(-1).message.content, /"Third\?" → no answer — the user dismissed it/);
  h.key("\u001b");
  assert.equal(h.ui.component, null);
  const status = await h.tools.get("async_choice_status").execute("s", { pendingOnly: true }, null, null, h.ctx);
  assert.equal(status.details.questions.length, 1, "Esc leaves the remaining question pending");
  assert.equal(status.details.questions[0].question, "First?");
});

test("mouse clicks focus sidebar questions and choose options", async () => {
  const h = harness();
  await h.post({ questions: [{ question: "First?", choices }, { question: "Second?", choices }] });
  await h.commands.get("choices").handler("", h.ctx);
  const lines = h.ui.component.render(120);
  const top = 30 - lines.length;
  const sidebarRow = lines.findIndex((line) => line.includes("2. Second?"));
  h.key(`\u001b[<0;3;${top + sidebarRow + 1}M`);
  const after = h.ui.component.render(120);
  assert.ok(after.some((line) => line.includes("▶ 2. Second?")));
  const optionRow = after.findIndex((line) => line.includes("3. Gamma"));
  const column = after[optionRow].indexOf("3. Gamma") + 2;
  h.key(`\u001b[<0;${column};${top + optionRow + 1}M`);
  assert.match(h.sent.at(-1).message.content, /"Second\?" → selected 3: "Gamma"/);
});

test("Omni/ring style semantic input drives the focused async question", async () => {
  const h = harness();
  await h.post({ question: "Ring pick?", choices });
  await h.commands.get("choices").handler("", h.ctx);
  h.events.emit(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.SELECT_NEXT, source: "ring", sessionId: ASYNC_CHOICE_VIEW_SESSION });
  h.events.emit(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.CHOOSE_CURRENT, source: "ring", sessionId: "choice-unrelated" });
  assert.equal(h.sent.length, 0, "input for other sessions is ignored");
  h.events.emit(INPUT_ACTION_EVENT, { action: INPUT_ACTIONS.CHOOSE_CURRENT, source: "ring", sessionId: ASYNC_CHOICE_VIEW_SESSION });
  assert.match(h.sent.at(-1).message.content, /selected 2: "Beta"/);
  assert.equal(h.sent.at(-1).message.details.results[0].answer.source, "ring");
});

test("agent withdrawal settles every surface without injecting an answer", async () => {
  const bridge = fakeBridge();
  const h = harness({ ahpBridge: bridge });
  const { details } = await h.post({ questions: [{ question: "Keep?", choices, key: "keep" }, { question: "Drop?", choices, key: "drop" }] });
  assert.equal(bridge.calls.requested.length, 2);
  const cancel = await h.tools.get("async_choice_cancel").execute("c", { ids: ["drop"], reason: "no longer needed" }, null, null, h.ctx);
  assert.deepEqual(cancel.details.withdrawn, [details.ids[1]]);
  assert.equal(h.sent.length, 0);
  assert.equal(bridge.calls.resolved.at(-1).requestId, details.ids[1]);
  assert.equal(bridge.calls.resolved.at(-1).resolution, "cancel");
  const status = await h.tools.get("async_choice_status").execute("s", {}, null, null, h.ctx);
  assert.deepEqual(status.details.questions.map((item) => item.status), ["pending", "withdrawn"]);
});

test("one AHP provider carries the blocking choice and many async requests with exact routing", async () => {
  const bridge = fakeBridge();
  const h = harness({ ahpBridge: bridge });
  const { details } = await h.post({ questions: [{ question: "A?", choices }, { question: "B?", choices }] });
  assert.equal(bridge.calls.registrations.length, 1);
  const snapshot = await bridge.provider.snapshot();
  assert.deepEqual(snapshot.map((request) => request.requestId), details.ids);
  const optionId = snapshot[1].questions[0].options[2].id;
  assert.deepEqual(await bridge.provider.complete({ operationId: "op", commandId: "cmd-1", requestId: details.ids[1], response: "accept", answers: { choice: { kind: "selected", value: optionId } } }), { accepted: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(h.sent.at(-1).message.content, /"B\?" → selected 3: "Gamma"/);
  assert.equal(bridge.calls.resolved.at(-1).commandId, "cmd-1");
  assert.equal(bridge.calls.resolved.at(-1).resolution, "accept");
  assert.deepEqual((await bridge.provider.snapshot()).map((request) => request.requestId), [details.ids[0]]);
  // A remote decline is the user's answer and is reported to the agent.
  await bridge.provider.complete({ operationId: "op2", commandId: "cmd-2", requestId: details.ids[0], response: "decline", answers: {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(h.sent.at(-1).message.content, /declined to answer/);
  assert.equal(bridge.calls.resolved.at(-1).resolution, "decline");
});

test("a blocking interactive_choice takes over from an open async view", async () => {
  const h = harness();
  h.ctx.mode = "rpc";
  await h.post({ question: "Async?", choices });
  h.ctx.mode = "tui";
  await h.commands.get("choices").handler("", h.ctx);
  assert.ok(h.ui.component);
  const pending = h.tools.get("interactive_choice").execute("sync", { question: "Now?", choices }, null, null, { ...h.ctx, mode: "other" });
  assert.deepEqual(h.ui.closed.at(-1), "superseded");
  await h.commands.get("choices").handler("", h.ctx);
  assert.match(h.notifications.at(-1).message, /Finish the active interactive choice first/);
  await h.commands.get("choice").handler("cancel", h.ctx);
  await pending;
});

test("/choice off withdraws pending async questions, tells the agent and hides the tools", async () => {
  const h = harness();
  await h.post({ question: "Pending?", choices });
  await h.commands.get("choice").handler("off", h.ctx);
  assert.match(h.sent.at(-1).message.content, /choices were turned off/);
  assert.ok(!h.activeTools.includes("async_choice"));
  assert.ok(!h.activeTools.includes("interactive_choice"));
  await h.commands.get("choice").handler("on", h.ctx);
  assert.ok(h.activeTools.includes("async_choice"));
});

test("restore re-publishes pending questions and redelivers answers the agent never saw", () => {
  const bridge = fakeBridge();
  const attached = [];
  const decisionBridge = { attach: (value) => { attached.push(value); return { settleLocal() {} }; }, start() { throw new Error("must not refile"); }, dispose() {} };
  const posted = (id, question) => ({ type: "custom", customType: ASYNC_CHOICE_ENTRY_TYPE, data: { type: "posted", id, question, choices: normalizeChoices(choices), createdAt: Date.now(), timeoutMs: 0, deadline: null } });
  const entries = [
    posted("ac-pending", "Still waiting?"),
    { type: "custom", customType: ASYNC_CHOICE_ENTRY_TYPE, data: { type: "decision", id: "ac-pending", decisionId: "decision-1" } },
    posted("ac-unseen", "Answered offline?"),
    { type: "custom", customType: ASYNC_CHOICE_ENTRY_TYPE, data: { type: "resolved", id: "ac-unseen", result: { status: "selected", index: 0, choice: { label: "Alpha" }, source: "cacophony" }, notify: true } },
    posted("ac-seen", "Already delivered?"),
    { type: "custom", customType: ASYNC_CHOICE_ENTRY_TYPE, data: { type: "resolved", id: "ac-seen", result: { status: "freeform", text: "ok" }, notify: true } },
    { type: "custom_message", customType: ASYNC_CHOICE_MESSAGE_TYPE, details: { ids: ["ac-seen"] } },
  ];
  const h = harness({ ahpBridge: bridge, decisionBridge, entries });
  assert.deepEqual(bridge.calls.requested.map((request) => request.requestId), ["ac-pending"]);
  assert.equal(attached[0].decisionId, "decision-1");
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].message.details.ids, ["ac-unseen"]);
  assert.match(h.notifications.at(-1).message, /1 async question is still waiting/);
  // An answer arriving from Cacophony after restore flows through normally.
  attached[0].onResolution({ status: "selected", index: 2, source: "cacophony" });
  assert.match(h.sent.at(-1).message.content, /"Still waiting\?" → selected 3: "Gamma" .*via cacophony|"Still waiting\?" → selected 3: "Gamma"/);
});

test("Cacophony decision mirror files, polls, settles both ways, and degrades without discard", async () => {
  const calls = [];
  const remote = new Map();
  let discardSupported = true;
  const execFileImpl = (_command, args, _options, callback) => {
    calls.push(args);
    const [group, verb] = args;
    const value = (flag) => args[args.indexOf(flag) + 1];
    let out;
    if (group === "decision" && verb === "file") {
      const id = `decision-${remote.size + 1}`;
      remote.set(id, { id, status: "active", options: args.filter((_, i) => args[i - 1] === "--option") });
      out = { data: { decision_id: id, inserted: true } };
    } else if (verb === "list") out = { data: { decisions: [...remote.values()].filter((item) => item.status === "active") } };
    else if (verb === "show") out = { data: remote.get(value("--id")) || { found: false } };
    else if (verb === "resolve") { remote.get(value("--id")).status = "resolved"; out = { data: { resolved: true } }; }
    else if (verb === "discard") {
      if (!discardSupported) { callback(Object.assign(new Error("exit 2"), { code: 2 }), "", "error: unknown subcommand 'discard' for 'caco decision'. Allowed: file, list, resolve, show"); return; }
      remote.get(value("--id")).status = "discarded"; out = { data: { discarded: true } };
    }
    callback(null, JSON.stringify(out), "");
  };
  const timers = [];
  const bridge = createCacophonyDecisionBridge({
    env: { CACO_AGENT_ID: "agent-1", CACO_PROJECT: "proj" },
    execFileImpl,
    setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimer() {},
  });
  assert.equal(bridge.config.enabled, true);
  const normalized = normalizeChoices([...choices, { label: "Reply", appended: true, cacophonyAction: "freeformReply" }]);
  const resolutions = [];
  const warnings = [];
  const first = bridge.start({ asyncId: "ac-1", question: "Q1?", context: "why", choices: normalized, recommendIndex: 1, onDecisionId() {}, onResolution: (value) => resolutions.push(value), onWarning: (value) => warnings.push(value) });
  const second = bridge.start({ asyncId: "ac-2", question: "Q2?", choices: normalized, onResolution: (value) => resolutions.push(value), onWarning: (value) => warnings.push(value) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fileArgs = calls.find((args) => args[1] === "file");
  assert.deepEqual(fileArgs.filter((_, i) => fileArgs[i - 1] === "--option"), ["Alpha", "Beta", "Gamma"], "appended control rows are not filed");
  assert.equal(fileArgs[fileArgs.indexOf("--recommend") + 1], "Beta");
  assert.equal(fileArgs[fileArgs.indexOf("--filer") + 1], "agent-1");
  assert.equal(fileArgs[fileArgs.indexOf("--notify-filer") + 1], "false");
  assert.match(fileArgs[fileArgs.indexOf("--context") + 1], /why[\s\S]*\[1\] Beta — second[\s\S]*ac-1/);

  // Operator answers decision-1 in Cacophony; one list + one show per tick.
  Object.assign(remote.get("decision-1"), { status: "resolved", resolution: { selected_index: 2, selected_label: "Gamma" } });
  calls.length = 0;
  await bridge.pollNow();
  assert.deepEqual(resolutions, [{ status: "selected", index: 2, label: "Gamma", source: "cacophony" }]);
  assert.deepEqual(calls.map((args) => args[1]), ["list", "show"]);

  // Local withdrawal of the second discards it remotely.
  await second.settleLocal({ status: "cancelled", reason: "withdrawn" });
  assert.equal(remote.get("decision-2").status, "discarded");
  assert.equal(bridge.pendingCount, 0);

  // Older caco: discard is unknown; warn once, never invent an answer.
  discardSupported = false;
  const third = bridge.start({ asyncId: "ac-3", question: "Q3?", choices: normalized, onResolution() {}, onWarning: (value) => warnings.push(value) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await third.settleLocal({ status: "cancelled", reason: "withdrawn" });
  assert.equal(remote.get("decision-3").status, "active");
  assert.match(warnings.at(-1), /no `decision discard`/);
  assert.equal(first.handle.stopped, true);
});

test("decision outcome mapping and pure helpers", () => {
  assert.equal(decisionOutcome({ status: "active" }, 3), null);
  assert.deepEqual(decisionOutcome({ status: "resolved", resolution: { freeform_text: " hi " } }, 3), { status: "freeform", text: "hi", source: "cacophony" });
  assert.deepEqual(decisionOutcome({ status: "discarded" }, 3), { status: "cancelled", reason: "discarded", source: "cacophony" });
  assert.equal(decisionOutcome({ status: "resolved", resolution: { selected_index: 7 } }, 3).status, "cancelled");
  assert.ok(Buffer.byteLength(decisionContext({ context: "x".repeat(10_000), choices: [], asyncId: "ac" })) <= 4096);
  assert.throws(() => asyncChoiceQuestions({}), /question\+choices/);
  assert.equal(asyncChoiceQuestions({ question: "Q", choices, key: "k" })[0].key, "k");
  assert.match(formatAsyncDelivery([{ id: "ac-1", question: "Q", result: { status: "timeout", timeoutMs: 5 } }], 0), /expired unanswered/);
});

test("composite layout collapses the sidebar into a strip on narrow terminals and stays within width", () => {
  const records = ["Alpha question that is long enough to need truncation", "Beta"].map((question, index) => ({
    id: `ac-${index}`, question, context: "", state: new ChoiceStateMachine({ choices }), freeformMode: null, freeformText: "",
  }));
  for (const width of [40, 63, 64, 80, 140]) {
    const out = renderAsyncChoicesView({ records, focusIndex: 1, view: new ChoiceView(), theme, width, height: 14 });
    assert.equal(out.layout.sidebar, width >= 64);
    assert.ok(out.lines.length <= 14);
    for (const line of out.lines) assert.ok(choiceTextWidth(line) <= width, `${width}: ${line}`);
    if (!out.layout.sidebar) assert.match(out.lines[0], /‹ 2\/2 › Beta/);
  }
});

test("async_choice questions reach pi-durable-adaptor's bus and its answer steers the agent", async () => {
  // No Paratenic bridge: the TUI Pi is served only through pi-daemon (bd-4fc36c).
  const h = harness({ ahpBridge: null });
  const { details } = await h.post({ questions: [
    { question: "Which database?", choices, key: "db" },
    { question: "Which region?", choices: [{ label: "West" }, { label: "East" }], context: "Latency matters." },
  ] });
  const posted = h.events.emitted.filter((event) => event.name === DURABLE_QUESTION_EVENT).map((event) => event.value);
  assert.deepEqual(posted.map((question) => question.id).sort(), [...details.ids].sort(), "each question is published under its id");
  const region = posted.find((question) => question.question.startsWith("Which region?"));
  assert.match(region.question, /Latency matters\./, "the context travels with the question");
  assert.deepEqual(region.choices, ["West", "East"]);
  region.answer("East");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const steer = h.sent.find((entry) => JSON.stringify(entry.message).includes("East"));
  assert.ok(steer, "the answer is delivered to the agent");
  assert.equal(steer.options.deliverAs, "steer");
  assert.deepEqual(h.events.emitted.filter((event) => event.name === DURABLE_QUESTION_DONE_EVENT).map((event) => event.value.id), [region.id]);
});

// bd-831356, bd-fa99e4: the bridge was the largest client of Cacophony's decision API (a CLI per
// 3 s per question, and a `show` per decision per poll once its list was left unused).
function decisionHarness({ listFails = false, listOmits = new Set(), project = "proj" } = {}) {
  const calls = [];
  const remote = new Map();
  let clock = 1_000_000;
  const state = { listFails, listOmits };
  const execFileImpl = (_command, args, _options, callback) => {
    calls.push(args);
    const [, verb] = args;
    const value = (flag) => args[args.indexOf(flag) + 1];
    if (verb === "file") {
      const id = `decision-${remote.size + 1}`;
      remote.set(id, { id, status: "active" });
      return callback(null, JSON.stringify({ data: { decision_id: id } }), "");
    }
    if (verb === "list") {
      if (state.listFails) return callback(Object.assign(new Error("exit 1"), { code: 1 }), "", "error: daemon unavailable");
      return callback(null, JSON.stringify({ data: { decisions: [...remote.values()].filter((item) => item.status === "active" && !state.listOmits.has(item.id)) } }), "");
    }
    if (verb === "show") return callback(null, JSON.stringify({ data: remote.get(value("--id")) || { found: false } }), "");
    callback(null, JSON.stringify({ data: {} }), "");
  };
  const delays = [];
  const bridge = createCacophonyDecisionBridge({
    env: { CACO_AGENT_ID: "agent-1", CACO_PROJECT: project },
    execFileImpl,
    setTimer: (_fn, ms) => { delays.push(ms); return { unref() {} }; },
    clearTimer() {},
    now: () => clock,
  });
  return {
    bridge, calls, remote, delays, state,
    advance(ms) { clock += ms; },
    verbs() { return calls.map((args) => args[1]); },
    async file(onResolution = () => {}, warnings = []) {
      const started = bridge.start({ asyncId: `ac-${remote.size + 1}`, question: "Q?", choices: normalizeChoices(choices), onResolution, onWarning: (message) => warnings.push(message) });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return started;
    },
  };
}

test("decision polling slows as a question waits: 3 s while fresh, then a tenth of its age, at most a minute", async () => {
  assert.equal(decisionPollDelay(0), 3_000);
  assert.equal(decisionPollDelay(59_000), 3_000);
  assert.equal(decisionPollDelay(2 * 60_000), 12_000);
  assert.equal(decisionPollDelay(5 * 60_000), 30_000);
  assert.equal(decisionPollDelay(3 * 60 * 60_000), 60_000);
  assert.equal(resolveCacophonyDecisionConfig({ CACO_AGENT_ID: "a", CACO_PROJECT: "p" }).maxPollMs, 60_000);
  assert.equal(resolveCacophonyDecisionConfig({ CACO_AGENT_ID: "a", CACO_PROJECT: "p", PI_ASYNC_CHOICE_CACO_MAX_POLL_MS: "300000" }).maxPollMs, 300_000);

  const h = decisionHarness();
  await h.file();
  assert.deepEqual(h.delays, [3_000]);
  h.advance(20 * 60_000);
  await h.bridge.pollNow();
  assert.equal(h.delays.at(-1), 60_000, "an old question is read once a minute");
  // A new question brings the pace back to 3 s for itself.
  await h.file();
  h.advance(3_000);
  await h.bridge.pollNow();
  assert.equal(h.delays.at(-1), 3_000);
});

test("each poll is one list of the project's active decisions, matched by id, never by filer", async () => {
  const h = decisionHarness();
  await h.file();
  await h.file();
  await h.file();
  h.calls.length = 0;
  for (let i = 0; i < 5; i += 1) await h.bridge.pollNow();
  assert.deepEqual(h.verbs(), ["list", "list", "list", "list", "list"], "no show while the list holds every decision");
  const list = h.calls[0];
  assert.equal(list.includes("--filer"), false, "a filer the daemon stores in another form must not hide our decisions");
  assert.equal(list[list.indexOf("--project") + 1], "proj");
});

test("a decision the list leaves out while still active is read once, then only every 5 minutes; no latch", async () => {
  const h = decisionHarness();
  await h.file();
  await h.file();
  h.state.listOmits.add("decision-1");
  h.calls.length = 0;
  await h.bridge.pollNow();
  assert.deepEqual(h.verbs(), ["list", "show"]);
  for (let i = 0; i < 10; i += 1) { h.advance(3_000); await h.bridge.pollNow(); }
  assert.equal(h.verbs().filter((verb) => verb === "show").length, 1, "not shown again within the fallback period");
  h.advance(DECISION_FALLBACK_MS);
  await h.bridge.pollNow();
  assert.equal(h.verbs().filter((verb) => verb === "show").length, 2);
  // Its answer is still found, and the list is used again for the other.
  Object.assign(h.remote.get("decision-1"), { status: "resolved", resolution: { selected_index: 0 } });
  h.state.listOmits.clear();
  h.calls.length = 0;
  h.advance(DECISION_FALLBACK_MS);
  await h.bridge.pollNow();
  assert.deepEqual(h.verbs(), ["list", "show"]);
  assert.equal(h.bridge.pendingCount, 1);
});

test("a failing list backs off to a minute, then up to 5 minutes, with no show per decision per poll", async () => {
  const h = decisionHarness({ listFails: true });
  const warnings = [];
  await h.file(() => {}, warnings);
  await h.file(() => {}, warnings);
  h.calls.length = 0;
  await h.bridge.pollNow();
  assert.deepEqual(h.verbs(), ["list", "show", "show"], "each decision is read once when the list first fails");
  assert.match(warnings[0], /caco decision list failed \(retrying in 60s\): error: daemon unavailable/);
  assert.equal(h.delays.at(-1), 60_000);
  h.calls.length = 0;
  for (let i = 0; i < 20; i += 1) { h.advance(3_000); await h.bridge.pollNow(); }
  assert.deepEqual(h.verbs(), ["list"], "one retry after a minute, no shows");
  assert.equal(h.delays.at(-1) >= 60_000, true);
  // The retries double to the fallback period; the decisions are read at that pace.
  h.calls.length = 0;
  h.advance(5 * 60_000);
  await h.bridge.pollNow();
  assert.deepEqual(h.verbs(), ["list", "show", "show"]);
  // When the list works again, polling is as before.
  h.state.listFails = false;
  h.calls.length = 0;
  h.advance(5 * 60_000);
  await h.bridge.pollNow();
  await h.bridge.pollNow();
  assert.deepEqual(h.verbs(), ["list", "list"]);
});

test("a decision show cannot find is let go after three tries, with one warning", async () => {
  const h = decisionHarness();
  const warnings = [];
  const resolutions = [];
  await h.file((value) => resolutions.push(value), warnings);
  h.remote.delete("decision-1");
  for (let i = 0; i < 3; i += 1) { h.advance(DECISION_FALLBACK_MS); await h.bridge.pollNow(); }
  assert.equal(h.bridge.pendingCount, 0);
  assert.deepEqual(resolutions, [], "no answer is invented");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not visible from this node; no longer following it/);
  h.calls.length = 0;
  await h.bridge.pollNow();
  assert.deepEqual(h.verbs(), [], "nothing left to read");
});

// bd-a1258e: an answer given here that Cacophony did not take was tried once and forgotten, and
// its question stayed open there for good.
function settleHarness(answers) {
  const caco = fakeCaco();
  const timers = [];
  const warnings = [];
  const unsettled = [];
  const bridge = createCacophonyDecisionBridge({
    env: { CACO_AGENT_ID: "a1", CACO_PROJECT: "p" },
    execFileImpl: caco.execFile,
    setTimer: (run, ms) => { const timer = { run, ms, unref() {} }; timers.push(timer); return timer; },
    clearTimer: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
  });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    bridge, caco, warnings, unsettled, timers, settled,
    /** Let the one timer that waits run out; its delay. */
    async next() { const [timer] = timers.splice(0); timer.run(); await settled(); return timer.ms; },
    async ask(asyncId = "ac-1", extra = {}) {
      const started = bridge.start({ asyncId, question: "Ship it?", choices: normalizeChoices(choices), onWarning: (message) => warnings.push(message), onUnsettled: (message) => unsettled.push(message), ...extra });
      await settled();
      timers.length = 0;
      caco.answers.push(...(answers ?? []));
      return started;
    },
  };
}

test("an answer Cacophony did not take is given again until it has, and that is said once", async () => {
  const h = settleHarness(["down", "hangs", "busy"]);
  const question = await h.ask();
  await question.settleLocal({ status: "selected", index: 1, source: "keyboard" });
  assert.equal(h.caco.decisions.get("decision-1").status, "active", "`ok: false` with exit 0 is no confirmation");
  assert.equal(await h.next(), 5_000);
  assert.equal(await h.next(), 15_000);
  assert.equal(h.caco.decisions.get("decision-1").status, "active", "nor is `resolved: false` for one still open");
  assert.equal(await h.next(), 45_000);
  assert.deepEqual(h.caco.decisions.get("decision-1").resolution, { selected_index: 1 });
  assert.deepEqual(h.timers, [], "and then it is done");
  assert.equal(h.unsettled.length, 1);
  assert.match(h.unsettled[0], /decision-1 is not settled yet; trying again until it is: caco-daemon is not running/);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 400].map((tries) => settleRetryDelay(tries) / 1000), [5, 15, 45, 135, 300, 300, 300]);
});

test("a caco that was deleted under a running Pi is the PATH's instead (cacophony bd-a18aa9)", async () => {
  const { execCaco } = await import("../extensions/lib/cacophony-exec.js");
  const run = (command, fails) => new Promise((resolve) => {
    const tried = [];
    const execFile = (name, args, _options, callback) => { tried.push([name, ...args]); callback(fails[name] ?? null, "{}", ""); };
    execCaco(execFile, command, ["decision", "list"], {}, (error) => resolve([tried.map(([name]) => name), error?.message]));
  });
  const gone = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  assert.deepEqual(await run("/nix/store/old/bin/caco", {}), [["/nix/store/old/bin/caco"], undefined]);
  assert.deepEqual(await run("/nix/store/old/bin/caco", { "/nix/store/old/bin/caco": gone }), [["/nix/store/old/bin/caco", "caco"], undefined]);
  assert.deepEqual(await run("caco", { caco: gone }), [["caco"], "spawn ENOENT"], "tried once");
  assert.deepEqual(await run("/x/caco", { "/x/caco": new Error("down") }), [["/x/caco"], "down"], "a caco that answers is not replaced");
});

test("an answer in words may begin with a dash; one Cacophony has already is done at once", async () => {
  const h = settleHarness();
  const first = await h.ask("ac-1");
  await first.settleLocal({ status: "freeform", text: "--no, wait" });
  assert.deepEqual(h.caco.decisions.get("decision-1").resolution, { freeform_text: "--no, wait" });
  const second = await h.ask("ac-2");
  Object.assign(h.caco.decisions.get("decision-2"), { status: "resolved", resolution: { selected_index: 2 } });
  await second.settleLocal({ status: "selected", index: 0 });
  assert.deepEqual(h.caco.decisions.get("decision-2").resolution, { selected_index: 2 }, "its answer stays");
  assert.deepEqual([h.timers, h.unsettled], [[], []]);
});

test("a decision that is not there is let go, but only after about eight minutes of being told so", async () => {
  const h = settleHarness();
  const question = await h.ask();
  h.caco.decisions.clear();
  await question.settleLocal({ status: "cancelled", reason: "withdrawn" });
  let waited = 0;
  while (h.timers.length > 0) waited += await h.next();
  assert.equal(waited, 500_000);
  assert.match(h.unsettled[0], /decision-1 is not settled yet: Cacophony finds no such decision/);
});

test("an answer given while its filing failed finds the decision Cacophony filed all the same", async () => {
  const h = settleHarness();
  const execFile = h.caco.execFile;
  let cut = false;
  const bridge = createCacophonyDecisionBridge({
    env: { CACO_AGENT_ID: "a1", CACO_PROJECT: "p" },
    // The daemon files it, but caco is stopped before it says so.
    execFileImpl: (command, args, options, callback) => execFile(command, args, options, (error, stdout) => callback(args[1] === "file" && !cut ? (cut = true, new Error("timed out")) : error, stdout, "")),
    setTimer: () => ({ unref() {} }),
    clearTimer() {},
  });
  const question = bridge.start({ asyncId: "ac-1", question: "Ship it?", context: "x".repeat(9_000), choices: normalizeChoices(choices) });
  await h.settled();
  await question.settleLocal({ status: "selected", index: 2 });
  assert.deepEqual(h.caco.decisions.get("decision-1").resolution, { selected_index: 2 });
});

test("after a restart what ended here ends in Cacophony too; an open question is left alone and not filed twice", async () => {
  const posted = (id, question) => ({ type: "custom", customType: ASYNC_CHOICE_ENTRY_TYPE, data: { type: "posted", id, question, choices: normalizeChoices(choices), createdAt: Date.now(), timeoutMs: 0, deadline: null } });
  const custom = (data) => ({ type: "custom", customType: ASYNC_CHOICE_ENTRY_TYPE, data });
  const h = settleHarness();
  for (const id of ["ac-answered", "ac-withdrawn", "ac-open"]) await h.ask(id);
  h.bridge.dispose();
  h.caco.calls.length = 0;
  const timers = [];
  const decisionBridge = createCacophonyDecisionBridge({
    env: { CACO_AGENT_ID: "a1", CACO_PROJECT: "p" },
    execFileImpl: h.caco.execFile,
    setTimer: (run, ms) => { timers.push({ run, ms }); return { unref() {} }; },
    clearTimer() {},
  });
  h.caco.answers.push("down", "down");
  const session = harness({
    decisionBridge,
    entries: [
      posted("ac-answered", "Ship it?"),
      custom({ type: "decision", id: "ac-answered", decisionId: "decision-1" }),
      custom({ type: "resolved", id: "ac-answered", result: { status: "selected", index: 1, choice: { label: "Beta" } }, notify: false }),
      // Its decision's id was never noted.
      posted("ac-withdrawn", "Ship it?"),
      custom({ type: "resolved", id: "ac-withdrawn", result: { status: "cancelled", reason: "withdrawn" }, notify: false }),
      posted("ac-open", "Ship it?"),
      custom({ type: "decision", id: "ac-open", decisionId: "decision-3" }),
    ],
  });
  await h.settled();
  assert.deepEqual([...h.caco.decisions.values()].map((decision) => decision.status), ["active", "active", "active"], "Cacophony is down");
  h.caco.answers.length = 0;
  for (const timer of timers.splice(0)) if (timer.ms === 5_000) timer.run();
  await h.settled();
  assert.deepEqual([...h.caco.decisions.values()].map((decision) => decision.status), ["resolved", "discarded", "active"]);
  assert.deepEqual(h.caco.decisions.get("decision-1").resolution, { selected_index: 1 });
  // Kept in the session, not said: nobody knew yet that anything was left there.
  assert.deepEqual(session.appended.filter((entry) => entry.data.type === "unsettled").map((entry) => entry.data.message), ["caco decision list failed; ended questions are settled there once it works: caco-daemon is not running"]);
  assert.equal(session.notifications.some((note) => note.level === "warning"), false);

  // Asked, filed, and restarted before its decision's id was noted: that decision is taken up.
  const again = createCacophonyDecisionBridge({ env: { CACO_AGENT_ID: "a1", CACO_PROJECT: "p" }, execFileImpl: h.caco.execFile, setTimer: () => ({ unref() {} }), clearTimer() {} });
  const ids = [];
  again.start({ asyncId: "ac-open", question: "Ship it?", choices: normalizeChoices(choices), mayBeFiled: true, onDecisionId: (id) => ids.push(id) });
  await h.settled();
  assert.deepEqual(ids, ["decision-3"]);
  assert.equal(h.caco.decisions.size, 3);
});
