// /goal for pi-daemon sessions (extensions/lib/durable-goal.js through loop.mjs): goals share the
// loops document and numbers; /goal adds one (a conversation may have several); one task per
// conversation nudges for all its open goals in one message until goal_done ends each. A goal ends
// only when it is ended (goal_done, the operator): an interruption pauses it until a later run
// is answered, its nudge limit until /goal resume, and failed runs are tried again, further apart.
// A goal adds nothing to the system prompt (bd-044e99): the nudges are all the agent is told.
import test from "node:test";
import assert from "node:assert/strict";

import { LOOPS_DOC, createLoopCommands, createLoopTask } from "../extensions/lib/durable-loop.js";
import {
  GOAL_FAILURE_BACKOFF_MS,
  GOAL_MAX_FAILURE_BACKOFF_MS,
  GOAL_RESUME_TASK,
  GOAL_TASK,
  createGoalCommands,
  createGoalResumeTask,
  createGoalTask,
  createGoalTools,
  goalNudge,
  goalResumeHook,
  parseGoalArgs,
} from "../extensions/lib/durable-goal.js";
import * as goalModule from "../extensions/lib/durable-goal.js";
import { extension } from "../extensions/durable/loop.mjs";
import { liveLoopSchedules, nextLoopIn } from "../extensions/lib/loop-indicator.js";
import { loopStatus } from "../extensions/durable/loop-client.js";

/** A Durable session as far as loops and goals use it: documents, tasks and their aborts. */
function durable() {
  const docs = new Map();
  const tasks = [];
  const aborted = [];
  let next = 0;
  const tx = {
    async doc(token) {
      if (!docs.has(token.definition.kind)) docs.set(token.definition.kind, token.definition.initial());
      return docs.get(token.definition.kind);
    },
    async createTask(task, input, options) {
      const id = ++next;
      tasks.push({ record: { id, kind: task.definition.name, conversationId: options.conversationId, input, background: options.background } });
      return id;
    },
  };
  const commit = async (change) => JSON.parse(JSON.stringify((await change(tx)) ?? null));
  const registry = () => docs.get(LOOPS_DOC.definition.kind);
  return { docs, tasks, aborted, tx, commit, registry };
}

function commandContext(store, conversationId = 1) {
  const notices = [];
  return {
    notices,
    ctx: {
      sessionId: "s",
      conversationId,
      context: {},
      notify: (text) => notices.push(text),
      harness: {
        commit: (change) => store.commit(change),
        inspect: async () => ({ tasks: store.tasks.filter((entry) => !store.aborted.includes(entry.record.id)) }),
        snapshot: async () => store.registry(),
        abortTask: async (id) => void store.aborted.push(id),
      },
    },
  };
}

test("/goal arguments: add one (with --max), list, and done or stop one, all, or the only one", () => {
  assert.deepEqual(parseGoalArgs(""), { verb: "list" });
  assert.deepEqual(parseGoalArgs("list"), { verb: "list" });
  assert.deepEqual(parseGoalArgs("stop"), { verb: "stop", which: undefined });
  assert.deepEqual(parseGoalArgs("clear all"), { verb: "stop", which: "all" });
  assert.deepEqual(parseGoalArgs("done 3"), { verb: "done", which: 3 });
  assert.deepEqual(parseGoalArgs("stop #12"), { verb: "stop", which: 12 });
  assert.match(parseGoalArgs("done three").error, /Not a goal number/);
  assert.deepEqual(parseGoalArgs("resume"), { verb: "resume", which: undefined });
  assert.deepEqual(parseGoalArgs("resume #3"), { verb: "resume", which: 3 });
  assert.deepEqual(parseGoalArgs("Resume all"), { verb: "resume", which: "all" });
  assert.deepEqual(parseGoalArgs("resume the migration"), { goal: "resume the migration", maxNudges: 50 }, "a goal that begins with the word");
  assert.deepEqual(parseGoalArgs("all tests pass on main"), { goal: "all tests pass on main", maxNudges: 50 });
  assert.deepEqual(parseGoalArgs("--max 5 ship the release"), { goal: "ship the release", maxNudges: 5 });
  assert.deepEqual(parseGoalArgs("ship it --max=7"), { goal: "ship it", maxNudges: 7 });
  assert.match(parseGoalArgs("ship --max 0").error, /--max/);
  assert.match(parseGoalArgs("--max 3").error, /^Usage/);
});

test("/goal adds goals as /loop adds loops: one task per conversation, listed, ended one at a time or all", async () => {
  let clock = 1_000_000;
  const store = durable();
  const goalTask = createGoalTask();
  const { goal } = createGoalCommands({ task: goalTask, now: () => clock });
  const { loop, loops } = createLoopCommands({ task: createLoopTask(), now: () => clock });
  const { ctx, notices } = commandContext(store);

  await loop.run("5m Check the inbox", ctx);
  await goal.run("--max 20 all tests pass on main", ctx);
  assert.match(notices.at(-1), /^Goal #2 added: "all tests pass on main"\. .*after 20 nudges the goal pauses until \/goal resume 2\..*\/goal done 2 or \/goal stop 2/);
  await goal.run("docs updated", ctx);
  assert.match(notices.at(-1), /^Goal #3 added: "docs updated"\..* 2 goals are open; each nudge lists them all\./);
  const goalTasks = store.tasks.filter((entry) => entry.record.kind === GOAL_TASK);
  assert.equal(goalTasks.length, 1, "the conversation's goals share one task");
  assert.equal(goalTasks[0].record.background, true);
  assert.deepEqual(store.registry().loops["2"], { taskId: "2", kind: "goal", prompt: "all tests pass on main", maxNudges: 20, nudges: 0, startedAt: clock, conversationId: 1 });
  assert.equal(store.registry().loops["3"].taskId, "2");

  clock += 120_000;
  await goal.run("", ctx);
  assert.equal(notices.at(-1), '#2: goal — "all tests pass on main" (0 nudges of 20, running 2m)\n#3: goal — "docs updated" (0 nudges of 50, running 2m)');
  await loops.run("", ctx);
  assert.match(notices.at(-1), /^#1: every 5m .*\n#2: goal .*\n#3: goal /);

  // /loop stop all stops schedules, not goals.
  await loop.run("stop all", ctx);
  assert.equal(notices.at(-1), "Stopped 1 loop(s).");
  assert.equal(store.registry().loops["2"].stopped, undefined);

  // With several open, /goal stop asks which; /goal done N ends one, and their task goes on.
  await goal.run("stop", ctx);
  assert.match(notices.at(-1), /^2 goals are open: \/goal stop N, or \/goal stop all\.\n#2: .*\n#3: /);
  await goal.run("done 2", ctx);
  assert.equal(notices.at(-1), 'Goal #2 marked done: "all tests pass on main".');
  assert.deepEqual(store.registry().loops["2"].done, { summary: "marked done by the operator", by: "operator", at: clock });
  assert.deepEqual(store.aborted, [1], "only the stopped loop's task: the goals' task still has #3");
  // /loop stop N on a goal with siblings leaves their task too.
  await goal.run("third thing", ctx);
  await loop.run("stop 4", ctx);
  assert.equal(store.registry().loops["4"].stopped, true);
  assert.deepEqual(store.aborted, [1]);

  // Another conversation's goals have their own task; the only open goal needs no number.
  const other = commandContext(store, 7);
  await goal.run("write the docs", other.ctx);
  assert.equal(store.tasks.filter((entry) => entry.record.kind === GOAL_TASK).length, 2);
  await goal.run("stop", other.ctx);
  assert.match(other.notices.at(-1), /^Goal #5 stopped: "write the docs"\./);
  assert.deepEqual(store.aborted, [1, 3], "its task had no goal left");

  await goal.run("stop all", ctx);
  assert.equal(notices.at(-1), 'Goal #3 stopped: "docs updated".');
  assert.deepEqual(store.aborted, [1, 3, 2]);
  await goal.run("stop 9", ctx);
  assert.equal(notices.at(-1), "No open goal #9.");
  await goal.run("", ctx);
  assert.match(notices.at(-1), /^No goals\./);
});

test("goal_done ends the goal named by id; the only open goal needs none; several need one", async () => {
  const store = durable();
  const goalTask = createGoalTask();
  const { goal } = createGoalCommands({ task: goalTask, now: () => 5 });
  const [goalDone] = createGoalTools({ task: goalTask, now: () => 9 });
  const { ctx } = commandContext(store);
  const api = { conversationId: 1, commit: (change) => store.commit(change) };

  assert.equal((await goalDone.execute({ summary: "done" }, api, {})).isError, true);
  await goal.run("all tests pass", ctx);
  await goal.run("docs updated", ctx);
  const several = await goalDone.execute({ summary: "green" }, api, {});
  assert.equal(several.isError, true);
  assert.match(several.output[0].text, /pass the id[\s\S]*#1: all tests pass\n#2: docs updated/);
  const one = await goalDone.execute({ id: 1, summary: "CI green on main at abc123" }, api, {});
  assert.equal(one.output[0].text, "Goal #1 done. 1 goal still open.");
  assert.deepEqual(store.registry().loops["1"].done, { summary: "CI green on main at abc123", blocked: false, by: "agent", at: 9 });
  assert.equal((await goalDone.execute({ id: 7, summary: "x" }, api, {})).isError, true);
  const elsewhere = await goalDone.execute({ id: 2, summary: "x" }, { ...api, conversationId: 3 }, {});
  assert.equal(elsewhere.isError, true, "another conversation's goal is not this agent's to end");
  const last = await goalDone.execute({ summary: "README and docs/goal.md", blocked: false }, api, {});
  assert.equal(last.output[0].text, "Goal #2 done. No more nudges.");
  assert.equal((await goalDone.execute({ summary: "" }, api, {})).isError, true);
});

/** The goal task's runtime: the session's registry, one conversation, commits and sleeps. */
function goalRuntime(store, { taskId = 1, settle = () => ({ status: "done" }) } = {}) {
  const submitted = [];
  const results = [];
  let idleWaits = 0;
  const runtime = {
    taskId,
    conversationId: 1,
    snapshot: async () => store.registry(),
    conversation: async () => ({
      waitForIdle: async () => void idleWaits++,
      submit: async (draft) => {
        submitted.push(draft);
        return { wait: async () => settle(draft, submitted.length) };
      },
    }),
    commit: async (change) => {
      const result = await store.commit(change);
      results.push(result);
      return result;
    },
    sleepUntil: () => {},
  };
  return { runtime, submitted, results, idleWaits: () => idleWaits };
}

const at = Date.parse("2026-11-08T12:00:00Z");
const watch = (task, checkpoint = { phase: "watch", nudges: 0, failures: 0 }) => ({ input: { conversationId: 1, startedAt: 0 }, state: { checkpoint } });

async function goals(texts) {
  const store = durable();
  const task = createGoalTask({ now: () => at, timeZone: "UTC" });
  const { goal } = createGoalCommands({ task, now: () => 1 });
  for (const text of texts) await goal.run(text, commandContext(store).ctx);
  return { store, task };
}

test("a nudge re-reads open goals after the call, and uses the host's guarded submission", async t => {
  const { store, task } = await goals(["first", "second"]);
  const run = goalRuntime(store);
  const key = Symbol.for("pi-daemon.call");
  t.after(() => { delete globalThis[key]; });
  let admitted;
  globalThis[key] = {
    async wait() { delete store.registry().loops["1"]; },
    submit(rt, conversation, draft, context) {
      admitted = draft.requestId;
      return conversation.submit(draft, context);
    },
  };
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.equal(admitted, "goal:1:1");
  assert.doesNotMatch(run.submitted[0].content, /first/);
  assert.match(run.submitted[0].content, /second/);
});

test("one nudge lists every open goal, counts a nudge for each, and the task ends when none is left", async () => {
  const { store, task } = await goals(["all tests pass", "--max 2 docs updated"]);
  const run = goalRuntime(store);
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.equal(run.idleWaits(), 1, "it waits for the conversation's own work first");
  assert.equal(run.submitted.length, 1, "one nudge for both goals");
  assert.equal(run.submitted[0].requestId, "goal:1:1", "one request id per nudge, so a retried nudge is the same submission");
  assert.equal(run.submitted[0].whenBusy, "followUp");
  assert.deepEqual(run.submitted[0].entry, { kind: "pi.user", data: { origin: { kind: "automation" } } }, "a nudge is an automation's input, not typed");
  assert.equal(run.submitted[0].content, `[2026-11-08 12:00:00 UTC] ${goalNudge([{ number: 1, prompt: "all tests pass" }, { number: 2, prompt: "docs updated" }])}`);
  assert.match(run.submitted[0].content, /\[goals\] Keep working toward these 2 goals:\n- #1: all tests pass\n- #2: docs updated\n/);
  assert.deepEqual(run.results.at(-1), { status: "running", checkpoint: { phase: "watch", nudges: 1, failures: 0 } });
  assert.equal(store.registry().loops["1"].nudges, 1);
  assert.equal(store.registry().loops["2"].nudges, 1);

  // #2 reaches its limit of 2 and is paused, kept; #1 goes on, alone. The nudge that is #2's
  // last says so of #2 alone: nothing else tells the agent it is no longer nudged for it.
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 1, failures: 0 }), run.runtime, {});
  assert.match(
    run.submitted.at(-1).content,
    /\[goals\] Keep working toward these 2 goals:\n- #1: all tests pass\n- #2: docs updated \(nudge 2 of 2, the last: after this run it stays open but paused, with no more nudges until the operator resumes it\)\nWhen one is/,
  );
  assert.deepEqual(store.registry().loops["2"], { taskId: "1", kind: "goal", prompt: "docs updated", maxNudges: 2, nudges: 2, startedAt: 1, conversationId: 1, lastAt: at, paused: "its nudge limit", pausedAt: at });
  assert.deepEqual(run.results.at(-1), { status: "running", checkpoint: { phase: "watch", nudges: 2, failures: 0 } }, "the task goes on for #1");
  assert.equal(store.registry().loops["1"].nudges, 2);
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 2, failures: 0 }), run.runtime, {});
  assert.equal(run.submitted.at(-1).content, `[2026-11-08 12:00:00 UTC] ${goalNudge([{ number: 1, prompt: "all tests pass" }])}`);
  assert.match(run.submitted.at(-1).content, /^\[[^\]]+\] \[goal #1\] Keep working toward this goal: all tests pass\nWhen it is fully done and checked, call goal_done with id 1/);

  // The agent called goal_done for #1 during the next run: the task ends and forgets it.
  const done = goalRuntime(store, {
    settle: () => {
      store.registry().loops["1"].stopped = true;
      store.registry().loops["1"].done = { summary: "green", by: "agent" };
      return { status: "done" };
    },
  });
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 3, failures: 0 }), done.runtime, {});
  assert.equal(done.results.at(-1).status, "terminal");
  assert.deepEqual(Object.keys(store.registry().loops), ["2"], "the paused goal waits without a task");
  assert.equal(store.registry().loops["2"].nudges, 2, "and was not nudged again");
});

test("a goal at its nudge limit is paused until the operator resumes it: no answered run or new goal starts it again", async () => {
  const { store, task } = await goals(["--max 2 ship it"]);
  let run = goalRuntime(store);
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.doesNotMatch(run.submitted[0].content, /the last/, "its first nudge of two is not its last");
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 1, failures: 0 }), run.runtime, {});
  // Its second nudge was its last, and said so: it is kept, paused, and its task ends (no other goal).
  assert.equal(
    run.submitted[1].content,
    "[2026-11-08 12:00:00 UTC] [goal #1] Keep working toward this goal: ship it\nWhen it is fully done and checked, call goal_done with id 1 and a short summary. If it cannot be done, call goal_done with blocked: true and the reason. Until then, carry on: do not stop to ask whether to continue.\nThis is nudge 2 of 2, the last: after this run it stays open but paused, with no more nudges until the operator resumes it.",
  );
  assert.deepEqual(run.results.at(-1), { status: "terminal", outcome: { status: "completed", result: { nudges: 2 } } });
  assert.deepEqual(store.registry().loops["1"], { taskId: "1", kind: "goal", prompt: "ship it", maxNudges: 2, nudges: 2, startedAt: 1, conversationId: 1, lastAt: at, paused: "its nudge limit", pausedAt: at });
  store.aborted.push(1); // the goal task has ended
  // A task that runs once more (a crash before its end was stored) nudges for nothing.
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 2, failures: 0 }), run.runtime, {});
  assert.equal(run.submitted.length, 2);

  // Listed with how to go on; the chip says paused. (The agent was told by the goal's last nudge.)
  const { goal } = createGoalCommands({ task, now: () => 61_000 });
  const { ctx, notices } = commandContext(store);
  await goal.run("", ctx);
  assert.equal(notices.at(-1), '#1: goal — "ship it" (2 nudges of 2, running 1m) — paused at its nudge limit: /goal resume 1 continues it');
  assert.match(loopStatus(store.registry(), 0), /^⟳ 1 loop · #1 goal \(paused\)$/);

  // An answered run does not start it again (any run would: a loop's tick, a job's notice).
  const resumeTask = createGoalResumeTask({ goalTask: task, now: () => 70_000 });
  const hook = goalResumeHook({ resumeTask });
  const hookApi = { conversationId: 1, snapshot: async () => store.registry() };
  assert.equal(await hook.handlers.onYield({}, hookApi, {}), undefined);
  const resume = goalRuntime(store, { taskId: 9 });
  await resumeTask.definition.phases.resume({ input: { conversationId: 1 }, state: { checkpoint: { phase: "resume" } } }, resume.runtime, {});
  assert.deepEqual(resume.results.at(-1).outcome.result, { resumed: 0 });
  assert.equal(store.registry().loops["1"].paused, "its nudge limit");

  // Nor does a new goal, which gets a task of its own; an interrupted one beside it still does.
  await goal.run("write the notes", ctx);
  const second = store.tasks.at(-1).record.id;
  assert.equal(store.registry().loops["2"].taskId, String(second));
  assert.equal(store.registry().loops["1"].paused, "its nudge limit");
  run = goalRuntime(store, { taskId: second });
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.match(run.submitted[0].content, /\[goal #2\] Keep working toward this goal: write the notes/, "the nudge is for the new goal alone");
  run = goalRuntime(store, { taskId: second, settle: () => ({ status: "unanswered", reason: "aborted" }) });
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 1, failures: 0 }), run.runtime, {});
  assert.equal(store.registry().loops["2"].paused, "interrupted");
  assert.deepEqual(await hook.handlers.onYield({}, hookApi, {}), { tasks: [{ task: resumeTask, input: { conversationId: 1 } }] });
  await resumeTask.definition.phases.resume({ input: { conversationId: 1 }, state: { checkpoint: { phase: "resume" } } }, resume.runtime, {});
  assert.deepEqual(resume.results.at(-1).outcome.result, { resumed: 1 });
  const third = store.tasks.at(-1).record.id;
  assert.deepEqual([store.registry().loops["2"].paused, store.registry().loops["2"].taskId], [undefined, String(third)]);
  assert.equal(store.registry().loops["1"].paused, "its nudge limit");

  // /goal resume N: it joins the conversation's live task and its count starts again.
  await goal.run("resume 7", ctx);
  assert.equal(notices.at(-1), "No paused goal #7.");
  await goal.run("resume 1", ctx);
  assert.equal(notices.at(-1), 'Goal #1 resumed: "ship it".');
  assert.deepEqual(store.registry().loops["1"], { taskId: String(third), kind: "goal", prompt: "ship it", maxNudges: 2, nudges: 0, startedAt: 1, conversationId: 1, lastAt: at });
  await goal.run("resume", ctx);
  assert.equal(notices.at(-1), "No paused goal to resume.");
  run = goalRuntime(store, { taskId: third });
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.match(run.submitted[0].content, /\[goals\] Keep working toward these 2 goals:\n- #1: ship it\n- #2: write the notes\n/);
  assert.equal(store.registry().loops["1"].nudges, 1);

  // /goal resume (or all) starts every paused goal here at once: an interrupted one keeps its
  // count, and with no live task they get a new one. Another conversation's are left alone.
  run = goalRuntime(store, { taskId: third, settle: () => ({ status: "unanswered", reason: "aborted" }) });
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 1, failures: 0 }), run.runtime, {});
  assert.deepEqual([store.registry().loops["1"].paused, store.registry().loops["2"].paused], ["interrupted", "interrupted"]);
  const other = commandContext(store, 7);
  await goal.run("resume all", other.ctx);
  assert.equal(other.notices.at(-1), "No paused goal to resume.");
  const before = store.tasks.length;
  await goal.run("resume", ctx);
  assert.equal(notices.at(-1), 'Goal #1 resumed: "ship it".\nGoal #2 resumed: "write the notes".');
  assert.equal(store.tasks.length, before + 1, "one new task for both");
  const fourth = String(store.tasks.at(-1).record.id);
  assert.deepEqual([store.registry().loops["1"].taskId, store.registry().loops["2"].taskId], [fourth, fourth]);
  assert.deepEqual([store.registry().loops["1"].paused, store.registry().loops["1"].nudges], [undefined, 1]);
  // A goal named by number is resumed from any conversation, on its own conversation's task.
  store.registry().loops["2"].paused = "its nudge limit";
  await goal.run("resume 2", other.ctx);
  assert.equal(other.notices.at(-1), 'Goal #2 resumed: "write the notes".');
  assert.deepEqual([store.registry().loops["2"].taskId, store.registry().loops["2"].nudges, store.tasks.length], [fourth, 0, before + 1]);

  // Its completions offer the paused goals.
  store.registry().loops["1"].paused = "its nudge limit";
  assert.deepEqual(
    (await goal.getArgumentCompletions("resume ", ctx)).map((item) => item.value),
    ["resume all", "resume 1"],
  );
  assert.ok((await goal.getArgumentCompletions("re", ctx)).some((item) => item.value === "resume "));
});

test("a goal added after the others ended gets a task of its own; a task with nothing open ends", async () => {
  const { store, task } = await goals(["first"]);
  store.registry().loops["1"].stopped = true;
  // No open goal shares task 1 (it is about to end), so the new goal starts task 2.
  const { goal } = createGoalCommands({ task, now: () => 2 });
  await goal.run("second", commandContext(store).ctx);
  assert.equal(store.registry().loops["2"].taskId, "2");

  // Task 1 has nothing open: it ends without nudging and drops its ended goal.
  const one = goalRuntime(store, { taskId: 1 });
  await task.definition.phases.watch(watch(task), one.runtime, {});
  assert.equal(one.submitted.length, 0);
  assert.equal(one.results.at(-1).status, "terminal");
  assert.equal(store.registry().loops["1"], undefined);

  // Task 2 nudges for the new goal.
  const two = goalRuntime(store, { taskId: 2 });
  await task.definition.phases.watch(watch(task), two.runtime, {});
  assert.equal(two.submitted.length, 1);
  assert.match(two.submitted[0].content, /\[goal #2\]/);
});

test("an interruption pauses the goals and keeps them; the next answered run, or a new goal, starts the nudges again", async () => {
  // The operator aborts a nudged run (Esc): the goals stay, paused, and their task ends
  // rather than restarting the agent at once. A goal already ended goes with the task.
  const { store, task } = await goals(["one", "two", "three"]);
  store.registry().loops["3"].stopped = true;
  let run = goalRuntime(store, { settle: () => ({ status: "unanswered", reason: "aborted" }) });
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.deepEqual(run.results.at(-1), { status: "terminal", outcome: { status: "completed", result: { nudges: 1, paused: "interrupted" } } });
  assert.deepEqual(Object.keys(store.registry().loops), ["1", "2"], "both open goals are kept");
  assert.deepEqual(store.registry().loops["1"], { taskId: "1", kind: "goal", prompt: "one", maxNudges: 50, nudges: 0, startedAt: 1, conversationId: 1, paused: "interrupted", pausedAt: at });

  // Listed as paused, by /goal and /loop list, which do not take them for goals of a lost task.
  const { goal } = createGoalCommands({ task, now: () => 61_000 });
  const { loops } = createLoopCommands({ task: createLoopTask(), now: () => 61_000 });
  store.aborted.push(1); // the goal task has ended
  const { ctx, notices } = commandContext(store);
  await goal.run("", ctx);
  assert.equal(
    notices.at(-1),
    '#1: goal — "one" (0 nudges of 50, running 1m) — paused (interrupted): nudged again once a message is answered\n#2: goal — "two" (0 nudges of 50, running 1m) — paused (interrupted): nudged again once a message is answered',
  );
  await loops.run("", ctx);
  assert.match(notices.at(-1), /^#1: goal .* paused \(interrupted\).*\n#2: goal .* paused \(interrupted\)/);
  assert.match(loopStatus(store.registry(), 0), /^⟳ 2 loops · #1 goal \(paused\) · #2 goal \(paused\)$/);

  // A run of the conversation is answered: the hook asks for the resume task, which gives the
  // goals a new goal task; that one nudges for both.
  const resumeTask = createGoalResumeTask({ goalTask: task, now: () => 70_000 });
  assert.equal(resumeTask.definition.name, GOAL_RESUME_TASK);
  const hook = goalResumeHook({ resumeTask });
  assert.equal(hook.task, "pi.generation");
  const hookApi = (conversationId) => ({ conversationId, snapshot: async () => store.registry() });
  assert.equal(await hook.handlers.onYield({}, hookApi(2), {}), undefined, "another conversation's answer is left alone");
  assert.deepEqual(await hook.handlers.onYield({}, hookApi(1), {}), { tasks: [{ task: resumeTask, input: { conversationId: 1 } }] });
  assert.equal(await hook.handlers.onYield({}, { conversationId: 1, snapshot: async () => { throw new Error("closed"); } }, {}), undefined);
  const resume = goalRuntime(store, { taskId: 9 });
  await resumeTask.definition.phases.resume({ input: { conversationId: 1 }, state: { checkpoint: { phase: "resume" } } }, resume.runtime, {});
  assert.deepEqual(resume.results.at(-1), { status: "terminal", outcome: { status: "completed", result: { resumed: 2 } } });
  const revived = store.tasks.at(-1).record;
  assert.deepEqual({ kind: revived.kind, conversationId: revived.conversationId, background: revived.background }, { kind: GOAL_TASK, conversationId: 1, background: true });
  assert.deepEqual(store.registry().loops["1"], { taskId: String(revived.id), kind: "goal", prompt: "one", maxNudges: 50, nudges: 0, startedAt: 1, conversationId: 1 });
  assert.equal(store.registry().loops["2"].taskId, String(revived.id));
  assert.equal(await hook.handlers.onYield({}, hookApi(1), {}), undefined, "nothing is paused now");
  // Asked for twice (a crash between): nothing left to resume, and no second task.
  const tasksBefore = store.tasks.length;
  await resumeTask.definition.phases.resume({ input: { conversationId: 1 }, state: { checkpoint: { phase: "resume" } } }, resume.runtime, {});
  assert.deepEqual(resume.results.at(-1).outcome.result, { resumed: 0 });
  // In a conversation without goals too (they were ended meanwhile).
  await resumeTask.definition.phases.resume({ input: { conversationId: 2 }, state: { checkpoint: { phase: "resume" } } }, resume.runtime, {});
  assert.deepEqual(resume.results.at(-1).outcome.result, { resumed: 0 });
  assert.equal(store.tasks.length, tasksBefore);
  run = goalRuntime(store, { taskId: revived.id });
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.equal(run.submitted[0].requestId, `goal:${revived.id}:1`);
  assert.match(run.submitted[0].content, /\[goals\] Keep working toward these 2 goals:\n- #1: one\n- #2: two\n/);

  // Paused again; a goal added starts them all again, on one new task.
  run = goalRuntime(store, { taskId: revived.id, settle: () => ({ status: "unanswered", reason: "aborted" }) });
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 1, failures: 0 }), run.runtime, {});
  assert.equal(store.registry().loops["2"].paused, "interrupted");
  await goal.run("four", ctx);
  assert.match(notices.at(-1), /^Goal #4 added: "four"\..* 3 goals are open; each nudge lists them all\. Esc pauses the nudges until your next message is answered; the goal stays\./);
  const joined = store.tasks.at(-1).record.id;
  assert.notEqual(joined, revived.id);
  for (const number of ["1", "2", "4"]) {
    assert.equal(store.registry().loops[number].taskId, String(joined));
    assert.equal(store.registry().loops[number].paused, undefined);
  }
});

test("a paused goal is ended as any other: by the operator, or by goal_done", async () => {
  const { store, task } = await goals(["one", "two", "three"]);
  const run = goalRuntime(store, { settle: () => ({ status: "unanswered", reason: "aborted" }) });
  await task.definition.phases.watch(watch(task), run.runtime, {});
  const { goal } = createGoalCommands({ task, now: () => 5 });
  const [goalDone] = createGoalTools({ task, now: () => 9 });
  const { ctx, notices } = commandContext(store);

  // No task is left to drop an ended goal: it goes at once, and no task is aborted for it.
  await goal.run("stop 1", ctx);
  assert.equal(notices.at(-1), 'Goal #1 stopped: "one".');
  assert.deepEqual(Object.keys(store.registry().loops), ["2", "3"]);
  const done = await goalDone.execute({ id: 2, summary: "green" }, { conversationId: 1, commit: (change) => store.commit(change) }, {});
  assert.equal(done.output[0].text, "Goal #2 done. 1 goal still open.");
  assert.deepEqual(Object.keys(store.registry().loops), ["3"]);
  await goal.run("done", ctx);
  assert.equal(notices.at(-1), 'Goal #3 marked done: "three".');
  assert.deepEqual(store.registry().loops, {});
  assert.deepEqual(store.aborted, []);
});

test("failed runs never end a goal: the next nudge waits longer each time, and they do not count toward its limit", async () => {
  const { store, task } = await goals(["--max 2 one"]);
  const failing = goalRuntime(store, { settle: () => ({ status: "unanswered", reason: "provider error" }) });
  let checkpoint = { phase: "watch", nudges: 0, failures: 0 };
  const waits = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    await task.definition.phases.watch(watch(task, checkpoint), failing.runtime, {});
    const next = failing.results.at(-1);
    assert.equal(next.status, "sleeping", `failure ${attempt + 1} waits`);
    waits.push(next.until - at);
    checkpoint = next.checkpoint;
  }
  assert.deepEqual(waits.slice(0, 5), [1, 2, 4, 8, 16].map((minutes) => minutes * GOAL_FAILURE_BACKOFF_MS));
  assert.deepEqual(waits.slice(5), [GOAL_MAX_FAILURE_BACKOFF_MS, GOAL_MAX_FAILURE_BACKOFF_MS, GOAL_MAX_FAILURE_BACKOFF_MS], "at most half an hour apart");
  assert.deepEqual(checkpoint, { phase: "watch", nudges: 8, failures: 8 });
  assert.equal(failing.submitted.at(-1).requestId, "goal:1:8", "each try is a submission of its own");
  assert.equal(store.registry().loops["1"].nudges, 0, "more failed nudges than its limit of 2, and none counted");
  assert.equal(store.registry().loops["1"].paused, undefined);

  // The host stopped while the model answered (Pi 1.5's `interrupted`): a failed run, tried again.
  const stopped = goalRuntime(store, { settle: () => ({ status: "unanswered", reason: "interrupted" }) });
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 8, failures: 0 }), stopped.runtime, {});
  assert.equal(stopped.results.at(-1).until - at, GOAL_FAILURE_BACKOFF_MS);
  assert.notEqual(store.registry().loops["1"], undefined);

  // A run that answers starts the count over, and counts.
  const working = goalRuntime(store);
  await task.definition.phases.watch(watch(task, checkpoint), working.runtime, {});
  assert.deepEqual(working.results.at(-1), { status: "running", checkpoint: { phase: "watch", nudges: 9, failures: 0 } });
  assert.equal(store.registry().loops["1"].nudges, 1);

  // A host that cannot sleep between nudges pauses the goals at a failure instead of nudging at once.
  const { store: old, task: oldTask } = await goals(["one"]);
  const sleepless = goalRuntime(old, { settle: () => ({ status: "unanswered", reason: "provider error" }) });
  delete sleepless.runtime.sleepUntil;
  await oldTask.definition.phases.watch(watch(oldTask), sleepless.runtime, {});
  assert.deepEqual(sleepless.results.at(-1).outcome.result, { nudges: 1, paused: "a run failed" });
  assert.equal(old.registry().loops["1"].paused, "a run failed");
});

test("a goal whose task is gone is paused, not forgotten; stopping its task (an abort) ends its goals", async () => {
  // The task was lost without ending its goals: /goal and /loop list keep the open one, paused.
  let { store, task } = await goals(["one", "two"]);
  store.registry().loops["2"].stopped = true;
  store.aborted.push(1);
  const { goal } = createGoalCommands({ task, now: () => 7 });
  const { ctx, notices } = commandContext(store);
  await goal.run("", ctx);
  assert.equal(notices.at(-1), '#1: goal — "one" (0 nudges of 50, running 0s) — paused (its task ended): nudged again once a message is answered');
  assert.deepEqual(store.registry().loops, { 1: { taskId: "1", kind: "goal", prompt: "one", maxNudges: 50, nudges: 0, startedAt: 1, conversationId: 1, paused: "its task ended", pausedAt: 7 } });
  ({ store, task } = await goals(["one"]));
  store.aborted.push(1);
  const { loops } = createLoopCommands({ task: createLoopTask(), now: () => 8 });
  const listed = commandContext(store);
  await loops.run("", listed.ctx);
  assert.match(listed.notices.at(-1), /^#1: goal .* paused \(its task ended\)/);
  assert.equal(store.registry().loops["1"].pausedAt, 8);

  // Aborted (the operator stopped its last goal): its goals are forgotten.
  ({ store, task } = await goals(["one"]));
  const run = goalRuntime(store);
  await task.definition.abort(watch(task), run.runtime, {});
  assert.equal(run.results.at(-1).status, "terminal");
  assert.deepEqual(store.registry().loops, {});

  // Its conversation is gone: nothing is left to nudge.
  ({ store, task } = await goals(["one"]));
  const gone = goalRuntime(store);
  gone.runtime.conversation = async () => undefined;
  await task.definition.phases.watch(watch(task), gone.runtime, {});
  assert.deepEqual(gone.results.at(-1).outcome.result, { nudges: 0, gone: true });
  assert.deepEqual(store.registry().loops, {});
});

test("a goal adds nothing to the system prompt: adding, pausing, resuming and ending one write the loops document and tasks alone", async () => {
  // The module gives Durable no section to render, so no change of a goal can write a system
  // entry (bd-044e99): one re-sent a whole conversation, uncached, on a model that takes no
  // system message mid-conversation.
  assert.equal(extension.sections, undefined);
  assert.deepEqual(Object.keys(extension).sort(), ["hooks", "name", "tasks", "tools"]);
  assert.equal("goalSection" in goalModule, false);

  // So the nudges are all the agent is told: the one that takes a goal to its limit says it is
  // the last (a goal from before limits were kept has the default, 50).
  assert.doesNotMatch(goalNudge([{ number: 1, prompt: "x" }]), /the last/);
  assert.doesNotMatch(goalNudge([{ number: 1, prompt: "x", nudges: 48 }]), /the last/);
  assert.match(goalNudge([{ number: 1, prompt: "x", nudges: 49 }]), /\nThis is nudge 50 of 50, the last: after this run it stays open but paused, with no more nudges until the operator resumes it\.$/);
  assert.match(goalNudge([{ number: 1, prompt: "x", maxNudges: 1 }]), /\nThis is nudge 1 of 1, the last: /);

  // What each change of a goal writes: the loops document and tasks, through nothing else of a
  // transaction; and what it sends: user messages, the nudges.
  const store = durable();
  const asked = new Set();
  const plain = store.commit;
  store.commit = (change) => plain((tx) => change(new Proxy(tx, { get: (target, key) => (asked.add(String(key)), target[key]) })));
  const only = (what) => {
    assert.deepEqual([...store.docs.keys()], [LOOPS_DOC.definition.kind], `${what}: the loops document alone is written`);
    assert.deepEqual([...asked].filter((key) => key !== "doc" && key !== "createTask"), [], `${what}: a transaction is asked for documents and tasks alone`);
  };
  const nudge = (draft) => {
    assert.deepEqual(Object.keys(draft).sort(), ["content", "entry", "requestId", "type", "whenBusy"]);
    assert.equal(draft.type, "input", "a nudge is a user message");
    // Its entry is still a user entry: it names who the input is from, and adds nothing the model reads.
    assert.deepEqual(draft.entry, { kind: "pi.user", data: { origin: { kind: "automation" } } });
    return draft.content;
  };
  const task = createGoalTask({ now: () => at, timeZone: "UTC" });
  const { goal } = createGoalCommands({ task, now: () => 1 });
  const [goalDone] = createGoalTools({ task, now: () => 9 });
  const { ctx } = commandContext(store);
  const taskOf = (number) => Number(store.registry().loops[String(number)].taskId);
  const paused = () => [store.registry().loops["1"]?.paused, store.registry().loops["2"]?.paused];

  await goal.run("--max 2 one", ctx);
  await goal.run("two", ctx);
  only("added");

  // The nudges carry every goal nudged for.
  let run = goalRuntime(store, { taskId: taskOf(1) });
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.match(nudge(run.submitted[0]), /\[goals\] Keep working toward these 2 goals:\n- #1: one\n- #2: two\n/);
  only("nudged");

  // Paused (the operator interrupted the nudged run), and resumed.
  run = goalRuntime(store, { taskId: taskOf(1), settle: () => ({ status: "unanswered", reason: "aborted" }) });
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 1, failures: 0 }), run.runtime, {});
  assert.deepEqual(paused(), ["interrupted", "interrupted"]);
  only("paused by an interruption");
  await goal.run("resume", ctx);
  assert.deepEqual(paused(), [undefined, undefined]);
  only("resumed");

  // Paused at its nudge limit (its last nudge says so, as nothing else does), and resumed.
  run = goalRuntime(store, { taskId: taskOf(1) });
  await task.definition.phases.watch(watch(task), run.runtime, {});
  assert.match(nudge(run.submitted[0]), /- #1: one \(nudge 2 of 2, the last: [^)\n]+\)\n- #2: two\n/);
  assert.deepEqual(paused(), ["its nudge limit", undefined]);
  only("paused at its limit");
  await task.definition.phases.watch(watch(task, { phase: "watch", nudges: 1, failures: 0 }), run.runtime, {});
  assert.match(nudge(run.submitted[1]), /\[goal #2\] Keep working toward this goal: two\n/, "the next nudge is for the goal still nudged");
  await goal.run("resume 1", ctx);
  assert.deepEqual(paused(), [undefined, undefined]);
  only("resumed from its limit");

  // Ended: by the operator, and by the agent.
  await goal.run("done 2", ctx);
  const ended = await goalDone.execute({ id: 1, summary: "done" }, { conversationId: 1, commit: (change) => store.commit(change) }, {});
  assert.equal(ended.output[0].text, "Goal #1 done. No more nudges.");
  only("ended");
});

test("the chips count goals without a time", () => {
  const doc = { loops: { 1: { kind: "goal", prompt: "x", nudges: 3 }, 2: { intervalSecs: 300, startedAt: 0 } } };
  assert.deepEqual(liveLoopSchedules(doc), [{ goal: true }, { startedAt: 0, intervalSecs: 300 }]);
  assert.equal(nextLoopIn(liveLoopSchedules(doc), 60_000), 240_000, "a goal has no next time");
  assert.equal(nextLoopIn([{ goal: true }], 0), undefined);
  assert.match(loopStatus(doc, 60_000), /^⟳ 2 loops · #1 goal \(3 nudged\) · #2 every 5m/);
});
