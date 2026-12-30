// Choices for pi-daemon sessions (bd-ac1906): agent-utils' interactive_choice and async_choice as
// a Durable profile module, on pi-daemon's questions. A question is pi-daemon's question document
// (`pi-daemon.input`, task scope) on the task that asks it:
// - interactive_choice records it on its own tool call and waits (blocking, as ask_user);
// - async_choice gives each question a background task of its own, marked blocking: false, and
//   returns at once; the task waits for the answer and steers the conversation with it.
// Clients see both through pi-daemon (pi-client's question and /choices, AHP input requests),
// and the answers survive restarts. async_choice_status and async_choice_cancel read and settle
// the session's record of async questions. Plain objects only: no pi-durable import.
//
// Answers in words: the choices are suggestions, and the user may answer in their own words (the
// agent gets "answered: …", as from Cacophony). pi-daemon's answerQuestion only takes one of the
// choices, so these questions say `freeText: true` in their document, and the module's /answer
// command (ID TEXT) records a free-text answer on one; pi-client's /choices sends "✎ Your own
// answer" through it.
//
// Cacophony: each async question is also filed as an operator decision (`caco decision`), as the
// TUI's async choices are, from its task in the worker, so it needs no client open. `caco` runs
// through the session's execution environment, with the session's Cacophony identity (a managed
// agent's, or a visiting registration's overrides). The first answer wins, from either side.
// A question that ends here leaves a task of its own to end the decision there too, which tries
// until Cacophony confirms it, over restarts; the agent has its answer meanwhile (bd-a1258e).
import { attachmentsParameter, readAttachments, sessionOf, storeAttachments } from "./card-attachments.js";
import { createCacophonyChoiceBridge } from "./cacophony-choice.js";
import { SETTLE_MISSING_TRIES, cacoCall, createCacophonyDecisionBridge, settleDecision, settleRetryDelay } from "./cacophony-decision.js";
import { watchedValue } from "./durable-watch.js";
import { inputOrigin } from "./input-origin.js";
import { submitBackground } from "./durable-call.js";
import { nextTools } from "./next-tools.js";

/** pi-daemon's question document (src/input.ts): any task may carry one. */
export const INPUT_DOC = {
  // checkpointWhen as pi-daemon's own (pi-durable 1.4 requires one; earlier versions ignore it).
  definition: { kind: "pi-daemon.input", version: 1, scope: "task", initial: () => ({ status: "pending", question: "" }), checkpointWhen: () => false },
};

/** The session's async questions, for status and cancel (tools cannot inspect tasks). */
export const ASYNC_DOC = {
  // checkpointWhen: pi-durable 1.4 requires a base policy (earlier versions ignore it); changes stay deltas.
  definition: { kind: "agent-utils.async-choices", version: 1, scope: "session", initial: () => ({ records: {} }), checkpointWhen: () => false },
};

export const ASYNC_TASK = "agent-utils.async-choice";
/** Ends an ended question's Cacophony decision ({@link createDecisionTask}). */
export const DECISION_TASK = "agent-utils.async-choice-decision";
/** The longest answer in words (pi-daemon's own limit). */
export const MAX_ANSWER_CHARS = 16_000;
export const MAX_CHOICES = 9;
/** As many as pi-daemon's own ask_user takes. */
export const MAX_ASK_CHOICES = 16;
export const MAX_ASYNC_PENDING = 64;
export const MAX_ASYNC_PER_CALL = 8;
const MAX_TEXT = 4_000;
const MAX_LABEL = 200;

const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
/**
 * A question's background keeps the caller's lines (a list, paragraphs) and their indentation:
 * other runs of spaces and tabs become one space, a run of blank lines one blank line.
 */
const clipLines = (value, max) => String(value ?? "")
  .replace(/\r\n?/g, "\n")
  .split("\n")
  .map((line) => {
    const [, indent, rest] = /^([ \t]*)(.*)$/.exec(line);
    const text = rest.replace(/[^\S\n]+/g, " ").trimEnd();
    return text ? indent.replace(/\t/g, "  ") + text : "";
  })
  .join("\n")
  .replace(/\n{3,}/g, "\n\n")
  .trim()
  .slice(0, max)
  .trimEnd();

/** A tool's choices with ids, and each one's label as shown (its headline, else its label). */
export function normalizeChoices(choices, max = MAX_CHOICES) {
  if (!Array.isArray(choices) || choices.length < 2) throw new Error("give at least two choices");
  if (choices.length > max) throw new Error(`at most ${max} choices`);
  const seen = new Set();
  return choices.map((choice, index) => {
    const label = clip(choice?.label, MAX_LABEL);
    if (!label) throw new Error(`choice ${index + 1} has no label`);
    let shown = clip(choice.headline || label, MAX_LABEL);
    // Shown labels must differ: the answer is one of them.
    while (seen.has(shown)) shown = `${shown} (${index + 1})`;
    seen.add(shown);
    return {
      id: clip(choice.id, 64) || String(index + 1),
      label,
      shown,
      ...(choice.summary ? { summary: clip(choice.summary, 400) } : {}),
      ...(choice.value !== undefined ? { value: choice.value } : {}),
    };
  });
}

/** The question's background as pi-daemon shows it: the caller's context, then each choice's summary. */
export function questionContext(context, choices) {
  const summaries = choices.filter((choice) => choice.summary).map((choice) => `${choice.shown}: ${choice.summary}`);
  return [clipLines(context, MAX_TEXT), ...summaries].filter(Boolean).join("\n") || undefined;
}

/**
 * The question document's fields for a host that shows each choice's summary under that choice
 * (pi-daemon bd-f254b2; AHP options' `description`): `summaries` by shown label, and with them
 * `callerContext`, the caller's own context alone. `context` keeps both folded together for hosts
 * and clients that do not read these; a host that reads `summaries` shows `callerContext` (or no
 * context) instead of it, so nothing shows twice. Empty when no choice has a summary.
 */
export function questionSummaries(context, choices) {
  const summaries = Object.fromEntries(choices.filter((choice) => choice.summary).map((choice) => [choice.shown, choice.summary]));
  if (Object.keys(summaries).length === 0) return {};
  const own = clipLines(context, MAX_TEXT);
  return { summaries, ...(own ? { callerContext: own } : {}) };
}

/** Most attachments one choice shows, and the longest diff on a question: they wait in the session's state. */
export const MAX_CHOICE_ATTACHMENTS = 4;
const MAX_QUESTION_DIFF = 16_000;

/** The shown label of the choice a caller names by its id or label; undefined for none of them. */
export function recommendedChoice(choices, named) {
  const wanted = clip(named, MAX_LABEL);
  if (!wanted) return undefined;
  return (choices.find((choice) => choice.id === wanted) ?? choices.find((choice) => choice.label === wanted || choice.shown === wanted))?.shown;
}

/**
 * What a question shows beside its words (bd-e223d6), as fields of its document: `recommended`
 * (the shown label of the choice the agent would take), `attachments`, and `choiceAttachments` by
 * shown label. `left` says what could not be shown: the question is asked either way. A host that
 * knows none of these ignores them, so the question's words make sense alone. `{ fields: {} }`,
 * and nothing read or run, for a question without them.
 */
export async function questionCard(item, choices, execEnv, context, { media } = {}) {
  const left = [];
  const fields = {};
  const recommended = recommendedChoice(choices, item.recommended);
  if (recommended !== undefined) fields.recommended = recommended;
  else if (clip(item.recommended, MAX_LABEL)) left.push(`recommended: ${clip(item.recommended, MAX_LABEL)} is not one of the choices`);
  const own = await readAttachments(item.attachments, execEnv, context, { maxDiff: MAX_QUESTION_DIFF });
  left.push(...own.left);
  const byChoice = [];
  for (const [index, choice] of choices.entries()) {
    const read = await readAttachments(item.choices[index]?.attachments, execEnv, context, { max: MAX_CHOICE_ATTACHMENTS, maxDiff: MAX_QUESTION_DIFF });
    left.push(...read.left);
    if (read.attachments.length > 0) byChoice.push([choice.shown, read.attachments]);
  }
  const all = [...own.attachments, ...byChoice.flatMap(([, attachments]) => attachments)];
  if (all.length === 0) return { fields, left };
  const stored = await storeAttachments(all, execEnv, context, media === undefined ? {} : { bridge: media });
  left.push(...stored.left);
  if (!stored.canStore) left.push(...all.filter((entry) => entry.type === "image").map((entry) => `${entry.title}: this host cannot show pictures on a question`));
  const shown = (attachments) => attachments.flatMap((entry) => (stored.kept.has(entry) ? [stored.kept.get(entry)] : []));
  const mine = shown(own.attachments);
  if (mine.length > 0) fields.attachments = mine;
  const choiceAttachments = Object.fromEntries(byChoice.map(([label, attachments]) => [label, shown(attachments)]).filter(([, attachments]) => attachments.length > 0));
  if (Object.keys(choiceAttachments).length > 0) fields.choiceAttachments = choiceAttachments;
  return { fields, left };
}

/** The files a question was answered with (pi-daemon bd-35312d): `[{ label, uri, mimeType, size }]`. */
const filesOf = (state) => (Array.isArray(state?.files) ? state.files : []);

/** What is said where files are the whole answer. */
export const FILES_ONLY = "the files given with it, without words";

/** What a settled question means: the choice picked (by its shown label), or nothing. */
export function choiceResult(choices, state) {
  if (state?.status === "answered") {
    const index = choices.findIndex((choice) => choice.shown === state.answer);
    if (index < 0) return { status: "freeform", text: String(state.answer ?? "") || (filesOf(state).length > 0 ? FILES_ONLY : "") };
    const choice = choices[index];
    return { status: "selected", index, id: choice.id, label: choice.label, ...(choice.value !== undefined ? { value: choice.value } : {}) };
  }
  return { status: state?.status === "cancelled" ? "cancelled" : "timeout" };
}

export function resultText(result) {
  if (result.status === "selected") return `selected ${result.index + 1}: ${result.label}`;
  if (result.status === "freeform") return `answered: ${result.text}`;
  if (result.status === "timeout") return "no selection (timed out)";
  return "no selection (cancelled)";
}

/** Record a question on a task, once: a replayed call finds it and keeps waiting. */
async function recordQuestion(tx, taskId, { question, choices, context, blocking, card = {} }) {
  const doc = await tx.doc(INPUT_DOC, taskId);
  if (doc.question === "") {
    doc.question = clip(question, MAX_TEXT);
    if (choices.length > 0) {
      doc.choices = choices.map((choice) => choice.shown);
      // The choices are suggestions: /answer may answer in words.
      doc.freeText = true;
    }
    const folded = questionContext(context, choices);
    if (folded) doc.context = folded;
    Object.assign(doc, questionSummaries(context, choices), card);
    if (blocking === false) doc.blocking = false;
  }
  return settledOf(doc);
}

/** A question's document as {@link choiceResult} reads it, apart from its transaction. */
const settledOf = (doc) => ({
  status: doc.status,
  question: doc.question,
  ...(doc.answer === undefined ? {} : { answer: doc.answer }),
  ...(filesOf(doc).length === 0 ? {} : { files: filesOf(doc).map((file) => ({ ...file })) }),
});

/** Wait until a task's question is answered or cancelled (or `timeoutMs`, then cancel it). */
export async function waitForAnswer(watchable, commit, taskId, context, { timeoutMs, signal } = {}) {
  const watch = await watchable.watchDoc(INPUT_DOC, taskId, context);
  if (watch === undefined) throw new Error("the question is missing");
  let timer;
  let aborted = () => {};
  try {
    return await new Promise((resolve, reject) => {
      const settle = (value) => {
        if (value !== null && value !== undefined && value.status !== "pending") resolve(value);
      };
      aborted = () => reject(signal?.reason ?? new Error("aborted"));
      if (signal?.aborted) return aborted();
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          void commit(async (tx) => {
            const doc = await tx.doc(INPUT_DOC, taskId);
            if (doc.status === "pending") doc.status = "cancelled";
            return settledOf(doc);
          }).then((state) => resolve(state.status === "cancelled" ? { ...state, status: "timeout" } : state), reject);
        }, timeoutMs);
      }
      settle(watch.value);
      watch.start(async (call) => settle(watchedValue(call)));
    });
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener?.("abort", aborted);
    await watch.stop().catch(() => undefined);
  }
}

/** A choice's schema; `next`: with what is offered from the next Pi update (lib/next-tools.js). */
const choiceSchema = (next) => ({
  type: "object",
  properties: {
    id: { type: "string", description: "Stable option ID; generated when omitted." },
    label: { type: "string", description: "Choice label returned on selection." },
    headline: { type: "string", description: "Short display headline; defaults to label." },
    summary: { type: "string", description: "Optional short explanation." },
    value: { description: "Optional caller value returned with the answer." },
    ...(next ? { attachments: { type: "array", items: { type: "string" }, description: "Pictures, links or diffs of this choice, as the question's." } } : {}),
  },
  required: ["label"],
});

/** What a question may show, on the question itself. */
const cardParameters = (next) => (next
  ? {
      recommended: { type: "string", description: "Label or ID of the choice you recommend." },
      attachments: attachmentsParameter("Optional pictures, links or diffs shown with the question, which must make sense without them."),
    }
  : {});

/**
 * Node's `execFile`, through a Durable execution environment: the command runs with the session's
 * environment. Its timeout is in milliseconds, as execFile's; Durable's is in seconds.
 */
export function execFileVia(execEnv, context) {
  return (command, args, options, callback) => {
    let stdout = "";
    let stderr = "";
    const onOutput = (text, _context, info) => {
      if (info?.stream === "stderr") stderr += text;
      else stdout += text;
    };
    void Promise.resolve(execEnv.exec([command, ...args], { timeout: Math.max(1, Math.ceil((options?.timeout ?? 30_000) / 1000)), onOutput }, context)).then(
      (result) => {
        if (!result?.ok) return callback(new Error(String(result?.error?.message ?? result?.error ?? "exec failed")), stdout, stderr);
        if (result.value.exitCode !== 0) return callback(Object.assign(new Error(stderr.trim() || `${command} exited ${result.value.exitCode}`), { code: result.value.exitCode }), stdout, stderr);
        callback(null, stdout, stderr);
      },
      (error) => callback(error, stdout, stderr),
    );
  };
}

/** Runs caco with its arguments: the one CACO_BIN names, or the PATH's where it names none or one that is gone. */
const RUN_CACO = 'bin="${CACO_BIN:-caco}"; command -v "$bin" >/dev/null 2>&1 || bin=caco; exec "$bin" "$@"';

/**
 * `execFile` for the session's caco (never the worker's, which may name another), found afresh by
 * each call. A question can stay open for longer than its caco: an update brings another, and the
 * Nix store path of the old one is deleted. So no path is kept with a question (cacophony bd-a18aa9).
 */
export function cacoVia(execEnv, context) {
  const run = execFileVia(execEnv, context);
  return (_command, args, options, callback) => run("sh", ["-c", RUN_CACO, "caco", ...args], options, callback);
}

/**
 * The session's Cacophony identity as its tools see it; undefined without one, or with Cacophony
 * off for the session.
 */
export async function sessionIdentity(execEnv, context) {
  const script = 'printf "%s\\n%s\\n%s\\n%s" "${CACO_AGENT_ID:-${CACOPHONY_AGENT_ID:-}}" "${CACO_PROJECT:-${CACOPHONY_PROJECT:-}}" "${DISABLE_PI_CACO:-}" "${PI_INCOGNITO:-}"';
  const output = await new Promise((resolve) => execFileVia(execEnv, context)("sh", ["-c", script], { timeout: 10_000 }, (error, stdout) => resolve(error ? "" : stdout)));
  const [agentId = "", project = "", disabled = "", incognito = ""] = String(output).split("\n");
  if (!agentId.trim() || !project.trim() || /^(1|true|yes|on)$/i.test(disabled.trim()) || /^(1|true|yes|on)$/i.test(incognito.trim())) return undefined;
  return { agentId: agentId.trim(), project: project.trim() };
}

/** The bridge's environment: the session's identity, and only the choice settings of the worker's. */
function bridgeEnv(identity) {
  const tuning = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^PI_(ASYNC_)?CHOICE_/.test(name)));
  return { ...tuning, CACO_AGENT_ID: identity.agentId, CACO_PROJECT: identity.project };
}

/**
 * Mirror an async question to Cacophony's decision queue from its task: file it (or re-attach
 * after a restart), and settle the question with a Cacophony answer. Undefined without a
 * Cacophony identity.
 */
async function mirrorToCacophony(runtime, task, context, log) {
  const execEnv = await Promise.resolve(runtime.env?.(context)).catch(() => undefined);
  if (execEnv === undefined) return undefined;
  // Who asked is kept with the task: after a restart nothing depends on finding it out again.
  const before = await readMemo(runtime, "cacophonyIdentity", context);
  const identity = before ?? (await sessionIdentity(execEnv, context));
  if (identity === undefined) return undefined;
  if (before === undefined) await runtime.memo?.("cacophonyIdentity", identity, context)?.catch?.(() => undefined);
  const bridge = createCacophonyDecisionBridge({ env: bridgeEnv(identity), execFileImpl: cacoVia(execEnv, context) });
  const choices = task.input.choices.map((choice, index) => ({ index, label: choice.label, headline: choice.shown, ...(choice.summary ? { summary: choice.summary } : {}) }));
  let endedThere = false;
  // A Cacophony answer settles the question; the task goes on as with any answer.
  const onResolution = (outcome) => {
    endedThere = true;
    void runtime
      .commit(async (tx) => {
        const doc = await tx.doc(INPUT_DOC, runtime.taskId);
        if (doc.status !== "pending") return undefined;
        if (outcome.status === "selected" && task.input.choices[outcome.index]) Object.assign(doc, { status: "answered", answer: task.input.choices[outcome.index].shown });
        else if (outcome.status === "freeform") Object.assign(doc, { status: "answered", answer: String(outcome.text) });
        else doc.status = "cancelled";
        return undefined;
      }, context)
      .catch(() => undefined);
  };
  let decisionId = await readMemo(runtime, "cacophonyDecision", context);
  const asked = { asyncId: String(runtime.taskId), question: task.input.question, choices, askedAt: await askedAt(runtime, context), onResolution, onWarning: (message) => log(`async_choice ${runtime.taskId}: Cacophony mirror: ${message}`) };
  const started = decisionId
    ? bridge.attach({ decisionId, ...asked })
    : bridge.start({
        ...asked,
        context: task.input.context ?? "",
        mayBeFiled: before !== undefined,
        onDecisionId: (id) => {
          decisionId = id;
          void runtime.memo?.("cacophonyDecision", id, context)?.catch?.(() => undefined);
        },
      });
  if (!started) {
    bridge.dispose();
    return undefined;
  }
  return {
    identity,
    get decisionId() { return decisionId; },
    /** Cacophony ended the decision itself: nothing is left to do there. */
    get endedThere() { return endedThere; },
    dispose: () => bridge.dispose(),
  };
}

const readMemo = async (runtime, name, context) => (await runtime.memo?.(name, context)?.catch?.(() => undefined)) ?? undefined;

/** When this task's question was asked; undefined where the session has no record of it. */
const askedAt = async (runtime, context) => {
  const askedAt = (await runtime.snapshot?.(ASYNC_DOC, context)?.catch?.(() => undefined))?.records?.[String(runtime.taskId)]?.askedAt;
  return Number.isFinite(askedAt) ? askedAt : undefined;
};

/**
 * What {@link createDecisionTask} needs to end the decision of a question that ended with
 * `result`; undefined for one that was never filed, or that Cacophony ended itself.
 */
async function decisionToEnd(runtime, task, result, mirror, context) {
  if (mirror?.endedThere) return undefined;
  const identity = mirror?.identity ?? (await readMemo(runtime, "cacophonyIdentity", context));
  const decisionId = mirror?.decisionId ?? (await readMemo(runtime, "cacophonyDecision", context));
  if (identity === undefined && decisionId === undefined) return undefined;
  const { status, index, text } = result;
  return {
    asyncId: String(runtime.taskId),
    question: task.input.question,
    labels: task.input.choices.map((choice) => choice.shown),
    endedAt: Date.now(),
    result: status === "selected" ? { status, index } : status === "freeform" ? { status, text } : { status: "cancelled" },
    ...(decisionId === undefined ? {} : { decisionId }),
    ...(identity === undefined ? {} : { identity }),
  };
}

/** A worker's stderr is its daemon's log. */
const toDaemonLog = (line) => console.warn(line);

/** Leave `ended` to a task of its own, in the commit that ends the question: neither is lost. */
const leaveDecision = async (tx, decisionTask, conversationId, ended, record) => {
  if (ended === undefined || record?.decisionLeft === true) return;
  await tx.createTask(decisionTask, record?.askedAt === undefined ? ended : { ...ended, askedAt: record.askedAt }, { ownership: { kind: "conversation" }, conversationId, background: true });
  if (record) record.decisionLeft = true;
};

/**
 * The task that ends an ended question's Cacophony decision: resolved with its answer, or
 * discarded. It is done only when Cacophony says the decision has ended, and otherwise sleeps and
 * tries again, however long that takes: a stored sleep, so a restart changes nothing. What went
 * wrong is logged once.
 */
export function createDecisionTask({ log = toDaemonLog } = {}) {
  const end = (runtime, context, outcome) => runtime.commit(() => ({ status: "terminal", outcome }), context);
  return {
    definition: {
      name: DECISION_TASK,
      version: 1,
      initial: () => ({ phase: "settle", tries: 0, missing: 0, said: false }),
      phases: {
        async settle(task, runtime, context) {
          const { identity, ...ended } = task.input;
          const { tries, missing, said } = task.state.checkpoint;
          let outcome;
          try {
            const execEnv = await runtime.env(context);
            if (execEnv === undefined) throw new Error("the session has no environment to run caco in");
            // A question from before its asker was kept is ended by its decision's id alone.
            const asker = identity ?? (await sessionIdentity(execEnv, context)) ?? {};
            outcome = await settleDecision(cacoCall(cacoVia(execEnv, context)), asker, ended);
          } catch (error) {
            outcome = { done: false, reason: error?.message || String(error) };
          }
          // Cut short by a restart, not refused: the phase runs again.
          if (runtime.signal?.aborted) throw runtime.signal.reason ?? new Error("aborted");
          const misses = outcome.missing ? missing + 1 : 0;
          const gone = misses >= SETTLE_MISSING_TRIES;
          // A decision that was perhaps never filed is not missed.
          const tell = outcome.reason && (!said || gone) && (!outcome.missing || gone);
          if (tell) {
            const then = outcome.done || gone ? "" : " (trying again until it is)";
            log(`async_choice ${ended.asyncId}: Cacophony ${ended.decisionId ?? "decision"} is not settled${then}: ${outcome.reason}`);
          }
          if (outcome.done || gone) {
            await end(runtime, context, { status: "completed", result: { settled: outcome.done === true } });
            return;
          }
          await runtime.sleepUntil(runtime.now() + settleRetryDelay(tries + 1), { phase: "settle", tries: tries + 1, missing: misses, said: said || Boolean(tell) }, context);
        },
      },
      async abort(_task, runtime, context) {
        await end(runtime, context, { status: "aborted", reason: "stopped before Cacophony confirmed it" });
      },
    },
  };
}

/**
 * Mirror an interactive choice to Cacophony's choices surface from its tool call, through the
 * call's execution environment; a Cacophony answer settles the question. Undefined without a
 * Cacophony identity. (After a restart mid-question a new Cacophony choice is filed.)
 */
async function mirrorChoice(api, choices, question, context) {
  const execEnv = api.env;
  if (execEnv === undefined) return undefined;
  const identity = await sessionIdentity(execEnv, context);
  if (identity === undefined) return undefined;
  const bridge = createCacophonyChoiceBridge({ env: bridgeEnv(identity), execFileImpl: cacoVia(execEnv, context) });
  return bridge.start({
    question,
    choices: choices.map((choice, index) => ({ index, label: choice.label, headline: choice.shown, ...(choice.summary ? { summary: choice.summary } : {}) })),
    onResolution: (outcome) =>
      void api
        .commit(async (tx) => {
          const doc = await tx.doc(INPUT_DOC, api.taskId);
          if (doc.status !== "pending") return undefined;
          if (outcome.status === "selected" && choices[outcome.index]) Object.assign(doc, { status: "answered", answer: choices[outcome.index].shown });
          else if (outcome.status === "freeform") Object.assign(doc, { status: "answered", answer: String(outcome.text) });
          else doc.status = "cancelled";
          return undefined;
        }, context)
        .catch(() => undefined),
  }) ?? undefined;
}

/**
 * Answers given within this long of each other reach the agent as one message: answering several
 * questions at once (pi-client's /choices sends its drafts together) does not start the agent on
 * the first while the rest are still on their way.
 */
export const ASYNC_BATCH_MS = 1_000;

const pause = (ms, signal) =>
  ms <= 0
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
        const timer = setTimeout(() => { signal?.removeEventListener?.("abort", stop); resolve(); }, ms);
        const stop = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("aborted")); };
        signal?.addEventListener?.("abort", stop, { once: true });
      });

/**
 * A batch of answers as the agent gets it: their lines, and after an answer's line its files,
 * pictures fitted to the conversation's model by pi-daemon. A batch without files is plain text.
 * An answer waits for nothing: files that cannot be read are named.
 */
async function answerContent(batch, runtime, context, bridge = globalThis[Symbol.for("pi-daemon.sessionMedia")]) {
  const entries = batch.map((entry) => (typeof entry === "string" ? { line: entry, files: [] } : entry));
  if (entries.every((entry) => entry.files.length === 0)) return entries.map((entry) => entry.line).join("\n");
  const session = await Promise.resolve(runtime.env?.(context)).then((env) => sessionOf(env, context)).catch(() => "");
  const chosen = await Promise.resolve(runtime.agent?.(context)).then((agent) => agent?.model).catch(() => undefined);
  const model = chosen && runtime.models?.getModel?.(chosen.provider, chosen.modelId);
  const content = [];
  const say = (words) => {
    if (content.at(-1)?.type === "text") content.at(-1).text += `\n${words}`;
    else content.push({ type: "text", text: words });
  };
  for (const { line, files } of entries) {
    say(line);
    if (files.length === 0) continue;
    const blocks = await Promise.resolve(session && bridge?.answerFiles?.(session, files, model)).catch(() => undefined);
    for (const block of blocks || files.map((file) => ({ type: "text", text: `[Attachment ${JSON.stringify(file.label)}: ${file.uri}]` }))) {
      if (block.type === "text") say(block.text);
      else content.push(block);
    }
  }
  return content;
}

/** The async question task (a Durable task definition as a plain object). */
export function createAsyncChoiceTask({ batchMs = ASYNC_BATCH_MS, log = toDaemonLog, decisionTask = createDecisionTask({ log }) } = {}) {
  const finish = (runtime, task, context, record) =>
    runtime.commit(async (tx) => {
      const doc = await tx.doc(ASYNC_DOC);
      const current = doc.records[String(runtime.taskId)];
      if (current) Object.assign(current, record, { settledAt: Date.now() });
      return { status: "terminal", outcome: { status: "completed", result: record } };
    }, context);
  return {
    definition: {
      name: ASYNC_TASK,
      version: 1,
      initial: () => ({ phase: "wait" }),
      phases: {
        async wait(task, runtime, context) {
          const { question, choices, key } = task.input;
          const mirror = await mirrorToCacophony(runtime, task, context, log).catch(() => undefined);
          let settled;
          try {
            settled = await waitForAnswer(runtime, (change) => runtime.commit(change, context), runtime.taskId, context, { signal: runtime.signal });
          } catch (error) {
            mirror?.dispose();
            throw error;
          }
          const result = choiceResult(choices, settled);
          // The Cacophony decision ends to match, in its own time: resolved with the answer, or discarded.
          const ended = await decisionToEnd(runtime, task, result, mirror, context);
          mirror?.dispose();
          if (ended) {
            await runtime.commit(async (tx) => {
              await leaveDecision(tx, decisionTask, runtime.conversationId, ended, (await tx.doc(ASYNC_DOC)).records[String(runtime.taskId)]);
              return undefined;
            }, context);
          }
          if (result.status === "selected" || result.status === "freeform") {
            // The answer reaches the agent as a steering message, as the TUI's async choices do,
            // with every other answer given meanwhile: one message for a batch.
            const id = String(runtime.taskId);
            const answer = result.status === "selected" ? `${result.label}${result.value !== undefined ? ` (${JSON.stringify(result.value)})` : ""}` : result.text;
            const line = `[async_choice answer] ${key ? `${key}: ` : ""}"${question}" → ${answer} (id ${runtime.taskId})`;
            const files = filesOf(settled).map((file) => ({ ...file }));
            const entry = files.length === 0 ? line : { line, files };
            // Recorded as answered and not yet delivered, for whichever task delivers first.
            await runtime.commit(async (tx) => {
              const record = (await tx.doc(ASYNC_DOC)).records[id];
              if (record && record.delivered !== true && typeof record.line !== "string") Object.assign(record, { line }, files.length === 0 ? {} : { files });
              return undefined;
            }, context);
            await pause(batchMs, runtime.signal);
            // The batch this task delivers, once: a restarted task sends the same one again (the
            // same request id, so the conversation takes it once).
            let answers = await runtime.memo?.("delivery", context)?.catch?.(() => undefined);
            if (!Array.isArray(answers)) {
              let batch = [entry];
              await runtime.commit(async (tx) => {
                const records = (await tx.doc(ASYNC_DOC)).records;
                if (records[id] === undefined) {
                  batch = [entry];
                  return undefined;
                }
                const waiting = Object.values(records).filter((record) => typeof record.line === "string" && record.delivered !== true);
                for (const record of waiting) record.delivered = true;
                batch = waiting.map((record) => (filesOf(record).length === 0 ? record.line : { line: record.line, files: filesOf(record).map((file) => ({ ...file })) }));
                return undefined;
              }, context);
              answers = (await runtime.memo?.("delivery", batch, context)?.catch?.(() => undefined)) ?? batch;
            }
            if (answers.length > 0) {
              const conversation = await runtime.conversation(runtime.conversationId, context);
              // The answer was given elsewhere and is told to the agent here: a notification, not typing.
              if (conversation) await submitBackground(runtime, conversation,
                { type: "input", content: await answerContent(answers, runtime, context), whenBusy: "steer", requestId: `async-choice:${runtime.taskId}`, entry: inputOrigin("systemNotification") },
                context,
              );
            }
          }
          await finish(runtime, task, context, { status: result.status === "selected" || result.status === "freeform" ? "answered" : result.status, result });
        },
      },
      async abort(task, runtime, context) {
        // Withdrawn, unless it was answered before the task was stopped.
        const settled = await runtime.snapshot?.(INPUT_DOC, runtime.taskId, context)?.catch?.(() => undefined);
        const ended = await decisionToEnd(runtime, task, choiceResult(task.input.choices, settled), undefined, context);
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(ASYNC_DOC);
          const current = doc.records[String(runtime.taskId)];
          if (current && current.status === "pending") Object.assign(current, { status: "cancelled", settledAt: Date.now() });
          await leaveDecision(tx, decisionTask, runtime.conversationId, ended, current);
          return { status: "terminal", outcome: { status: "aborted", reason: "async choice withdrawn" } };
        }, context);
      },
    },
  };
}

// `output` for pi-durable 1.2 and later (it renamed `content`), `content` for earlier hosts.
const text = (value, details) => {
  const output = [{ type: "text", text: value }];
  return { output, content: output, ...(details === undefined ? {} : { details }) };
};

/**
 * Answer one of this module's questions in words: `{ status: "answered" }`, or why not
 * (`missing`, `settled`, `strict`: a question that takes only its choices, such as ask_user's).
 * A question from before `freeText` was recorded counts as one of ours when its task is an
 * async choice's.
 */
export async function answerInWords(harness, id, answer, context) {
  const doc = typeof harness.snapshot === "function" ? await harness.snapshot(INPUT_DOC, id, context) : undefined;
  // Never create a question document: only answer one a question recorded.
  if (doc === undefined || doc === null || doc.question === "") return { status: "missing" };
  if (doc.status !== "pending") return { status: "settled" };
  let ours = doc.freeText === true;
  if (!ours && typeof harness.inspect === "function") {
    const tasks = (await harness.inspect(context)).tasks ?? [];
    ours = tasks.some((entry) => String(entry.record?.id) === String(id) && entry.record?.kind === ASYNC_TASK);
  }
  if (!ours) return { status: "strict" };
  return harness.commit(async (tx) => {
    const draft = await tx.doc(INPUT_DOC, id);
    if (draft.status !== "pending" || draft.question === "") return { status: "settled" };
    Object.assign(draft, { status: "answered", answer });
    return { status: "answered" };
  }, context);
}

/** /answer ID TEXT: answer a question (interactive_choice, async_choice) in your own words. */
export function createChoiceCommands() {
  return {
    answer: {
      description: "Answer an agent's question (interactive_choice, async_choice) in your own words: /answer ID TEXT, ID as /choices lists it. pi-client's /choices sends '✎ Your own answer' through it.",
      async run(args, ctx) {
        // Not kept as a chat entry (pi-daemon #598, bd-b132bf): the answer reaches the chat as the
        // question's own answer (and an async one as its steer), so an entry would say it twice.
        ctx.keep?.(false);
        if (typeof ctx.harness?.commit !== "function") throw new Error("it needs pi-daemon 1.10 or later (module commands with the Durable harness)");
        const match = /^\s*#?(\d+)\s+([\s\S]*\S)\s*$/.exec(String(args ?? ""));
        if (!match) throw new Error("usage: /answer ID TEXT (the question's id, as /choices lists it)");
        const answer = match[2].trim();
        if (answer.length > MAX_ANSWER_CHARS) throw new Error(`an answer is at most ${MAX_ANSWER_CHARS} characters`);
        const result = await answerInWords(ctx.harness, Number(match[1]), answer, ctx.context);
        if (result.status === "missing") throw new Error(`no question ${match[1]} in this session`);
        if (result.status === "settled") throw new Error(`question ${match[1]} was already answered or withdrawn`);
        if (result.status === "strict") throw new Error(`question ${match[1]} takes one of its choices only`);
        ctx.notify(`Answered question ${match[1]}: ${answer.length > 80 ? `${answer.slice(0, 79)}…` : answer}`);
      },
    },
  };
}

/**
 * The tools: async_choice, async_choice_status, async_choice_cancel, and the one that waits:
 * interactive_choice, or from the next Pi update (`next`) ask_user in its place and pi-daemon's.
 */
export function createChoiceTools({ asyncTask = createAsyncChoiceTask(), now = () => Date.now(), next = nextTools(), media } = {}) {
  const CHOICE_SCHEMA = choiceSchema(next);
  // A question is asked whatever becomes of what it shows.
  const cardOf = (item, choices, api, context) => questionCard(item, choices, api.env, context, { media });
  const notShown = (left) => (left.length > 0 ? `Not shown: ${left.join("; ")}.` : "");
  const interactive = {
    name: "interactive_choice",
    description:
      "Ask the user to choose one option and wait for the answer. The question shows in the user's clients (pi-client, the web view, AHP clients); treat a timeout or cancellation as no selection, never infer an answer.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Question to show." },
        choices: { type: "array", items: CHOICE_SCHEMA, minItems: 2, maxItems: MAX_CHOICES },
        context: { type: "string", description: "Optional longer background shown under the question." },
        timeoutMs: { type: "integer", minimum: 0, description: "Advisory timeout in milliseconds; 0 or omitted waits." },
        ...cardParameters(next),
      },
      required: ["question", "choices"],
    },
    async execute(args, api, context) {
      let choices;
      try {
        choices = normalizeChoices(args.choices);
      } catch (error) {
        return { ...text(`interactive_choice: ${error.message}`), isError: true };
      }
      const { result, left } = await askAndWait(args, choices, api, context);
      return text([resultText(result), left].filter(Boolean).join("\n"), result);
    },
  };

  // The one blocking question tool, from the next Pi update: pi-daemon's ask_user (choices as
  // plain labels, or none for an answer in words) with what interactive_choice adds. It has
  // ask_user's name, which agents reach for most, and takes its place: Durable uses the last
  // extension's tool of a name, and a profile lists this module after pi-daemon's.
  const ask = {
    name: "ask_user",
    description:
      "Ask the user a question and wait for the answer. Give choices to ask the user to pick one (they may also answer in their own words), or omit them for a free-text answer. A cancelled or timed-out question is no answer: never infer one.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", minLength: 1, maxLength: MAX_TEXT, description: "The question to ask the user." },
        choices: {
          type: "array",
          items: { anyOf: [{ type: "string", minLength: 1, maxLength: MAX_LABEL }, CHOICE_SCHEMA] },
          minItems: 2,
          maxItems: MAX_ASK_CHOICES,
          description: "Options to pick from: labels, or objects to say more about each. Omit to ask for free text.",
        },
        context: { type: "string", description: "Optional longer background shown under the question." },
        timeoutMs: { type: "integer", minimum: 0, description: "Advisory timeout in milliseconds; 0 or omitted waits." },
        ...cardParameters(true),
      },
      required: ["question"],
    },
    // As pi-daemon's: a call rerun after a restart finds its question and keeps waiting.
    replay: "safe",
    executionMode: "sequential",
    async execute(args, api, context) {
      let choices = [];
      const given = Array.isArray(args.choices) ? args.choices.map((choice) => (typeof choice === "string" ? { label: choice } : choice)) : [];
      try {
        if (!clip(args.question, MAX_TEXT)) throw new Error("a question needs text");
        if (given.length > 0) choices = normalizeChoices(given, MAX_ASK_CHOICES);
      } catch (error) {
        return { ...text(`ask_user: ${error.message}`), isError: true };
      }
      const { result, left } = await askAndWait({ ...args, choices: given }, choices, api, context);
      const answer =
        result.status === "selected" ? `${result.label}${result.value !== undefined ? ` (${JSON.stringify(result.value)})` : ""}`
        : result.status === "freeform" ? result.text
        : result.status === "timeout" ? "No answer: the question timed out."
        : "The user cancelled the question.";
      return { ...text([answer, left].filter(Boolean).join("\n"), result), ...(result.status === "cancelled" ? { isError: true } : {}) };
    },
  };

  // Record a blocking question on its own call and wait: `{ result, left }`, `left` what could not be shown.
  async function askAndWait(args, choices, api, context) {
    const card = await cardOf(args, choices, api, context);
    const left = notShown(card.left);
    const recorded = await api.commit((tx) => recordQuestion(tx, api.taskId, { question: args.question, choices, context: args.context, card: card.fields }), context);
    if (recorded.status !== "pending") return { result: choiceResult(choices, recorded), left };
    // Cacophony's choices surface mirrors it (from the worker: no client needed); first answer wins.
    const mirror = choices.length === 0 ? undefined : await mirrorChoice(api, choices, args.question, context).catch(() => undefined);
    let settled;
    try {
      settled = await waitForAnswer(api, (change) => api.commit(change, context), api.taskId, context, { timeoutMs: Number(args.timeoutMs) || 0, signal: context?.abortSignal });
    } finally {
      if (mirror && settled === undefined) mirror.stop({ discard: true });
    }
    const result = choiceResult(choices, settled);
    if (mirror) {
      await Promise.race([Promise.resolve(mirror.settleLocal(result.status === "timeout" ? { status: "cancelled" } : result)).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 15_000))]);
      mirror.stop();
    }
    return { result, left };
  }

  const askOne = async (tx, conversationId, { item, choices, card }) => {
    const question = clip(item.question, MAX_TEXT);
    if (!question) throw new Error("a question needs text");
    const key = item.key ? clip(item.key, 120) : undefined;
    // Task-scoped documents are addressed by the task's (numeric) id; the records keep it as text.
    const background = clipLines(item.context, MAX_TEXT);
    const taskId = await tx.createTask(asyncTask, { question, choices, ...(key ? { key } : {}), ...(background ? { context: background } : {}) }, { ownership: { kind: "conversation" }, conversationId, background: true });
    await recordQuestion(tx, taskId, { question, choices, context: item.context, blocking: false, card: card.fields });
    const doc = await tx.doc(ASYNC_DOC);
    const id = String(taskId);
    doc.records[id] = { id, ...(key ? { key } : {}), question, choices: choices.map((choice) => choice.shown), status: "pending", askedAt: now() };
    return doc.records[id];
  };

  const pending = (doc) => Object.values(doc.records ?? {}).filter((record) => record.status === "pending");
  const lookup = (doc, ids) => {
    const records = Object.values(doc.records ?? {});
    if (!Array.isArray(ids) || ids.length === 0) return records;
    return ids.map((id) => records.find((record) => record.id === String(id)) ?? [...records].reverse().find((record) => record.key === String(id)) ?? { id: String(id), status: "unknown" });
  };
  const line = (record) =>
    `- ${record.id}${record.key ? ` [key=${record.key}]` : ""}: ${record.status}${record.result ? ` — ${resultText(record.result)}` : ""} — "${record.question ?? ""}"`;

  const post = {
    name: "async_choice",
    description:
      "Post one or more non-blocking multiple-choice questions to the user and keep working. Returns question IDs immediately; each answer arrives later as a steering message ([async_choice answer]). The user answers with /choices in pi-client, in the web view, or an AHP client.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Single question to ask (use with choices)." },
        choices: { type: "array", items: CHOICE_SCHEMA, minItems: 2, maxItems: MAX_CHOICES },
        context: { type: "string", description: "Optional longer background shown under the question." },
        key: { type: "string", description: "Optional correlation key echoed with the answer; also accepted by status and cancel." },
        ...cardParameters(next),
        questions: {
          type: "array",
          minItems: 1,
          maxItems: MAX_ASYNC_PER_CALL,
          description: "Several independent questions posted at once, answered in any order.",
          items: {
            type: "object",
            properties: { question: { type: "string" }, choices: { type: "array", items: CHOICE_SCHEMA, minItems: 2, maxItems: MAX_CHOICES }, context: { type: "string" }, key: { type: "string" }, ...(next ? { recommended: { type: "string" }, attachments: { type: "array", items: { type: "string" } } } : {}) },
            required: ["question", "choices"],
          },
        },
      },
    },
    async execute(args, api, context) {
      const items = Array.isArray(args.questions) && args.questions.length > 0 ? args.questions.slice(0, MAX_ASYNC_PER_CALL) : args.question ? [args] : [];
      if (items.length === 0) return { ...text("async_choice: give question and choices, or questions"), isError: true };
      try {
        const asked = [];
        for (const item of items) {
          const choices = normalizeChoices(item.choices);
          asked.push({ item, choices, card: await cardOf(item, choices, api, context) });
        }
        const posted = await api.commit(async (tx) => {
          const doc = await tx.doc(ASYNC_DOC);
          if (pending(doc).length + items.length > MAX_ASYNC_PENDING) throw new Error(`at most ${MAX_ASYNC_PENDING} async questions may wait at once`);
          const created = [];
          for (const entry of asked) created.push({ ...(await askOne(tx, api.conversationId, entry)) });
          return { created, pendingCount: pending(doc).length };
        }, context);
        const lines = posted.created.map((record) => `- ${record.id}${record.key ? ` [key=${record.key}]` : ""}: ${record.question}`);
        return text(
          `Posted ${posted.created.length} async question${posted.created.length === 1 ? "" : "s"} (${posted.pendingCount} pending). Continue working; each answer arrives as a steering message.\n${[...lines, notShown(asked.flatMap((entry) => entry.card.left))].filter(Boolean).join("\n")}`,
          { status: "posted", ids: posted.created.map((record) => record.id), pendingCount: posted.pendingCount },
        );
      } catch (error) {
        return { ...text(`async_choice failed: ${error.message}`), isError: true };
      }
    },
  };

  const status = {
    name: "async_choice_status",
    description: "Report the status and any answers of async_choice questions by ID or key, or of all of this session's. Non-blocking.",
    parameters: { type: "object", properties: { ids: { type: "array", items: { type: "string" } }, pendingOnly: { type: "boolean" } } },
    async execute(args, api, context) {
      const found = await api.commit(async (tx) => {
        const doc = await tx.doc(ASYNC_DOC);
        return JSON.parse(JSON.stringify(lookup(doc, args.ids).filter((record) => !(args.pendingOnly && record.status !== "pending"))));
      }, context);
      return text(found.length === 0 ? "No async questions." : found.map(line).join("\n"), { questions: found });
    },
  };

  const cancel = {
    name: "async_choice_cancel",
    description: "Withdraw pending async_choice questions that are no longer needed (by ID or key, or all). They leave the user's clients; no answer will arrive.",
    parameters: { type: "object", properties: { ids: { type: "array", items: { type: "string" } }, all: { type: "boolean" }, reason: { type: "string" } } },
    async execute(args, api, context) {
      if (!args.all && !(Array.isArray(args.ids) && args.ids.length > 0)) return { ...text("async_choice_cancel: pass ids or all=true"), isError: true };
      const withdrawn = await api.commit(async (tx) => {
        const doc = await tx.doc(ASYNC_DOC);
        const targets = (args.all ? pending(doc) : lookup(doc, args.ids)).filter((record) => record.status === "pending");
        for (const record of targets) {
          record.status = "cancelled";
          record.settledAt = now();
          if (args.reason) record.reason = clip(args.reason, 500);
          // The question settles too: it leaves the clients, and its task ends without an answer.
          const question = await tx.doc(INPUT_DOC, Number(record.id));
          if (question.status === "pending") question.status = "cancelled";
        }
        return targets.map((record) => record.id);
      }, context);
      return text(withdrawn.length === 0 ? "No pending async questions to withdraw." : `Withdrew ${withdrawn.length}: ${withdrawn.join(", ")}`, { withdrawn });
    },
  };

  return [next ? ask : interactive, post, status, cancel];
}
