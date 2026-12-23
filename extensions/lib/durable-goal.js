// /goal for pi-daemon (Durable) sessions: goals the agent keeps working toward until it says each
// is done, built on the /loop machinery (the same session document, numbers, /loop list and
// /loop stop, and the loops chip).
//
// `/goal TEXT` adds a goal, as `/loop` adds a loop: a conversation may have several. One
// background task per conversation nudges for all of them: whenever the conversation goes idle
// while any goal is open, it sends one nudge listing every open goal (a to-do list) and waits for
// that run to end. The agent ends a goal with goal_done (its id); the operator with
// `/goal done N`, `/goal stop N` (or `all`), or `/loop stop N`.
//
// A goal adds nothing to the system prompt (bd-044e99): the agent knows its goals from the nudges
// alone, as it knows a loop from its ticks. Each nudge lists every goal it is for, and one follows
// every run that ends with a goal open, so after a compaction the next nudge says them again. A
// section that changed whenever a goal was added, ended or paused made every model that takes no
// system message mid-conversation send its whole conversation again, uncached (pi-daemon
// bd-51c1a2).
//
// A goal ends only when it is ended: by goal_done or by the operator. Nothing else ends one:
// - At its nudge limit (`maxNudges`, default DEFAULT_GOAL_MAX_NUDGES, told when it is added) a
//   goal is paused, and stays so until the operator says `/goal resume`, which starts its count
//   again. Nothing else starts it again: any answered run would otherwise lift the limit (a
//   loop's tick, a background job's notice). Its conversation's other goals go on.
// - A nudge the operator interrupts (Esc) pauses the conversation's goals rather than fighting
//   the interruption: they stay, listed as paused, and their task ends. They are nudged again
//   once a later run of the conversation is answered (the `onYield` hook asks for the resume
//   task, which gives them a new goal task), or when a goal is added.
// - A failed run waits GOAL_FAILURE_BACKOFF_MS before the next nudge, twice as long after each
//   further failure up to GOAL_MAX_FAILURE_BACKOFF_MS, for as long as it takes; failed nudges do
//   not count toward the limit.
// - A goal whose task is gone without having ended it (the task was lost) is paused, not forgotten.
// Nothing here imports Durable or Pi.

import { attachmentsParameter, readAttachments, storeAttachments } from "./card-attachments.js";
import { nextTools } from "./next-tools.js";
import { DEFAULT_GOAL_MAX_NUDGES, GOAL_LIMIT_PAUSE, GOAL_TASK, LOOPS_DOC, MAX_LOOPS, pausedNote, timestampPrefix } from "./durable-loop.js";
import { inputOrigin } from "./input-origin.js";
import { submitBackground, waitForCallEnd } from "./durable-call.js";

export { DEFAULT_GOAL_MAX_NUDGES, GOAL_LIMIT_PAUSE, GOAL_TASK };
export const MAX_GOAL_NUDGES = 1000;
export const GOAL_FAILURE_BACKOFF_MS = 60_000;
export const GOAL_MAX_FAILURE_BACKOFF_MS = 30 * 60_000;
/** The task that starts a conversation's paused goals again, asked for when a run is answered. */
export const GOAL_RESUME_TASK = "agent-utils.goal-resume";
/** Durable's task that runs the model: its `onYield` hook is asked at each final answer. */
const GENERATION_TASK = "pi.generation";
/** The longest goal text kept (each nudge repeats it). */
export const MAX_GOAL_CHARS = 4000;

const USAGE = "Usage: /goal <what done looks like> [--max N] adds a goal | /goal (list) | /goal done [N|all] | /goal stop [N|all] (off, clear) | /goal resume [N|all]";

/**
 * How a goal's nudge says it is its last (`nudges` so far, of `maxNudges`): the goal is paused
 * at its limit once this nudge's run is answered, and nothing else tells the agent so. Undefined
 * for a nudge that is not the last.
 */
function lastNudge(goal) {
  const limit = Number(goal.maxNudges) || DEFAULT_GOAL_MAX_NUDGES;
  if ((Number(goal.nudges) || 0) + 1 < limit) return undefined;
  return `nudge ${limit} of ${limit}, the last: after this run it stays open but paused, with no more nudges until the operator resumes it`;
}

/**
 * The nudge for a conversation's open goals: one goal as a sentence, several as a to-do list.
 * The nudges are all the agent is told of its goals, so one that is a goal's last says so.
 */
export function goalNudge(goals) {
  const list = Array.isArray(goals) ? goals : [goals];
  if (list.length === 1) {
    const [goal] = list;
    const last = lastNudge(goal);
    return [
      `[goal #${goal.number}] Keep working toward this goal: ${goal.prompt}`,
      `When it is fully done and checked, call goal_done with id ${goal.number} and a short summary. If it cannot be done, call goal_done with blocked: true and the reason. Until then, carry on: do not stop to ask whether to continue.`,
      ...(last === undefined ? [] : [`This is ${last}.`]),
    ].join("\n");
  }
  const line = (goal) => {
    const last = lastNudge(goal);
    return `- #${goal.number}: ${goal.prompt}${last === undefined ? "" : ` (${last})`}`;
  };
  return [
    `[goals] Keep working toward these ${list.length} goals:`,
    ...list.map(line),
    "When one is fully done and checked, call goal_done with its id and a short summary; if one cannot be done, call goal_done with its id, blocked: true and the reason. Until they are all done, carry on: do not stop to ask whether to continue.",
  ].join("\n");
}

function summarize(text, max = 60) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Open goals (of `conversationId`, when given; of task `taskId`, when given), by number. */
export function liveGoals(doc, conversationId, taskId) {
  return Object.entries(doc?.loops ?? {})
    .filter(([, entry]) => entry && entry.kind === "goal" && entry.stopped !== true)
    .filter(([, entry]) => conversationId === undefined || String(entry.conversationId) === String(conversationId))
    .filter(([, entry]) => taskId === undefined || String(entry.taskId) === String(taskId))
    .map(([number, entry]) => ({ number: Number(number), ...entry }))
    .sort((a, b) => a.number - b.number);
}

/** The conversation's open goals that are paused: kept, with no task nudging for them. */
export function pausedGoals(doc, conversationId) {
  return liveGoals(doc, conversationId).filter((goal) => goal.paused !== undefined);
}

/**
 * The paused goals that start again by themselves (at an answered run, or with a new goal):
 * all but those at their nudge limit, which wait for the operator's `/goal resume`.
 */
export function waitingGoals(doc, conversationId) {
  return pausedGoals(doc, conversationId).filter((goal) => goal.paused !== GOAL_LIMIT_PAUSE);
}

/** How long a failed run waits before the next nudge, after `failures` in a row. */
export function failureBackoffMs(failures) {
  return Math.min(GOAL_MAX_FAILURE_BACKOFF_MS, GOAL_FAILURE_BACKOFF_MS * 2 ** Math.max(0, Math.min(20, failures - 1)));
}

/**
 * Give `goals` (paused ones) to task `taskId`, in a transaction's draft: they are nudged again.
 * One that was at its nudge limit starts its count again.
 */
function adopt(doc, goals, taskId) {
  for (const goal of goals) {
    const entry = doc.loops[String(goal.number)];
    entry.taskId = String(taskId);
    if (entry.paused === GOAL_LIMIT_PAUSE) entry.nudges = 0;
    delete entry.paused;
    delete entry.pausedAt;
  }
}

const createGoalTaskIn = (tx, task, conversationId, at) =>
  tx.createTask(task, { conversationId, startedAt: at }, { ownership: { kind: "conversation" }, conversationId, background: true });

/**
 * Start a conversation's paused goals again, in a transaction: they join the task that nudges
 * for its other goals, or get a new one. How many were started. `goals`: the ones to start;
 * by default those that start by themselves, so not one at its nudge limit.
 */
export async function resumeGoals(tx, task, conversationId, at, goals) {
  const doc = await tx.doc(LOOPS_DOC);
  const paused = goals ?? waitingGoals(doc, conversationId);
  if (paused.length === 0) return 0;
  const nudged = liveGoals(doc, conversationId).find((goal) => goal.paused === undefined);
  adopt(doc, paused, nudged?.taskId ?? String(await createGoalTaskIn(tx, task, conversationId, at)));
  return paused.length;
}

/**
 * The goal task: one per conversation with open goals, nudging for all of them. Input:
 * `{ conversationId?, startedAt }` (tasks from before several goals carry `{ number, goal }`);
 * checkpoint: `{ phase: "watch", nudges, failures }` (nudges the task has sent).
 */
export function createGoalTask({ now = () => Date.now(), timeZone } = {}) {
  const snapshot = async (runtime, context) =>
    typeof runtime.snapshot === "function" ? Promise.resolve(runtime.snapshot(LOOPS_DOC, context)).catch(() => undefined) : undefined;
  // The goals this task nudges for: a paused one (at its nudge limit) waits without it.
  const mine = (doc, runtime) => liveGoals(doc, undefined, runtime.taskId).filter((goal) => goal.paused === undefined);
  /** Drop this task's ended goals; end it when none is open (in one commit, so none is lost). */
  const settle = (runtime, context, next, outcome) =>
    runtime.commit(async (tx) => {
      const doc = await tx.doc(LOOPS_DOC);
      for (const [number, entry] of Object.entries(doc.loops ?? {})) {
        if (entry?.kind === "goal" && String(entry.taskId) === String(runtime.taskId) && entry.stopped === true) delete doc.loops[number];
      }
      if (mine(doc, runtime).length > 0) return next;
      return { status: "terminal", outcome };
    }, context);
  /**
   * Keep this task's open goals without it (`reason`: why they are paused), and end it. They are
   * nudged again by a new task (resumeGoals).
   */
  const pauseAll = (runtime, context, reason, result) =>
    runtime.commit(async (tx) => {
      const doc = await tx.doc(LOOPS_DOC);
      const at = now();
      for (const [number, entry] of Object.entries(doc.loops ?? {})) {
        if (entry?.kind !== "goal" || String(entry.taskId) !== String(runtime.taskId)) continue;
        if (entry.stopped === true) delete doc.loops[number];
        else {
          entry.paused = reason;
          entry.pausedAt = at;
        }
      }
      return { status: "terminal", outcome: { status: "completed", result } };
    }, context);
  /** End every goal of this task: the operator stopped them (an abort), or their conversation is gone. */
  const endAll = (runtime, context, outcome) =>
    runtime.commit(async (tx) => {
      const doc = await tx.doc(LOOPS_DOC);
      for (const [number, entry] of Object.entries(doc.loops ?? {})) {
        if (entry?.kind === "goal" && String(entry.taskId) === String(runtime.taskId)) delete doc.loops[number];
      }
      return { status: "terminal", outcome };
    }, context);

  return {
    definition: {
      name: GOAL_TASK,
      version: 1,
      initial: () => ({ phase: "watch", nudges: 0, failures: 0 }),
      phases: {
        async watch(task, runtime, context) {
          const checkpoint = task.state.checkpoint;
          const nudges = Number(checkpoint.nudges) || 0;
          const again = { status: "running", checkpoint: { phase: "watch", nudges, failures: Number(checkpoint.failures) || 0 } };
          if (mine(await snapshot(runtime, context), runtime).length === 0) {
            await settle(runtime, context, again, { status: "completed", result: { nudges } });
            return;
          }
          const conversation = await runtime.conversation(runtime.conversationId, context);
          if (conversation === undefined) {
            await endAll(runtime, context, { status: "completed", result: { nudges, gone: true } });
            return;
          }
          // Its own work, or the operator's, runs first: goals only fill idle time.
          await conversation.waitForIdle(context);
          await waitForCallEnd(runtime, context);
          const goals = mine(await snapshot(runtime, context), runtime);
          if (goals.length === 0) {
            await settle(runtime, context, again, { status: "completed", result: { nudges } });
            return;
          }
          // One request id per nudge: a nudge retried after a crash is the same submission.
          const requestId = `goal:${runtime.taskId}:${nudges + 1}`;
          const content = `${timestampPrefix(new Date(now()), timeZone)} ${goalNudge(goals)}`;
          // A nudge is the schedule's, not a person's typing: the host shows it as an automation's.
          const submission = await submitBackground(runtime, conversation, { type: "input", content, whenBusy: "followUp", requestId, entry: inputOrigin("automation") }, context);
          const settled = await submission.wait(context);
          const reason = String(settled?.reason ?? "");
          if (settled?.status === "unanswered" && /abort|cancel|withdr/i.test(reason)) {
            // The operator stopped the agent: the goals wait, rather than restarting it at once,
            // and stay. Pi 1.5's `interrupted` is not that: the host stopped while the model
            // answered, so it counts as a failed run below and the goal tries again.
            await pauseAll(runtime, context, "interrupted", { nudges: nudges + 1, paused: "interrupted" });
            return;
          }
          const failed = settled?.status !== "done";
          const failures = failed ? (Number(checkpoint.failures) || 0) + 1 : 0;
          if (failed && typeof runtime.sleepUntil !== "function") {
            // A host that cannot sleep between nudges: wait for a run that is answered instead.
            await pauseAll(runtime, context, "a run failed", { nudges: nudges + 1, paused: "a run failed" });
            return;
          }
          const at = now();
          // A failed nudge does not count toward a goal's limit: a failure never ends a goal.
          const nudged = new Set(failed ? [] : goals.map((goal) => String(goal.number)));
          const checkpointNext = { phase: "watch", nudges: nudges + 1, failures };
          const next = failed
            ? { status: "sleeping", until: at + failureBackoffMs(failures), checkpoint: checkpointNext }
            : { status: "running", checkpoint: checkpointNext };
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(LOOPS_DOC);
            for (const [number, entry] of Object.entries(doc.loops ?? {})) {
              if (entry?.kind !== "goal" || String(entry.taskId) !== String(runtime.taskId)) continue;
              if (entry.stopped === true) { delete doc.loops[number]; continue; }
              if (!nudged.has(number)) continue;
              entry.nudges = (Number(entry.nudges) || 0) + 1;
              entry.lastAt = at;
              // A goal at its nudge limit is paused until the operator resumes it; the others go on.
              if (entry.nudges >= (Number(entry.maxNudges) || DEFAULT_GOAL_MAX_NUDGES)) {
                entry.paused = GOAL_LIMIT_PAUSE;
                entry.pausedAt = at;
              }
            }
            if (mine(doc, runtime).length > 0) return next;
            return { status: "terminal", outcome: { status: "completed", result: { nudges: nudges + 1 } } };
          }, context);
        },
      },
      async abort(_task, runtime, context) {
        await endAll(runtime, context, { status: "aborted", reason: "goals stopped" });
      },
    },
  };
}

/**
 * The resume task (`goalTask`: the goal task it starts): a run of the conversation was answered,
 * so its paused goals are nudged again. Input: `{ conversationId }`.
 */
export function createGoalResumeTask({ goalTask, now = () => Date.now() }) {
  return {
    definition: {
      name: GOAL_RESUME_TASK,
      version: 1,
      initial: () => ({ phase: "resume" }),
      phases: {
        async resume(task, runtime, context) {
          const conversationId = task.input?.conversationId ?? runtime.conversationId;
          await runtime.commit(async (tx) => {
            const resumed = await resumeGoals(tx, goalTask, conversationId, now());
            return { status: "terminal", outcome: { status: "completed", result: { resumed } } };
          }, context);
        },
      },
      async abort(_task, runtime, context) {
        await runtime.commit(async () => ({ status: "terminal", outcome: { status: "aborted", reason: "resume stopped" } }), context);
      },
    },
  };
}

/**
 * The hook that starts paused goals again: at a run's final answer (Durable's `onYield`), a
 * conversation with paused goals asks for the resume task; the answer stands. Every other answer
 * is left alone (the hook reads the registry and returns nothing).
 */
export function goalResumeHook({ resumeTask }) {
  return {
    task: GENERATION_TASK,
    handlers: {
      async onYield(_answer, api, context) {
        let doc;
        try {
          doc = await api.snapshot(LOOPS_DOC, context);
        } catch {
          return undefined;
        }
        if (waitingGoals(doc, api.conversationId).length === 0) return undefined;
        return { tasks: [{ task: resumeTask, input: { conversationId: api.conversationId } }] };
      },
    },
  };
}

/** Goal operations over a Durable commit (a module command's harness, or a tool's api). */
export function goalOperations({ task, now = () => Date.now() }) {
  return {
    /**
     * Add a goal to `conversationId`: nudged by the conversation's goal task (created with its
     * first goal). `{ number, open }`: its number, and how many goals the conversation has open.
     */
    async start(commit, conversationId, { goal, maxNudges }) {
      return commit(async (tx) => {
        const doc = await tx.doc(LOOPS_DOC);
        const open = Object.values(doc.loops ?? {}).filter((entry) => entry && entry.stopped !== true).length;
        if (open >= MAX_LOOPS) throw new Error(`at most ${MAX_LOOPS} loops and goals run at once; end one first`);
        const siblings = liveGoals(doc, conversationId);
        const at = now();
        // A goal of this conversation that is not paused means its task is live: it ends only in
        // a commit that finds no open goal of its own.
        const taskId = siblings.find((goal) => goal.paused === undefined)?.taskId ?? String(await createGoalTaskIn(tx, task, conversationId, at));
        // A new goal starts the conversation's paused goals again, with it (not one at its limit).
        adopt(doc, waitingGoals(doc, conversationId), taskId);
        const number = (Number(doc.last) || 0) + 1;
        doc.last = number;
        doc.loops[String(number)] = { taskId: String(taskId), kind: "goal", prompt: goal, maxNudges, nudges: 0, startedAt: at, conversationId };
        return { number, open: siblings.length + 1 };
      });
    },
    /** The conversation's open goals (copies). */
    async list(commit, conversationId) {
      return commit(async (tx) => JSON.parse(JSON.stringify(liveGoals(await tx.doc(LOOPS_DOC), conversationId))));
    },
    /**
     * End goals: `which` a number (any conversation's), "all" (this conversation's), or undefined
     * (this conversation's only goal; several are `{ ambiguous }`). As done (`done`: `{ summary,
     * blocked, by }`) or stopped. `{ ended, idle }`: the goals ended, and the tasks left with no
     * open goal (to abort now rather than after their run).
     */
    async end(commit, conversationId, which, done) {
      return commit(async (tx) => {
        const doc = await tx.doc(LOOPS_DOC);
        const own = liveGoals(doc, conversationId);
        let targets;
        if (which === "all") targets = own;
        else if (which === undefined) {
          if (own.length > 1) return { ended: [], idle: [], ambiguous: JSON.parse(JSON.stringify(own)) };
          targets = own;
        } else targets = liveGoals(doc).filter((goal) => goal.number === which);
        for (const goal of targets) {
          // A paused goal has no task to drop it once it has ended.
          if (goal.paused !== undefined) {
            delete doc.loops[String(goal.number)];
            continue;
          }
          const entry = doc.loops[String(goal.number)];
          entry.stopped = true;
          if (done !== undefined) entry.done = { ...done, at: now() };
        }
        const idle = [...new Set(targets.filter((goal) => goal.paused === undefined).map((goal) => String(goal.taskId)))].filter(
          (taskId) => liveGoals(doc, undefined, taskId).filter((goal) => goal.paused === undefined).length === 0,
        );
        return { ended: targets.map((goal) => ({ number: goal.number, taskId: goal.taskId, prompt: goal.prompt })), idle };
      });
    },
    /**
     * Start paused goals again at the operator's word: `which` a number (any conversation's), or
     * "all" or undefined (this conversation's). One at its nudge limit starts its count again.
     * `{ resumed }`: the goals started, each `{ number, prompt }`.
     */
    async resume(commit, conversationId, which) {
      return commit(async (tx) => {
        const doc = await tx.doc(LOOPS_DOC);
        const paused = (typeof which === "number" ? liveGoals(doc).filter((goal) => goal.number === which) : liveGoals(doc, conversationId)).filter(
          (goal) => goal.paused !== undefined,
        );
        // Each goal joins its own conversation's task.
        for (const id of new Set(paused.map((goal) => goal.conversationId))) {
          await resumeGoals(tx, task, id, now(), paused.filter((goal) => goal.conversationId === id));
        }
        return { resumed: paused.map((goal) => ({ number: goal.number, prompt: goal.prompt })) };
      });
    },
    /**
     * Goals whose task is gone without having ended them (it was lost): an open one is paused, so
     * it is nudged again later; one already ended is forgotten.
     */
    async reconcile(commit, liveTaskIds) {
      return commit(async (tx) => {
        const doc = await tx.doc(LOOPS_DOC);
        for (const [number, entry] of Object.entries(doc.loops ?? {})) {
          if (entry?.kind !== "goal" || entry.paused !== undefined || liveTaskIds.has(String(entry.taskId))) continue;
          if (entry.stopped === true) delete doc.loops[number];
          else {
            entry.paused = "its task ended";
            entry.pausedAt = now();
          }
        }
      });
    },
  };
}

/** How a goal reads in /goal and /loop list. */
export function describeGoal(goal, now = Date.now()) {
  const nudges = Number(goal.nudges) || 0;
  const running = Math.max(0, now - (Number(goal.startedAt) || now));
  const age = running >= 3_600_000 ? `${Math.floor(running / 3_600_000)}h` : running >= 60_000 ? `${Math.floor(running / 60_000)}m` : `${Math.floor(running / 1000)}s`;
  return `#${goal.number}: goal — "${summarize(goal.prompt, 80)}" (${nudges} nudge${nudges === 1 ? "" : "s"} of ${Number(goal.maxNudges) || DEFAULT_GOAL_MAX_NUDGES}, running ${age})${pausedNote(goal)}`;
}

/** `N`, `#N` or `all` (or nothing): a goal selector, or `{ error }`. */
function parseWhich(text) {
  const value = String(text ?? "").trim().toLowerCase().replace(/^#/, "");
  if (value === "") return { which: undefined };
  if (value === "all") return { which: "all" };
  const number = Number.parseInt(value, 10);
  if (!Number.isInteger(number) || String(number) !== value) return { error: `Not a goal number: ${text}. ${USAGE}` };
  return { which: number };
}

/**
 * Parse `/goal` arguments: `{ verb: "list" }`, `{ verb: "done"|"stop"|"resume", which }`,
 * `{ goal, maxNudges }` to add one, or `{ error }`.
 */
export function parseGoalArgs(args) {
  const text = String(args ?? "").trim();
  if (text === "" || /^(status|show|list|ls)$/i.test(text)) return { verb: "list" };
  // `resume` only with nothing, a number or `all` after it: "resume the migration" is a goal.
  const verb = /^(done|stop|off|clear|cancel|end)(?:\s+(.*))?$/i.exec(text) ?? /^(resume)(?:\s+(#?\d+|all))?$/i.exec(text);
  if (verb !== null) {
    const which = parseWhich(verb[2]);
    if (which.error) return which;
    const name = verb[1].toLowerCase();
    return { verb: name === "done" || name === "resume" ? name : "stop", which: which.which };
  }
  let goal = text;
  let maxNudges = DEFAULT_GOAL_MAX_NUDGES;
  const max = /(?:^|\s)--max(?:=|\s+)(\S+)(?=\s|$)/.exec(goal);
  if (max !== null) {
    const value = Number.parseInt(max[1], 10);
    if (!Number.isInteger(value) || String(value) !== max[1] || value < 1 || value > MAX_GOAL_NUDGES) return { error: `--max must be a whole number from 1 to ${MAX_GOAL_NUDGES}.` };
    maxNudges = value;
    goal = `${goal.slice(0, max.index)} ${goal.slice(max.index + max[0].length)}`.trim();
  }
  if (goal === "") return { error: USAGE };
  if (goal.length > MAX_GOAL_CHARS) return { error: `A goal is at most ${MAX_GOAL_CHARS} characters.` };
  return { goal, maxNudges };
}

/** The `/goal` command over a module command context with `harness` (pi-daemon ≥ 1.10). */
export function createGoalCommands({ task, now = () => Date.now() } = {}) {
  const ops = goalOperations({ task, now });
  const commitOf = (ctx) => (change) => ctx.harness.commit(change, ctx.context);
  const abort = async (ctx, taskIds) => {
    if (typeof ctx.harness.abortTask !== "function") return;
    for (const taskId of taskIds) await Promise.resolve(ctx.harness.abortTask(Number(taskId), ctx.context)).catch(() => undefined);
  };
  // Goals whose task is gone are forgotten first, so a new goal never joins a dead task.
  const prune = async (ctx) => {
    if (typeof ctx.harness.inspect !== "function") return;
    const tasks = (await ctx.harness.inspect(ctx.context)).tasks.filter((entry) => entry.record.kind === GOAL_TASK && !entry.record.abortRequested);
    await ops.reconcile(commitOf(ctx), new Set(tasks.map((entry) => String(entry.record.id))));
  };
  const listText = (goals) =>
    goals.length === 0 ? "No goals. Add one with /goal <what done looks like>." : goals.map((goal) => describeGoal(goal, now())).join("\n");
  return {
    goal: {
      description: "Goals the agent is nudged toward whenever it goes idle, until it calls goal_done: /goal <what done looks like> [--max N] adds one; /goal lists them; /goal done [N|all], /goal stop [N|all]; /goal resume [N|all] continues paused ones",
      async getArgumentCompletions(prefix, ctx) {
        const text = String(prefix ?? "").trimStart();
        const pick = /^(done|stop|resume)\s+(\S*)$/i.exec(text);
        if (pick !== null) {
          const resume = pick[1].toLowerCase() === "resume";
          let goals = [];
          try {
            const doc = typeof ctx?.harness?.snapshot === "function" ? await ctx.harness.snapshot(LOOPS_DOC, ctx.context) : undefined;
            goals = resume ? pausedGoals(doc, ctx?.conversationId) : liveGoals(doc, ctx?.conversationId);
          } catch {}
          return [
            { value: `${pick[1]} all`, label: "all", description: resume ? "Continue every paused goal here" : `${pick[1].toLowerCase() === "done" ? "Mark" : "Stop"} every goal here` },
            ...goals.map((goal) => ({ value: `${pick[1]} ${goal.number}`, label: `#${goal.number}`, description: summarize(goal.prompt) })),
          ].filter((item) => item.value.slice(pick[1].length + 1).startsWith(pick[2].replace(/^#/, "")));
        }
        if (/\s/.test(text)) return null;
        return [
          { value: "list", label: "list", description: "This conversation's goals" },
          { value: "done ", label: "done", description: "Mark a goal done yourself" },
          { value: "stop ", label: "stop", description: "Stop a goal" },
          { value: "resume ", label: "resume", description: "Continue a paused goal" },
        ].filter((item) => item.value.startsWith(text.toLowerCase()));
      },
      async run(args, ctx) {
        if (typeof ctx.harness?.commit !== "function") return ctx.notify("/goal needs pi-daemon 1.10 or later (module commands with the Durable harness).");
        // One a fork takes along (fork-card.js), as /loop adopt: its nudges are counted anew.
        const adopting = /^adopt\s+(\{[\s\S]*\})\s*$/.exec(String(args ?? "").trim());
        if (adopting) {
          ctx.keep?.(false);
          let sent;
          try {
            sent = JSON.parse(adopting[1]);
          } catch {}
          if (typeof sent?.goal !== "string" || sent.goal.trim() === "" || sent.goal.length > MAX_GOAL_CHARS) return ctx.notify("/goal adopt: not a goal of another session.");
          const maxNudges = Number.isInteger(sent.maxNudges) && sent.maxNudges > 0 && sent.maxNudges <= MAX_GOAL_NUDGES ? sent.maxNudges : DEFAULT_GOAL_MAX_NUDGES;
          await prune(ctx);
          const { number } = await ops.start(commitOf(ctx), ctx.conversationId, { goal: sent.goal, maxNudges });
          return ctx.notify(`Moved here: goal #${number}: "${summarize(sent.goal)}".`);
        }
        const parsed = parseGoalArgs(args);
        if (parsed.error) return ctx.notify(parsed.error);
        await prune(ctx);
        if (parsed.verb === "list") return ctx.notify(listText(await ops.list(commitOf(ctx), ctx.conversationId)));
        if (parsed.verb === "resume") {
          const { resumed } = await ops.resume(commitOf(ctx), ctx.conversationId, parsed.which);
          if (resumed.length === 0) return ctx.notify(typeof parsed.which === "number" ? `No paused goal #${parsed.which}.` : "No paused goal to resume.");
          return ctx.notify(resumed.map((goal) => `Goal #${goal.number} resumed: "${summarize(goal.prompt)}".`).join("\n"));
        }
        if (parsed.verb === "stop" || parsed.verb === "done") {
          const done = parsed.verb === "done" ? { summary: "marked done by the operator", by: "operator" } : undefined;
          const result = await ops.end(commitOf(ctx), ctx.conversationId, parsed.which, done);
          if (result.ambiguous) {
            return ctx.notify(`${result.ambiguous.length} goals are open: /goal ${parsed.verb} N, or /goal ${parsed.verb} all.\n${listText(result.ambiguous)}`);
          }
          await abort(ctx, result.idle);
          if (result.ended.length === 0) return ctx.notify(parsed.which === undefined || parsed.which === "all" ? "No goal to end." : `No open goal #${parsed.which}.`);
          return ctx.notify(result.ended.map((goal) => `Goal #${goal.number} ${parsed.verb === "done" ? "marked done" : "stopped"}: "${summarize(goal.prompt)}".`).join("\n"));
        }
        let started;
        try {
          started = await ops.start(commitOf(ctx), ctx.conversationId, parsed);
        } catch (error) {
          return ctx.notify(error?.message ?? String(error));
        }
        const others = started.open > 1 ? ` ${started.open} goals are open; each nudge lists them all.` : "";
        ctx.notify(`Goal #${started.number} added: "${summarize(parsed.goal)}". The agent is nudged whenever it goes idle, until it calls goal_done; after ${parsed.maxNudges} nudges the goal pauses until /goal resume ${started.number}.${others} Esc pauses the nudges until your next message is answered; the goal stays. /goal lists them; /goal done ${started.number} or /goal stop ${started.number} ends this one.`);
      },
    },
  };
}

/**
 * What clients draw a finished goal's card from (`details.goalCard`): only where the agent gave
 * something to show. The pictures and diffs are in `details.media` too, as image_share's are: that
 * is how they reach clients over AHP, and one that knows nothing of cards still shows the pictures.
 */
export function goalCard(ended, { summary, blocked, attachments }) {
  return {
    version: 1,
    goals: ended.map((goal) => ({ number: goal.number, prompt: summarize(goal.prompt, 1_000) })),
    blocked,
    summary,
    attachments,
  };
}

/** `2 pictures, 1 link`: what is shown with a goal's end. */
function countShown(attachments) {
  const count = (type, one, many) => {
    const n = attachments.filter((item) => item.type === type).length;
    return n === 0 ? [] : [`${n} ${n === 1 ? one : many}`];
  };
  return [...count("image", "picture", "pictures"), ...count("link", "link", "links"), ...count("diff", "diff", "diffs")].join(", ");
}

/**
 * The agent's goal_done tool. `attachments` (pictures, links, a diff) may be given and never need
 * be: without them the call and its result are what they always were. Nothing about them keeps a
 * goal from ending: one that cannot be shown is left out, and the result says so. The parameter is
 * offered with the next Pi update (`next`, lib/next-tools.js), as it changes the tool list.
 */
export function createGoalTools({ task, now = () => Date.now(), next = nextTools(), media } = {}) {
  const ops = goalOperations({ task, now });
  const text = (value, details) => {
    const output = [{ type: "text", text: value }];
    return { output, content: output, ...(details === undefined ? {} : { details }) };
  };
  return [
    {
      name: "goal_done",
      description:
        "End one of this conversation's goals (set by the operator with /goal) once it is fully done and checked, with a short summary; or, if it cannot be done, with blocked: true and the reason. Pass its id (the #N in the goal list); it may be left out when only one goal is open. Without it the goal keeps nudging you whenever you stop.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "number", description: "The goal's number (#N). Optional when only one goal is open." },
          summary: { type: "string", description: "What was done (or, when blocked, why it cannot be)." },
          blocked: { type: "boolean", description: "True when the goal cannot be reached." },
          ...(next ? { attachments: attachmentsParameter("Optional pictures, links or diffs to show the operator with the result.") } : {}),
        },
        required: ["summary"],
        additionalProperties: false,
      },
      async execute(args, api, context) {
        const summary = String(args.summary ?? "").trim().slice(0, 2000);
        if (summary === "") return { ...text("goal_done needs a summary."), isError: true };
        const blocked = args.blocked === true;
        const which = args.id === undefined || args.id === null ? undefined : Number(args.id);
        if (which !== undefined && !Number.isInteger(which)) return { ...text(`Not a goal id: ${args.id}.`), isError: true };
        const commit = (change) => api.commit(change, context);
        // Only this conversation's goals: a goal id from elsewhere is not the agent's to end.
        if (which !== undefined) {
          const own = await ops.list(commit, api.conversationId);
          if (!own.some((goal) => goal.number === which)) {
            return { ...text(`No open goal #${which} in this conversation.${own.length ? ` Open: ${own.map((goal) => `#${goal.number}`).join(", ")}.` : ""}`), isError: true };
          }
        }
        const given = await readAttachments(args.attachments, api.env, context);
        // A tool cannot abort a task: the goal task sees the goal ended once this run ends.
        const result = await ops.end(commit, api.conversationId, which, { summary, blocked, by: "agent" });
        if (result.ambiguous) {
          return { ...text(`Several goals are open; pass the id of the one that is done:\n${result.ambiguous.map((goal) => `#${goal.number}: ${summarize(goal.prompt, 80)}`).join("\n")}`), isError: true };
        }
        if (result.ended.length === 0) return { ...text("There is no open goal in this conversation."), isError: true };
        const left = (await ops.list(commit, api.conversationId)).length;
        const ending = `Goal #${result.ended.map((goal) => goal.number).join(", #")} ${blocked ? "ended as blocked" : "done"}.${left > 0 ? ` ${left} goal${left === 1 ? "" : "s"} still open.` : " No more nudges."}`;
        const details = { goals: result.ended.map((goal) => goal.number), blocked, open: left };
        if (given.attachments.length === 0 && given.left.length === 0) return text(ending, details);
        // The goal has ended, whatever becomes of what is shown with it.
        const stored = await storeAttachments(given.attachments, api.env, context, media === undefined ? {} : { bridge: media }).catch(() => ({ attachments: [], kept: new Map(), left: [], canStore: true }));
        // Where the host has no store for a card's pictures, they are shared as image_share's are.
        const shown = given.attachments.filter((item) => stored.kept.has(item) || !stored.canStore);
        const missed = [...given.left, ...stored.left];
        const files = shown.flatMap((item) => {
          if (item.type === "image") return [{ data: item.bytes.toString("base64"), mimeType: item.mimeType, title: item.title }];
          if (item.type === "diff") return [{ data: Buffer.from(item.text, "utf8").toString("base64"), mimeType: "text/x-diff", title: item.title }];
          return [];
        });
        return text(
          [ending, ...(shown.length > 0 ? [`Shown with it: ${countShown(shown)}.`] : []), ...(missed.length > 0 ? [`Left out: ${missed.join("; ")}.`] : [])].join(" "),
          {
            ...details,
            ...(shown.length > 0 ? { goalCard: goalCard(result.ended, { summary, blocked, attachments: stored.attachments }) } : {}),
            // As image_share gives them: pi-daemon stores each once (by its content) and hands clients its URI.
            ...(files.length > 0 ? { media: files } : {}),
          },
        );
      },
    },
  ];
}
