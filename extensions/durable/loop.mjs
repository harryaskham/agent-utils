// Durable adaptor: /loop, /after and /cron for pi-daemon sessions, as Durable background tasks
// that sleep between ticks (pi-durable 1.4 stored sleeps); and /goal, a goal the agent is nudged
// toward whenever it goes idle until it calls goal_done (../lib/durable-goal.js).
// Commands as the TUI /loop: /loop <interval> [--steer] <prompt> (several at once, numbered),
// /loop list (or /loops), /loop stop [id|all] (off and end too); the agent manages its own loops
// with the TUI's tools, create_loop, list_loops and stop_loop, and its own crons with create_cron,
// list_crons, update_cron and delete_cron, all sharing the same numbers.
//
// List this file in a pi-daemon profile's `extensions:`. It exports the extension-module
// contract's `extension` (the loop task) and `commands` (/loop); the behaviour lives in
// ../lib/durable-loop.js. It needs pi-daemon 1.10 or later (module commands get the session's
// Durable harness, and sessions with live background tasks are resumed at startup).
//
// Environment: PI_LOOP_MIN_INTERVAL_SECS (default 30), PI_LOOP_DEFAULT_DELIVERY (steer, else
// follow-up while busy), PI_LOOP_TZ (time zone of the delivered timestamp; default the worker's).
import { DEFAULT_MIN_INTERVAL_SECS, createCronTools, createLoopCommands, createLoopTask, createLoopTools } from "../lib/durable-loop.js";
import { createGoalCommands, createGoalResumeTask, createGoalTask, createGoalTools, goalResumeHook } from "../lib/durable-goal.js";

const minSecs = Number.parseInt(process.env.PI_LOOP_MIN_INTERVAL_SECS ?? "", 10);
const task = createLoopTask({ timeZone: process.env.PI_LOOP_TZ });

const options = {
  task,
  timeZone: process.env.PI_LOOP_TZ,
  minSecs: Number.isFinite(minSecs) && minSecs > 0 ? minSecs : DEFAULT_MIN_INTERVAL_SECS,
  defaultDelivery: process.env.PI_LOOP_DEFAULT_DELIVERY === "steer" ? "steer" : "followUp",
};

const goalTask = createGoalTask({ timeZone: process.env.PI_LOOP_TZ });
// Goals an interruption paused are nudged again once a run is answered: the hook asks for this task.
const goalResumeTask = createGoalResumeTask({ goalTask });

// The loop and goal tasks, the agent's own tools (create_loop, list_loops, stop_loop; create_cron,
// list_crons, update_cron, delete_cron; goal_done), and the hook that starts paused goals again.
// No system prompt section: a loop is known by its ticks and a goal by its nudges (bd-044e99).
export const extension = {
  name: "agent-utils-loop",
  tasks: [task, goalTask, goalResumeTask],
  tools: [...createLoopTools(options), ...createCronTools(options), ...createGoalTools({ task: goalTask })],
  hooks: [goalResumeHook({ resumeTask: goalResumeTask })],
};

// /loop, /loops, /after and /cron (a 5-field schedule in PI_LOOP_TZ or tz=, else the worker's
// zone), and /goal.
export const commands = { ...createLoopCommands(options), ...createGoalCommands({ task: goalTask }) };
