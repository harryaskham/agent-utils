// A question asked in prose goes back to its agent once, for pi-daemon (Durable) sessions.
//
// A reply that ends by asking the operator something, with no question tool called, is easily
// missed: it is in no list, on no other device, and nothing waits for its answer. When a run ends
// that way, its agent is told once, and asks with async_choice or ask_user, or says that no answer
// is needed.
//
// settings.json `agentUtils.choice.handBack`: false (the default), true, or a list of directories
// (sessions in or below one of them). It is read as a reply needs it, so a change needs no restart.
//
// How it runs: `afterRun` gives the run's entries, which say whether a question tool was called,
// who started the run, and whether the hand-back itself did ("once"; so nothing is stored). It is
// not Durable's `onYield` continuation: that is kept as a bare user message, which clients, and
// anything that reads what the operator said, would take for the operator's own words. The message
// here carries an origin, as a goal's nudge does. The run ends first; a background task then
// delivers it, unless the operator has spoken since.
//
// A hook is not told its session's directory; an observer is (`info.cwd`). For a list of
// directories the observer notes the directory of each reply that ends by asking, and the task
// waits a moment for that note. Without one it does nothing. Nothing here imports Durable or Pi.

import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { submitBackground, waitForCallEnd } from "./durable-call.js";
import { inputOrigin } from "./input-origin.js";

export const HAND_BACK_TASK = "agent-utils.ask-hand-back";
export const HAND_BACK_DELIVERY_TASK = "agent-utils.ask-hand-back-delivery";
/** Durable's task that runs the model: its `afterRun` hook is asked once a run answered. */
const GENERATION_TASK = "pi.generation";
/** The tools that ask the operator. */
export const QUESTION_TOOLS = Object.freeze(["async_choice", "ask_user", "interactive_choice"]);
/** How long the task waits for the observer's note of the directory (it holds the run's end). */
export const DIRECTORY_WAIT_MS = 2000;
const MAX_NOTES = 200;
const PAGE = 100;
/** Entries of one run that are read; a longer run is left alone. */
const MAX_ENTRIES = 5000;

export const HAND_BACK_TEXT = [
  "Your last reply ends by asking the operator something in prose, where it is easily missed.",
  "If you need the answer, ask it now with async_choice (or ask_user if you cannot go on without it), then finish with one line; do not repeat your reply.",
  "If it was not for the operator, needs no answer, or is already waiting as a question, say so in one line.",
].join(" ");

/** `agentUtils.choice.handBack` as false, true, or absolute directories. */
export function handBackSetting(value, home = homedir()) {
  if (value === true) return true;
  if (!Array.isArray(value)) return false;
  const dirs = value.filter((dir) => typeof dir === "string" && dir.trim() !== "")
    .map((dir) => dir.trim().replace(/^~(?=\/|$)/, home)).filter((dir) => isAbsolute(dir)).map((dir) => resolve(dir));
  return dirs.length > 0 ? dirs : false;
}

/** Whether `cwd` is one of `dirs` or below one. */
export function within(cwd, dirs) {
  return typeof cwd === "string" && isAbsolute(cwd) && dirs.some((dir) => {
    const path = relative(dir, resolve(cwd));
    return path === "" || (path !== ".." && !path.startsWith("../") && !isAbsolute(path));
  });
}

const TO_THEM = /\b(you|your|yours|shall i|should i|should we|shall we|may i|can i|do i|want me|which|prefer|or)\b/i;

/**
 * Whether a reply ends by asking its reader something: one of its last two sentences is a question
 * put to them. Code and quotations are left out. An offer without a question ("tell me if you'd
 * like that") is not one.
 */
export function endsByAsking(text) {
  if (typeof text !== "string") return false;
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/^\s*>.*$/gm, "").trim();
  const last = prose.split(/\n\s*\n/).filter((part) => part.trim() !== "").at(-1);
  if (last === undefined) return false;
  const sentences = last.replace(/[*_`]/g, "").trim().split(/(?<=[.!?])\s+|\n+/).filter((part) => part.trim() !== "").slice(-2);
  return sentences.some((sentence) => /\?["”')\]]*$/.test(sentence.trim()) && TO_THEM.test(sentence));
}

const messagesOf = (entry) => (Array.isArray(entry?.model) ? entry.model : []);
const answerOf = (entry) => messagesOf(entry).find((message) => message?.role === "assistant");
const textOf = (message) => (Array.isArray(message?.content) ? message.content : [])
  .filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n\n");

/** Whether an entry calls a question tool, itself or from a codemode script. */
export function asksWithTool(entry) {
  return messagesOf(entry).some((message) => message?.role === "assistant" && Array.isArray(message.content) && message.content.some((part) => {
    if (part?.type !== "toolCall") return false;
    if (QUESTION_TOOLS.includes(part.name)) return true;
    const code = part.name === "codemode" ? JSON.stringify(part.arguments ?? "") : "";
    return QUESTION_TOOLS.some((tool) => code.includes(`tools.${tool}(`));
  }));
}

const originOf = (entry) => entry?.data?.origin?.kind;

/**
 * Whether a run's entries say its question goes back: no question tool was called, the run was not
 * started by a hand-back, and not by another agent or a tool, whom its question then is for.
 */
export function goesBack(entries) {
  return !entries.some((entry) => entry?.data?.handBack === true || asksWithTool(entry))
    && !entries.some((entry) => entry?.kind === "pi.user" && ["agent", "tool"].includes(originOf(entry)));
}

/** All entries between two of them, or undefined when there are more than are read. */
async function readEntries(api, query, context) {
  const entries = [];
  let cursor;
  do {
    const page = await api.entries({ ...query, order: "ascending" }, PAGE, cursor, context);
    entries.push(...page.items);
    cursor = page.next;
    if (entries.length > MAX_ENTRIES) return undefined;
  } while (cursor !== undefined);
  return entries;
}

/** Two sessions of one worker number their entries alike; the answer's time tells them apart. */
const noteKey = (conversationId, entry) => `${conversationId} ${entry?.id} ${answerOf(entry)?.timestamp}`;

/** The directories of replies that ended by asking, noted by the observer and read by the task. */
export function createDirectoryNotes() {
  const notes = new Map();
  const waiting = new Map();
  return {
    add(key, cwd) {
      notes.delete(key);
      notes.set(key, cwd);
      while (notes.size > MAX_NOTES) notes.delete(notes.keys().next().value);
      waiting.get(key)?.(cwd);
    },
    /** The directory noted for `key`, now or within `ms`; else undefined. */
    async wait(key, ms) {
      if (notes.has(key)) return notes.get(key);
      let timer;
      try {
        return await new Promise((done) => {
          waiting.set(key, done);
          timer = setTimeout(done, ms);
        });
      } finally {
        clearTimeout(timer);
        waiting.delete(key);
      }
    },
  };
}

/** The module's observer: note the directory of a final reply that ends by asking. */
export function createHandBackObserver({ setting, notes }) {
  return (event, info) => {
    if (event?.type !== "message_end" || event.entry === undefined || typeof info?.cwd !== "string") return;
    const answer = answerOf(event.entry);
    if (answer?.stopReason !== "stop" || !endsByAsking(textOf(answer)) || !Array.isArray(setting())) return;
    notes.add(noteKey(info.conversationId, event.entry), info.cwd);
  };
}

/** The hook: a run that answered by asking in prose wants the task that decides. */
export function handBackHook({ task, setting }) {
  return {
    task: GENERATION_TASK,
    handlers: {
      async afterRun(run, api, context) {
        if (run.reason !== "answer" || setting() === false) return undefined;
        try {
          if (!endsByAsking(textOf(answerOf(await api.entry(run.answer, context))))) return undefined;
          const entries = await readEntries(api, { minEntryId: run.first, maxEntryId: run.last }, context);
          if (entries === undefined || !goesBack(entries)) return undefined;
        } catch {
          return undefined; // it never stands in the way of a run's end
        }
        return { tasks: [{ task, input: { answer: run.answer } }] };
      },
    },
  };
}

const done = (result) => ({ status: "terminal", outcome: { status: "completed", result } });
const stopped = { async abort(_task, runtime, context) { await runtime.commit(async () => ({ status: "terminal", outcome: { status: "aborted", reason: "hand-back stopped" } }), context); } };

/** Part of the run's end: is this session's directory one that hands back? Then the delivery starts. */
export function createHandBackTask({ delivery, setting, notes, waitMs = DIRECTORY_WAIT_MS }) {
  return {
    definition: {
      name: HAND_BACK_TASK,
      version: 1,
      initial: () => ({ phase: "decide" }),
      phases: {
        async decide(task, runtime, context) {
          const { answer } = task.input;
          const dirs = setting();
          const wanted = Array.isArray(dirs)
            ? within(await notes.wait(noteKey(runtime.conversationId, await runtime.entry(answer, context)), waitMs), dirs)
            : dirs;
          await runtime.commit(async (tx) => {
            if (wanted) {
              const conversationId = runtime.conversationId;
              await tx.createTask(delivery, { answer }, { ownership: { kind: "conversation" }, conversationId, background: true });
            }
            return done({ handedBack: wanted });
          }, context);
        },
      },
      ...stopped,
    },
  };
}

/** Once the conversation is idle: tell the agent, unless the operator has said something since. */
export function createHandBackDeliveryTask() {
  return {
    definition: {
      name: HAND_BACK_DELIVERY_TASK,
      version: 1,
      initial: () => ({ phase: "deliver" }),
      phases: {
        async deliver(task, runtime, context) {
          const { answer } = task.input;
          const finish = (result) => runtime.commit(async () => done(result), context);
          const conversation = await runtime.conversation(runtime.conversationId, context);
          if (conversation === undefined) return finish({ gone: true });
          await conversation.waitForIdle(context);
          await waitForCallEnd(runtime, context);
          const since = await readEntries(runtime, { minEntryId: answer }, context);
          const overtaken = since === undefined
            || since.some((entry) => entry.id !== answer && entry.kind === "pi.user" && entry.data?.handBack !== true && originOf(entry) === undefined);
          if (overtaken) return finish({ overtaken: true });
          const origin = inputOrigin("systemNotification");
          const entry = { ...origin, data: { ...origin.data, handBack: true } };
          // One request id per reply: a delivery retried after a crash is the same submission.
          await submitBackground(runtime, conversation, { type: "input", content: HAND_BACK_TEXT, whenBusy: "followUp", requestId: `ask-hand-back:${answer}`, entry }, context);
          return finish({ delivered: true });
        },
      },
      ...stopped,
    },
  };
}

/** Everything choice.mjs exports for it. `read`: agentUtils.choice as it stands now. */
export function createAskHandBack({ read, home, waitMs }) {
  const setting = () => {
    try {
      return handBackSetting(read()?.handBack, home);
    } catch {
      return false;
    }
  };
  const notes = createDirectoryNotes();
  const delivery = createHandBackDeliveryTask();
  const task = createHandBackTask({ delivery, setting, notes, waitMs });
  return { tasks: [task, delivery], hooks: [handBackHook({ task, setting })], observe: createHandBackObserver({ setting, notes }) };
}
