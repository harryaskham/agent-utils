// Choices for pi-daemon sessions (extensions/durable/choice.mjs, bd-ac1906): the questions are
// pi-daemon's question documents; async ones sit on background tasks marked blocking: false.
import test from "node:test";
import assert from "node:assert/strict";

import { ASYNC_DOC, ASYNC_TASK, INPUT_DOC, choiceResult, createAsyncChoiceTask, createChoiceCommands, createChoiceTools, normalizeChoices, questionContext, questionSummaries, resultText } from "../extensions/lib/durable-choice.js";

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

/** A Durable execution environment running commands with `vars` as its environment. */
function execEnvWith(vars) {
  return {
    async exec(command, options, context) {
      const { execFile } = await import("node:child_process");
      return new Promise((resolve) =>
        execFile(command[0], command.slice(1), { env: { PATH: process.env.PATH, ...vars }, timeout: options?.timeout }, (error, stdout, stderr) => {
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
  assert.deepEqual(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1", CACO_PROJECT: "p", CACO_BIN: "/x/caco" }), {}), { agentId: "a1", project: "p", bin: "/x/caco" });
  assert.equal(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1" }), {}), undefined, "no project: no mirror");
  assert.equal(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1", CACO_PROJECT: "p", DISABLE_PI_CACO: "1" }), {}), undefined);
  assert.equal(await sessionIdentity(execEnvWith({ CACO_AGENT_ID: "a1", CACO_PROJECT: "p", PI_INCOGNITO: "true" }), {}), undefined);
  // execFile through the environment: stdout, and a failing command's error.
  const run = (command, args) => new Promise((resolve) => execFileVia(execEnvWith({ GREETING: "hi" }), {})(command, args, {}, (error, stdout) => resolve({ error: error?.message, stdout })));
  assert.deepEqual(await run("sh", ["-c", "printf %s \"$GREETING\""]), { error: undefined, stdout: "hi" });
  assert.match((await run("sh", ["-c", "echo nope >&2; exit 3"])).error, /nope/);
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
