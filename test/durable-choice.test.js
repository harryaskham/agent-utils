// Choices for pi-daemon sessions (extensions/durable/choice.mjs, bd-ac1906): the questions are
// pi-daemon's question documents; async ones sit on background tasks marked blocking: false.
import test from "node:test";
import assert from "node:assert/strict";

import { fakeCaco } from "./helpers/fake-caco.js";
import { ASYNC_DOC, ASYNC_TASK, DECISION_TASK, INPUT_DOC, choiceResult, createAsyncChoiceTask, createChoiceCommands, createChoiceTools, createDecisionTask, normalizeChoices, questionContext, questionSummaries, resultText } from "../extensions/lib/durable-choice.js";

test("choices get ids and distinct shown labels; a settled question maps back to the choice", () => {
  const choices = normalizeChoices([{ label: "yes", headline: "Ship", summary: "go now", value: 1 }, { label: "no" }, { label: "maybe", headline: "Ship" }]);
  assert.deepEqual(choices.map((choice) => [choice.id, choice.shown]), [["1", "Ship"], ["2", "no"], ["3", "Ship (3)"]]);
  assert.equal(questionContext("Background.", choices), "Background.\nShip: go now");
  // Apart, for hosts that show a summary under its choice (pi-daemon bd-f254b2).
  assert.deepEqual(questionSummaries("Background.", choices), { summaries: { Ship: "go now" }, callerContext: "Background." });
  assert.deepEqual(questionSummaries(undefined, choices), { summaries: { Ship: "go now" } });
  assert.deepEqual(questionSummaries("Background.", normalizeChoices([{ label: "a" }, { label: "b" }])), {});
  // A context keeps its lines and indentation (Culture-Suplex, 7 Dec); other space runs and blank runs fold.
  const lines = "  Two lanes are free.\r\nPick  the\tone you want built first.\n\n\n\n- red: slow\n  - green: fast  \n\t- blue";
  assert.equal(questionContext(lines, choices), "Two lanes are free.\nPick the one you want built first.\n\n- red: slow\n  - green: fast\n  - blue\nShip: go now");
  assert.equal(questionSummaries(lines, choices).callerContext, "Two lanes are free.\nPick the one you want built first.\n\n- red: slow\n  - green: fast\n  - blue");
  assert.equal(questionContext("x".repeat(5000), []).length, 4000);
  assert.deepEqual(choiceResult(choices, { status: "answered", answer: "Ship" }), { status: "selected", index: 0, id: "1", label: "yes", value: 1 });
  assert.deepEqual(choiceResult(choices, { status: "answered", answer: "free" }), { status: "freeform", text: "free" });
  assert.deepEqual(choiceResult(choices, { status: "cancelled" }), { status: "cancelled" });
  assert.equal(resultText({ status: "selected", index: 1, label: "no" }), "selected 2: no");
  assert.throws(() => normalizeChoices([{ label: "only" }]), /at least two/);
});

/** A Durable session as far as the tools use it: documents by kind and owner, and tasks. */
function durable() {
  const docs = new Map();
  const tasks = [];
  let next = 10;
  const key = (token, owner) => `${token.definition.kind}:${owner ?? "session"}`;
  const tx = {
    async doc(token, owner) {
      if (token.definition.scope === "task" && typeof owner !== "number") throw new TypeError("task id must be a number");
      const at = key(token, owner);
      if (!docs.has(at)) docs.set(at, token.definition.initial());
      return docs.get(at);
    },
    async createTask(task, input, options) {
      const id = ++next;
      tasks.push({ id, name: task.definition.name, input, options });
      return id;
    },
  };
  return { docs, tasks, tx, commit: async (change) => JSON.parse(JSON.stringify((await change(tx)) ?? null)), question: (id) => docs.get(`${INPUT_DOC.definition.kind}:${id}`) };
}

test("async_choice posts non-blocking questions on background tasks; status and cancel read and settle them", async () => {
  const store = durable();
  const tools = Object.fromEntries(createChoiceTools({ now: () => 5 }).map((tool) => [tool.name, tool]));
  const api = { conversationId: 1, commit: (change) => store.commit(change) };
  const posted = await tools.async_choice.execute({ questions: [{ question: "Ship it?", key: "ship", choices: [{ label: "yes" }, { label: "no" }] }, { question: "Rename?", context: "The old name clashes.", choices: [{ label: "a", summary: "short" }, { label: "b" }] }] }, api, {});
  assert.match(posted.content[0].text, /^Posted 2 async questions \(2 pending\)/);
  // pi-durable 1.2 renamed a tool result's `content` to `output`: both, for either host.
  assert.deepEqual(posted.output, posted.content);
  assert.deepEqual(store.tasks.map((task) => [task.name, task.options.background, task.input.key]), [
    [ASYNC_TASK, true, "ship"],
    [ASYNC_TASK, true, undefined],
  ]);
  const [first, second] = posted.details.ids;
  assert.deepEqual(store.question(Number(first)), { status: "pending", question: "Ship it?", choices: ["yes", "no"], freeText: true, blocking: false });
  // Summaries folded into context for every host, and apart for those that show them under their choice.
  assert.deepEqual(store.question(Number(second)), { status: "pending", question: "Rename?", choices: ["a", "b"], freeText: true, context: "The old name clashes.\na: short", summaries: { a: "short" }, callerContext: "The old name clashes.", blocking: false });

  const status = await tools.async_choice_status.execute({ ids: ["ship"] }, api, {});
  assert.match(status.content[0].text, new RegExp(`^- ${first} \\[key=ship\\]: pending`));
  const withdrawn = await tools.async_choice_cancel.execute({ ids: [second] }, api, {});
  assert.equal(withdrawn.content[0].text, `Withdrew 1: ${second}`);
  assert.equal(store.question(Number(second)).status, "cancelled", "the question leaves the clients");
  assert.equal((await tools.async_choice_cancel.execute({}, api, {})).isError, true);
  assert.equal((await tools.async_choice.execute({ question: "x", choices: [{ label: "one" }] }, api, {})).isError, true);
});

test("the async task steers the conversation through call admission and records the answer", async t => {
  const key = Symbol.for("pi-daemon.call");
  t.after(() => { delete globalThis[key]; });
  let admitted;
  globalThis[key] = {
    submit(rt, conversation, draft, context) {
      admitted = draft.requestId;
      return conversation.submit(draft, context);
    },
  };
  const store = durable();
  const task = createAsyncChoiceTask({ batchMs: 0 });
  (await store.tx.doc(ASYNC_DOC)).records["12"] = { id: "12", status: "pending", question: "Ship it?" };
  const question = await store.tx.doc(INPUT_DOC, 12);
  Object.assign(question, { question: "Ship it?", choices: ["yes", "no"], blocking: false, status: "answered", answer: "yes" });
  const submitted = [];
  const commits = [];
  const runtime = {
    taskId: 12,
    conversationId: 1,
    signal: new AbortController().signal,
    watchDoc: async () => ({ value: { ...question }, start() {}, stop: async () => undefined }),
    conversation: async () => ({ submit: async (submission) => submitted.push(submission) }),
    commit: async (change) => commits.push(await change(store.tx)),
  };
  await task.definition.phases.wait({ input: { question: "Ship it?", key: "ship", choices: normalizeChoices([{ label: "yes" }, { label: "no" }]) } }, runtime, {});
  assert.deepEqual(submitted.map((submission) => [submission.content, submission.whenBusy, submission.requestId]), [['[async_choice answer] ship: "Ship it?" → yes (id 12)', "steer", "async-choice:12"]]);
  assert.equal(admitted, "async-choice:12");
  // The answer is told to the agent: a notification, not something typed into its conversation.
  assert.deepEqual(submitted[0].entry, { kind: "pi.user", data: { origin: { kind: "systemNotification" } } });
  assert.equal((await store.tx.doc(ASYNC_DOC)).records["12"].status, "answered");
  assert.equal(commits.at(-1).status, "terminal");
});

test("answers given together reach the agent as one message; a restarted task sends its batch again, once", async () => {
  const store = durable();
  const task = createAsyncChoiceTask({ batchMs: 30 });
  const records = (await store.tx.doc(ASYNC_DOC)).records;
  const submitted = [];
  const questions = { 21: "Ship it?", 22: "Rename?", 23: "Later?" };
  for (const [id, text] of Object.entries(questions)) {
    records[id] = { id, status: "pending", question: text };
    Object.assign(await store.tx.doc(INPUT_DOC, Number(id)), { question: text, choices: ["yes", "no"], blocking: false, status: "answered", answer: "yes" });
  }
  const memos = new Map();
  const runtimeFor = (taskId) => ({
    taskId,
    conversationId: 1,
    signal: new AbortController().signal,
    watchDoc: async (_doc, id) => ({ value: { ...store.question(id) }, start() {}, stop: async () => undefined }),
    conversation: async () => ({ submit: async (submission) => submitted.push(submission) }),
    commit: async (change) => change(store.tx),
    memo: async (name, ...rest) => {
      const key = `${taskId}:${name}`;
      if (rest.length === 1) return memos.get(key);
      if (!memos.has(key)) memos.set(key, JSON.parse(JSON.stringify(rest[0])));
      return memos.get(key);
    },
  });
  const run = (taskId) => task.definition.phases.wait({ input: { question: questions[taskId], choices: normalizeChoices([{ label: "yes" }, { label: "no" }]) } }, runtimeFor(taskId), {});

  // Two answered together: the first task to deliver sends both; the other sends nothing.
  await Promise.all([run(21), new Promise((resolve) => setTimeout(resolve, 5)).then(() => run(22))]);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].content, '[async_choice answer] "Ship it?" → yes (id 21)\n[async_choice answer] "Rename?" → yes (id 22)');
  assert.equal(submitted[0].whenBusy, "steer");
  assert.equal(submitted[0].requestId, "async-choice:21");
  assert.deepEqual([records["21"].status, records["22"].status], ["answered", "answered"]);

  // Task 21 restarted after delivering: the same batch again, the same request id (the conversation takes it once).
  await run(21);
  assert.equal(submitted.length, 2);
  assert.deepEqual([submitted[1].content, submitted[1].requestId], [submitted[0].content, submitted[0].requestId]);

  // An answer given later is a message of its own.
  await run(23);
  assert.equal(submitted.at(-1).content, '[async_choice answer] "Later?" → yes (id 23)');
});

test("an async answer's files reach the agent after its line, fitted to its model; a batch keeps each with its own answer", async (t) => {
  const bridgeKey = Symbol.for("pi-daemon.sessionMedia");
  const before = globalThis[bridgeKey];
  t.after(() => { globalThis[bridgeKey] = before; });
  const asked = [];
  globalThis[bridgeKey] = {
    async answerFiles(session, files, model) {
      asked.push([session, files.map((file) => file.label), model]);
      return files.map((file) => (file.mimeType === "image/png" ? { type: "image", data: file.label, mimeType: "image/png" } : { type: "text", text: `[Attachment "${file.label}"]` }));
    },
  };
  const file = (label, mimeType = "image/png") => ({ label, uri: `ahp-session:/s1/content/${label}`, mimeType, size: 3 });
  const store = durable();
  const records = (await store.tx.doc(ASYNC_DOC)).records;
  const answers = {
    31: { question: "Which bar?", answer: "yes", files: [file("bar.png"), file("notes.txt", "text/plain")] },
    32: { question: "Rename?", answer: "no" },
    33: { question: "Look right?", answer: "", files: [file("shot.png")] },
  };
  for (const [id, state] of Object.entries(answers)) {
    records[id] = { id, status: "pending", question: state.question };
    Object.assign(await store.tx.doc(INPUT_DOC, Number(id)), { choices: ["yes", "no"], blocking: false, status: "answered", ...state });
  }
  const submitted = [];
  const memos = new Map();
  const run = (taskId, runtime = {}) => createAsyncChoiceTask({ batchMs: 30 }).definition.phases.wait(
    { input: { question: answers[taskId].question, choices: normalizeChoices([{ label: "yes" }, { label: "no" }]) } },
    {
      taskId,
      conversationId: 1,
      signal: new AbortController().signal,
      env: async () => execEnvWith({ PI_DAEMON_SESSION_ID: "s1" }),
      agent: async () => ({ model: { provider: "p", modelId: "m" } }),
      models: { getModel: (provider, id) => ({ provider, id }) },
      watchDoc: async (_doc, id) => ({ value: { ...store.question(id) }, start() {}, stop: async () => undefined }),
      conversation: async () => ({ submit: async (submission) => submitted.push(submission) }),
      commit: async (change) => change(store.tx),
      memo: async (name, ...rest) => {
        const key = `${taskId}:${name}`;
        if (rest.length === 2 && !memos.has(key)) memos.set(key, JSON.parse(JSON.stringify(rest[0])));
        return memos.get(key);
      },
      ...runtime,
    },
    {},
  );
  await Promise.all([run(31), run(32), run(33)]);
  const sent = [
    { type: "text", text: '[async_choice answer] "Which bar?" → yes (id 31)' },
    { type: "image", data: "bar.png", mimeType: "image/png" },
    { type: "text", text: '[Attachment "notes.txt"]\n[async_choice answer] "Rename?" → no (id 32)\n[async_choice answer] "Look right?" → the files given with it, without words (id 33)' },
    { type: "image", data: "shot.png", mimeType: "image/png" },
  ];
  assert.deepEqual(submitted.map((each) => each.content), [sent]);
  assert.deepEqual(asked, [["s1", ["bar.png", "notes.txt"], { provider: "p", id: "m" }], ["s1", ["shot.png"], { provider: "p", id: "m" }]]);

  // Restarted after it: the same again, under the same request id.
  const { requestId } = submitted[0];
  await run(Number(requestId.split(":")[1]));
  assert.deepEqual([submitted[1].content, submitted[1].requestId], [sent, requestId]);

  // A host that cannot read them: the answer comes all the same, its files named.
  answers[34] = { question: "Now?", answer: "yes" };
  records["34"] = { id: "34", status: "pending", question: "Now?" };
  Object.assign(await store.tx.doc(INPUT_DOC, 34), { question: "Now?", choices: ["yes", "no"], blocking: false, status: "answered", answer: "yes", files: [file("late.png")] });
  globalThis[bridgeKey] = undefined;
  await run(34);
  assert.deepEqual(submitted.at(-1).content, [{ type: "text", text: '[async_choice answer] "Now?" → yes (id 34)\n[Attachment "late.png": ahp-session:/s1/content/late.png]' }]);
});

/** A Durable execution environment running commands with `vars` as its environment; its timeouts are seconds. */
function execEnvWith(vars) {
  return {
    async exec(command, options, context) {
      const { execFile } = await import("node:child_process");
      return new Promise((resolve) =>
        execFile(command[0], command.slice(1), { env: { PATH: process.env.PATH, ...vars }, timeout: (options?.timeout ?? 0) * 1000 }, (error, stdout, stderr) => {
          if (stdout) options?.onOutput?.(stdout, context, { stream: "stdout" });
          if (stderr) options?.onOutput?.(stderr, context, { stream: "stderr" });
          resolve({ ok: true, value: { exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0 } });
        }),
      );
    },
  };
}

test("the Cacophony mirror takes the session's identity and caco, never the worker's", async () => {
  const { sessionIdentity, execFileVia } = await import("../extensions/lib/durable-choice.js");
  assert.deepEqual(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1", CACO_PROJECT: "p" }), {}), { agentId: "a1", project: "p" });
  assert.deepEqual(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1", CACO_PROJECT: "p", CACO_BIN: "/x/caco" }), {}), { agentId: "a1", project: "p" }, "no path is kept with a question");
  assert.equal(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1" }), {}), undefined, "no project: no mirror");
  assert.equal(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1", CACO_PROJECT: "p", DISABLE_PI_CACO: "1" }), {}), undefined);
  assert.equal(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1", CACO_PROJECT: "p", PI_INCOGNITO: "true" }), {}), undefined);
  // execFile through the environment: stdout, and a failing command's error.
  const run = (command, args) => new Promise((resolve) => execFileVia(execEnvWith({ GREETING: "hi" }), {})(command, args, {}, (error, stdout) => resolve({ error: error?.message, stdout })));
  assert.deepEqual(await run("sh", ["-c", "printf %s \"$GREETING\""]), { error: undefined, stdout: "hi" });
  assert.match((await run("sh", ["-c", "echo nope >&2; exit 3"])).error, /nope/);
  // Durable's timeouts are seconds, execFile's milliseconds: a caco that hangs is stopped after its 30 s.
  const limits = [];
  const noting = { exec: async (_command, options) => { limits.push(options.timeout); return { ok: true, value: { exitCode: 0 } }; } };
  for (const options of [{ timeout: 30_000 }, { timeout: 200 }, undefined]) await new Promise((resolve) => execFileVia(noting, {})("caco", [], options, resolve));
  assert.deepEqual(limits, [30, 1, 30]);
});

test("/answer ID TEXT answers a choice question in words; one that takes its choices only, or is settled, is refused", async () => {
  const store = durable();
  const tools = Object.fromEntries(createChoiceTools({ now: () => 5 }).map((tool) => [tool.name, tool]));
  const api = { conversationId: 1, commit: (change) => store.commit(change) };
  await tools.async_choice.execute({ question: "Pet's name?", choices: [{ label: "Rex" }, { label: "Tom" }] }, api, {});
  const [{ id }] = store.tasks;
  assert.equal(store.question(id).freeText, true, "its choices are suggestions");
  const { answer } = createChoiceCommands();
  const notices = [];
  const kept = [];
  const ctx = (extra = {}) => ({
    context: {},
    keep: (value) => kept.push(value),
    notify: (text) => notices.push(text),
    harness: {
      commit: (change) => store.commit(change),
      snapshot: async (token, owner) => store.docs.get(`${token.definition.kind}:${owner}`),
      inspect: async () => ({ tasks: store.tasks.map((task) => ({ record: { id: task.id, kind: task.name } })) }),
      ...extra,
    },
  });
  await answer.run(`${id} Bella the cat`, ctx());
  assert.deepEqual(kept, [false], "not kept as a chat entry: the answer reaches the chat itself (pi-daemon #598)");
  assert.deepEqual(store.question(id), { ...store.question(id), status: "answered", answer: "Bella the cat" });
  assert.equal(notices.at(-1), `Answered question ${id}: Bella the cat`);
  // The async task then reports it as an answer in words.
  assert.deepEqual(choiceResult(normalizeChoices([{ label: "Rex" }, { label: "Tom" }]), store.question(id)), { status: "freeform", text: "Bella the cat" });

  await assert.rejects(answer.run(`${id} again`, ctx()), /already answered or withdrawn/);
  await assert.rejects(answer.run("999 hello", ctx()), /no question 999/);
  await assert.rejects(answer.run("hello", ctx()), /usage: \/answer ID TEXT/);

  // ask_user's question (no freeText, not an async choice's task) takes its choices only.
  Object.assign(await store.tx.doc(INPUT_DOC, 50), { question: "Proceed?", choices: ["yes", "no"], status: "pending" });
  await assert.rejects(answer.run("50 maybe", ctx()), /takes one of its choices only/);
  assert.equal(store.question(50).status, "pending");
  // An async choice asked before freeText was recorded is still ours.
  Object.assign(await store.tx.doc(INPUT_DOC, 51), { question: "Old?", choices: ["a", "b"], status: "pending" });
  store.tasks.push({ id: 51, name: ASYNC_TASK, input: {}, options: {} });
  await answer.run("51 neither", ctx());
  assert.equal(store.question(51).answer, "neither");
});

/** A question in a session with a Cacophony identity: its task's runs, and what is kept between them. */
async function askedInCacophony(caco, { taskId = 12, question = "Ship it?" } = {}) {
  const store = durable();
  const memos = new Map();
  const submitted = [];
  const lines = [];
  const decisionTask = createDecisionTask({ log: (line) => lines.push(line) });
  const task = createAsyncChoiceTask({ batchMs: 0, decisionTask, log: (line) => lines.push(line) });
  const input = { question, choices: normalizeChoices([{ label: "yes" }, { label: "no" }]) };
  (await store.tx.doc(ASYNC_DOC)).records[taskId] = { id: String(taskId), status: "pending", question, askedAt: Date.now() };
  Object.assign(await store.tx.doc(INPUT_DOC, taskId), { question, choices: ["yes", "no"], blocking: false });
  const watches = new Set();
  // A run of the task, as a host does one after another: `runtime.signal` ends it.
  const runtimeFor = (id, { env = async () => caco.env(), now = () => 0 } = {}) => {
    const run = new AbortController();
    const states = [];
    return {
      states,
      stop: () => run.abort(new Error("restart")),
      taskId: id,
      conversationId: 1,
      signal: run.signal,
      env,
      now,
      snapshot: async (token, owner) => store.docs.get(`${token.definition.kind}:${typeof owner === "number" ? owner : "session"}`),
      watchDoc: async () => ({ value: { ...store.question(id) }, start: (call) => watches.add(() => call({ ...store.question(id) })), stop: async () => undefined }),
      conversation: async () => ({ submit: async (submission) => submitted.push(submission) }),
      commit: async (change) => { const state = await change(store.tx); if (state) states.push(state); await Promise.all([...watches].map((tell) => tell())); return state; },
      memo: async (name, ...rest) => {
        if (rest.length === 1) return memos.get(name);
        if (!memos.has(name)) memos.set(name, rest[0]);
        return memos.get(name);
      },
      sleepUntil: async (until, checkpoint) => states.push({ status: "sleeping", until, checkpoint }),
    };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    store, memos, submitted, lines, decisionTask, task, tick,
    record: () => store.docs.get(`${ASYNC_DOC.definition.kind}:session`).records[taskId],
    /** The task waits for the answer: `{ runtime, ended }`. */
    wait(options) { const runtime = runtimeFor(taskId, options); return { runtime, ended: task.definition.phases.wait({ input }, runtime, {}) }; },
    async answer(change) { Object.assign(store.question(taskId), change); await Promise.all([...watches].map((tell) => tell())); },
    async abort() { await task.definition.abort({ input }, runtimeFor(taskId), {}); },
    /** Run the decision's task until it ends or sleeps; what it left. */
    async settle(checkpoint = decisionTask.definition.initial(), options) {
      const runtime = runtimeFor(99, options);
      await decisionTask.definition.phases.settle({ input: JSON.parse(JSON.stringify(store.tasks.find((entry) => entry.name === DECISION_TASK).input)), state: { checkpoint } }, runtime, {});
      return runtime.states.at(-1);
    },
  };
}

test("an answer reaches the agent while Cacophony is down, and Cacophony once it is back, over a restart (bd-a1258e)", async () => {
  const caco = fakeCaco();
  const session = await askedInCacophony(caco);
  const first = session.wait();
  await session.tick();
  assert.equal(caco.decisions.get("decision-1").status, "active", "asked in Cacophony too, and open there while it is open here");

  // Restarted while it waits: the same decision, and nobody is asked who the session is.
  first.runtime.stop();
  await assert.rejects(first.ended);
  assert.deepEqual([session.memos.get("cacophonyDecision"), session.memos.get("cacophonyIdentity")], ["decision-1", { agentId: "a1", project: "p" }]);
  assert.equal(session.store.tasks.length, 0, "a question that is still open is left alone");
  const second = session.wait({ env: async () => ({ async exec(command, options) { assert.ok(command.length > 3, "caco, not who the session is"); return caco.env().exec(command, options); } }) });
  await session.tick();

  caco.answers.push("down", "hangs");
  await session.answer({ status: "answered", answer: "no" });
  await second.ended;
  assert.equal(session.submitted[0].content, '[async_choice answer] "Ship it?" → no (id 12)');
  assert.equal(session.record().status, "answered");
  assert.deepEqual(session.store.tasks.map((task) => [task.name, task.options.background, task.input.decisionId, task.input.result]), [[DECISION_TASK, true, "decision-1", { status: "selected", index: 1 }]]);
  assert.equal(caco.decisions.size, 1);

  let left = await session.settle();
  assert.deepEqual(left, { status: "sleeping", until: 5_000, checkpoint: { phase: "settle", tries: 1, missing: 0, said: true } });
  left = await session.settle(left.checkpoint, { now: () => 5_000 });
  assert.deepEqual([left.until, left.checkpoint.tries], [20_000, 2]);
  assert.equal(caco.decisions.get("decision-1").status, "active");
  // Stored sleeps: a session restarted here goes on from this checkpoint.
  assert.deepEqual(await session.settle(left.checkpoint), { status: "terminal", outcome: { status: "completed", result: { settled: true } } });
  assert.deepEqual(caco.decisions.get("decision-1").resolution, { selected_index: 1 });
  assert.deepEqual(session.lines, ["async_choice 12: Cacophony decision-1 is not settled (trying again until it is): caco-daemon is not running"]);
});

test("a question that was open while its caco was replaced and deleted ends in Cacophony too (cacophony bd-a18aa9)", async (t) => {
  const { chmod, mkdir, mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "caco-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  /** A caco at `name` that notes which it is and what it was asked; its path. */
  const install = async (name) => {
    await mkdir(join(dir, name), { recursive: true });
    const path = join(dir, name, "caco");
    await writeFile(path, `#!/bin/sh
echo "${name} $2" >> "${dir}/calls"
case "$2" in
  file) echo '{"ok":true,"data":{"decision_id":"decision-1","inserted":true}}' ;;
  resolve) echo '{"ok":true,"data":{"resolved":true}}' ;;
  *) echo '{"ok":true,"data":{"decisions":[]}}' ;;
esac
`);
    await chmod(path, 0o755);
    return path;
  };
  const calls = async () => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
  const until = async (done) => { for (let i = 0; i < 400 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 10)); };
  const vars = { CACO_AGENT_ID: "a1", CACO_PROJECT: "p", CACO_BIN: await install("old") };
  const env = async () => execEnvWith(vars);

  const session = await askedInCacophony(fakeCaco());
  const first = session.wait({ env });
  await until(() => session.memos.has("cacophonyDecision"));
  assert.deepEqual([session.memos.get("cacophonyDecision"), session.memos.get("cacophonyIdentity")], ["decision-1", { agentId: "a1", project: "p" }]);
  first.runtime.stop();
  await assert.rejects(first.ended);

  // The update: another caco, and the old one deleted.
  await rm(join(dir, "old"), { recursive: true });
  vars.CACO_BIN = await install("new");
  const second = session.wait({ env });
  await session.answer({ status: "answered", answer: "yes" });
  await second.ended;
  const left = session.store.tasks.find((task) => task.name === DECISION_TASK);
  // As one stored before this change, with the path it was asked by.
  left.input.identity.bin = join(dir, "old", "caco");
  assert.deepEqual(await session.settle(undefined, { env }), { status: "terminal", outcome: { status: "completed", result: { settled: true } } });
  assert.equal((await calls()).at(-1), "new resolve");
  assert.deepEqual(session.lines, []);

  // A session whose CACO_BIN still names the deleted one has the PATH's.
  const stale = { ...vars, CACO_BIN: join(dir, "old", "caco"), PATH: `${join(dir, "path")}:${process.env.PATH}` };
  await install("path");
  assert.equal((await session.settle(undefined, { env: async () => execEnvWith(stale) })).status, "terminal");
  assert.equal((await calls()).at(-1), "path resolve");
});

test("a question stopped with its session is withdrawn in Cacophony; one Cacophony answered needs nothing more", async () => {
  const caco = fakeCaco();
  const stopped = await askedInCacophony(caco);
  const run = stopped.wait();
  await stopped.tick();
  run.runtime.stop();
  await assert.rejects(run.ended);
  await stopped.abort();
  assert.equal(stopped.record().status, "cancelled");
  assert.equal((await stopped.settle()).status, "terminal");
  assert.equal(caco.decisions.get("decision-1").status, "discarded");

  // No identity: nothing was filed, and nothing is left behind.
  const alone = await askedInCacophony(caco);
  const wait = alone.wait({ env: async () => caco.env({ agentId: "" }) });
  await alone.tick();
  await alone.answer({ status: "answered", answer: "yes" });
  await wait.ended;
  assert.deepEqual([alone.store.tasks, caco.decisions.size], [[], 1]);
});

test("a decision whose id was lost is found by its question, and only that one", async () => {
  const caco = fakeCaco();
  const file = (question, filer, filed_at = new Date().toISOString()) => {
    const id = `decision-${caco.decisions.size + 1}`;
    caco.decisions.set(id, { id, status: "active", question, filer, options: ["yes", "no"], context: "Pi async_choice 12; answer here or in Pi.", filed_at });
    return id;
  };
  // Other sessions' questions may have the same number, and even the same words.
  const others = [file("Ship it?", "node:p:a2"), file("Rename it?", "a1"), file("Ship it?", "a1", "2026-01-01T00:00:00Z"), file("Ship it?", "a1", "")];
  const own = file("Ship it?", "node:p:a1");
  const session = await askedInCacophony(caco);
  session.memos.set("cacophonyIdentity", { agentId: "a1", project: "p" });
  await session.abort();
  assert.equal(session.store.tasks[0].input.decisionId, undefined);
  assert.equal((await session.settle()).status, "terminal");
  assert.equal(caco.decisions.get(own).status, "discarded");
  assert.deepEqual(others.map((id) => caco.decisions.get(id).status), ["active", "active", "active", "active"]);
});
