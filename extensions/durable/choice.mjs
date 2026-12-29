// Choices for pi-daemon sessions (bd-ac1906), after agent-utils' TUI choice.js: interactive_choice
// (blocking) and async_choice (non-blocking, answered whenever: pi-client's /choices, the web
// view, AHP clients), with async_choice_status and async_choice_cancel. Questions are
// pi-daemon's (needs pi-daemon 1.13): they survive restarts and need no client open.
// /answer ID TEXT answers one in words (pi-client's /choices: "✎ Your own answer").
// See lib/durable-choice.js.
// A reply that ends by asking the operator in prose goes back to its agent once, where
// agentUtils.choice.handBack says so (off by default): lib/ask-hand-back.js.
import { createAskHandBack } from "../lib/ask-hand-back.js";
import { createAsyncChoiceTask, createChoiceCommands, createChoiceTools, createDecisionTask } from "../lib/durable-choice.js";
import { readPersistedChoiceSettings } from "../lib/tts-settings.js";

const decisionTask = createDecisionTask();
const asyncTask = createAsyncChoiceTask({ decisionTask });
const handBack = createAskHandBack({ read: () => readPersistedChoiceSettings() });

export const extension = {
  name: "agent-utils-choice",
  tasks: [asyncTask, decisionTask, ...handBack.tasks],
  tools: createChoiceTools({ asyncTask }),
  hooks: handBack.hooks,
};

export const observe = handBack.observe;

export const commands = createChoiceCommands();
