// Bidirectional bridge between Agent Utils async_choice and Cacophony's async
// operator-decision queue (`caco decision`). Cacophony choices allow one active
// prompt per agent; decisions are the durable, batch-reviewable surface that
// can hold many questions at once. Pi remains the owner of local presentation,
// speech and agent delivery; Cacophony is a mirrored answer surface.

import { execFile } from "node:child_process";

import { execCaco } from "./cacophony-exec.js";
import { getCacophonyRuntimeIdentity } from "./cacophony-runtime.js";

const TRUE_RE = /^(1|true|yes|on|enabled)$/i;
const FALSE_RE = /^(0|false|no|off|disabled)$/i;
const TERMINAL_CANCELLED = new Set(["discarded", "timed_out", "unavailable"]);
const MAX_CONTEXT_BYTES = 4096;

// How often the bridge reads Cacophony (bd-831356, bd-fa99e4). Answers given in Pi settle
// locally at once; the poll only finds answers given on Cacophony's own surfaces. So a question
// is read every `pollMs` while it is fresh, then about a tenth as often as it has been waiting
// (2 min: 12 s; 5 min: 30 s), never less often than `maxPollMs`: an answer reaches the agent
// within about a tenth of the time it waited for one. Each poll is one `decision list`; a
// decision gone from it is read once with `decision show` (that is how an answer is found).
export const DEFAULT_DECISION_POLL_MS = 3_000;
export const DEFAULT_DECISION_MAX_POLL_MS = 60_000;
/** A question is fresh for this long after it is filed or re-attached. */
export const DECISION_FRESH_MS = 60_000;
/**
 * When the list cannot be used (the call fails, or it leaves out a decision that `show` says is
 * still active), each decision is read on its own at most this often, and a failing list is
 * retried with the same backoff.
 */
export const DECISION_FALLBACK_MS = 5 * 60_000;
/** A decision `show` cannot find this many times in a row is no longer followed. */
export const DECISION_MISSING_LIMIT = 3;

// Ending a decision whose question has ended here (bd-a1258e). It counts as done only when
// Cacophony says it has ended, so a try that fails is made again: after 5 s, then three times as
// long each time, at most 5 minutes, until it is done.
const SETTLE_RETRY_MS = 5_000;
const SETTLE_RETRY_MAX_MS = 5 * 60_000;
/**
 * Tries in a row (about 8 minutes) that find no such decision before it counts as not there: a
 * daemon that cannot read its store says the same.
 */
export const SETTLE_MISSING_TRIES = 6;

/** The wait after the `tries`th try to end a decision. */
export const settleRetryDelay = (tries) => Math.min(SETTLE_RETRY_MAX_MS, SETTLE_RETRY_MS * 3 ** Math.min(10, Math.max(0, tries - 1)));

/** The wait before the next poll, for questions waiting `ageMs` (the newest's). */
export function decisionPollDelay(ageMs, { pollMs = DEFAULT_DECISION_POLL_MS, maxPollMs = DEFAULT_DECISION_MAX_POLL_MS } = {}) {
  if (!(ageMs >= DECISION_FRESH_MS)) return pollMs;
  return Math.max(pollMs, Math.min(maxPollMs, Math.round(ageMs / 10)));
}

function bool(value, fallback) {
  if (value == null || String(value).trim() === "") return fallback;
  if (TRUE_RE.test(String(value).trim())) return true;
  if (FALSE_RE.test(String(value).trim())) return false;
  return fallback;
}

export function resolveCacophonyDecisionConfig(env = process.env, persisted = {}, syncPersisted = {}, scope) {
  const identity = getCacophonyRuntimeIdentity(env, scope);
  const discovered = Boolean(identity.agentId && identity.project);
  const pollRaw = env.PI_ASYNC_CHOICE_CACO_POLL_MS ?? persisted.pollMs ?? syncPersisted.pollMs ?? DEFAULT_DECISION_POLL_MS;
  const pollMs = Number.isFinite(Number(pollRaw)) ? Math.max(500, Math.min(60_000, Math.trunc(Number(pollRaw)))) : DEFAULT_DECISION_POLL_MS;
  const maxRaw = env.PI_ASYNC_CHOICE_CACO_MAX_POLL_MS ?? persisted.maxPollMs ?? DEFAULT_DECISION_MAX_POLL_MS;
  const maxPollMs = Number.isFinite(Number(maxRaw)) ? Math.max(pollMs, Math.min(15 * 60_000, Math.trunc(Number(maxRaw)))) : Math.max(pollMs, DEFAULT_DECISION_MAX_POLL_MS);
  // Async mirroring follows the sync choice mirror switch unless configured
  // separately, so one operator decision disables both Cacophony surfaces.
  const syncEnabled = bool(env.PI_CHOICE_CACO_ENABLED, bool(syncPersisted.enabled, discovered));
  return {
    enabled: !identity.disabled && bool(env.PI_ASYNC_CHOICE_CACO_ENABLED, bool(persisted.enabled, syncEnabled)) && discovered,
    command: String(env.CACO_BIN || persisted.command || syncPersisted.command || "caco"),
    agentId: identity.agentId,
    project: identity.project,
    pollMs,
    maxPollMs,
    notifyFiler: bool(env.PI_ASYNC_CHOICE_CACO_NOTIFY_FILER, bool(persisted.notifyFiler, false)),
  };
}

/** What a caco command printed as JSON, or undefined. */
function printedJson(stdout) {
  try { return JSON.parse(String(stdout || "{}")); } catch { return undefined; }
}

/**
 * Run caco and read its JSON. An envelope that says `ok: false` is a failure whatever the exit
 * code: with `--json`, caco exited 0 when it could not reach its daemon (bd-407518), and an answer
 * it had not recorded passed for one it had.
 */
function execJson(execFileImpl, command, args) {
  return new Promise((resolve, reject) => {
    execCaco(execFileImpl, command, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const printed = printedJson(stdout);
      if (printed?.ok === false) {
        const said = printed.error;
        reject(new Error(String(said?.message || said?.code || (typeof said === "string" && said) || "caco said it failed").trim()));
      } else if (error) reject(new Error(String(stderr || stdout || error.message).trim()));
      else if (printed === undefined) reject(new Error("invalid caco JSON"));
      else resolve(printed);
    });
  });
}

const data = (response) => response?.data ?? response ?? {};

/** Say only the first message. */
const once = (say) => {
  let said = false;
  return (message) => { if (said) return; said = true; try { say?.(message); } catch {} };
};

function boundedContext(text, maxBytes) {
  const value = String(text || "");
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let out = value.slice(0, maxBytes);
  while (Buffer.byteLength(out) > maxBytes - 3) out = out.slice(0, -1);
  return `${out}…`;
}

/** The last line of a decision's context: the question it was filed for. */
const decisionMark = (asyncId) => `Pi async_choice ${asyncId}; answer here or in Pi.`;

// Caco decision options are plain labels. Keep summaries and the agent's
// context visible to the operator through the decision's context field.
export function decisionContext({ context = "", choices = [], asyncId = "" } = {}) {
  const lines = [];
  if (String(context || "").trim()) lines.push(String(context).trim());
  const described = choices.filter((choice) => choice.summary);
  if (described.length) {
    lines.push("Options:");
    for (const choice of described) lines.push(`[${choice.index}] ${choice.headline || choice.label} — ${choice.summary}`);
  }
  // The mark is never cut: a decision whose id was lost is found by it.
  const mark = decisionMark(asyncId);
  const body = boundedContext(lines.join("\n"), MAX_CONTEXT_BYTES - Buffer.byteLength(mark) - 1);
  return body ? `${body}\n${mark}` : mark;
}

const lastPart = (id) => String(id ?? "").split(":").at(-1);
const shownLabels = (choices) => choices.filter((choice) => !choice.appended).map((choice) => choice.headline || choice.label);
/** How far a decision's own time may be from its question's. */
const FILED_SLACK_MS = 60_000;

/**
 * Of Cacophony's active decisions, those filed for this question of this agent: by the mark in
 * their context, and since a pi-daemon session's question ids are small numbers, also by the
 * question, its choices and the time it was open (`askedAt` to `endedAt`).
 */
export function decisionsFor(active, { agentId, asyncId, question, labels, askedAt, endedAt }) {
  const mark = decisionMark(asyncId);
  return active.filter((decision) => {
    if (!String(decision?.context ?? "").trimEnd().endsWith(mark)) return false;
    if (String(decision.question ?? "").trim() !== String(question ?? "").trim()) return false;
    if (decision.filer && lastPart(decision.filer) !== lastPart(agentId)) return false;
    const options = Array.isArray(decision.options) ? decision.options.map(String) : [];
    if (options.length !== labels.length || options.some((option, index) => option.trim() !== labels[index].trim())) return false;
    const filedAt = Date.parse(decision.filed_at ?? "");
    // Without a time it is left alone: closing another session's question is worse than leaving one open.
    return filedAt >= (askedAt ?? 0) - FILED_SLACK_MS && filedAt <= endedAt + FILED_SLACK_MS;
  });
}

const activeDecisions = async (call, project) => {
  const listed = data(await call(["decision", "list", "--status", "active", "--project", project, "--limit", "500"]));
  if (!Array.isArray(listed?.decisions)) throw new Error("caco decision list returned no list");
  return listed.decisions;
};

const OPEN = new Set(["", "active", "pending"]);
const isOpen = (status) => OPEN.has(String(status ?? "").trim().toLowerCase());

/** One try at ending decision `id` with the question's result. */
async function endDecision(call, id, result, choiceCount) {
  const answered = result?.status === "freeform" && typeof result.text === "string" && result.text.trim();
  const picked = ["selected", "action"].includes(result?.status) && Number.isInteger(result.index) && result.index < choiceCount;
  let ended;
  try {
    if (answered) {
      // In one word: an answer may begin with a dash, which caco would read as an option.
      ended = data(await call(["decision", "resolve", "--id", id, `--freeform-text=${answered}`]));
    } else if (picked) {
      ended = data(await call(["decision", "resolve", "--id", id, "--selected-index", String(result.index)]));
    } else {
      ended = data(await call(["decision", "discard", "--id", id]));
    }
  } catch (error) {
    const message = error?.message || String(error);
    // Older caco releases have no decision discard. Never invent an answer to
    // clear the operator queue; leave it for the operator and say so once.
    if (!answered && !picked && /unknown subcommand '?discard|unrecognized subcommand '?discard|\b40[45]\b|method not allowed/i.test(message)) {
      return { done: true, reason: "this caco has no `decision discard`; the withdrawn Cacophony decision stays pending until the operator clears it" };
    }
    return { done: false, reason: message };
  }
  if (ended?.resolved === true || ended?.discarded === true) return { done: true };
  // It ended nothing. Only a decision that has already ended is done: older daemons say neither
  // that nor when their store failed, so it is read.
  if (!isOpen(ended?.status)) return { done: true };
  try {
    const decision = data(await call(["decision", "show", "--id", id]));
    if (decision?.found === false) return { done: false, missing: true, reason: "Cacophony finds no such decision" };
    if (!isOpen(decision?.status)) return { done: true };
  } catch (error) {
    return { done: false, reason: error?.message || String(error) };
  }
  return { done: false, reason: ended?.error || "Cacophony did not end it, and it is still open there" };
}

/**
 * One try at ending in Cacophony what a question that ended here left open there. `{ done: true }`
 * once Cacophony says it has ended; else `{ done: false, reason }`, to be tried again after
 * {@link settleRetryDelay}. `missing`: Cacophony was read and has no such decision.
 * `ended`: `{ asyncId, question, labels, askedAt, endedAt, decisionId?, result }`; without a
 * decision id (its filing failed or was cut short), the active decisions are searched for it.
 */
export async function settleDecision(call, { agentId, project }, ended) {
  let ids = ended.decisionId ? [ended.decisionId] : [];
  if (ids.length === 0) {
    try {
      ids = decisionsFor(await activeDecisions(call, project), { agentId, ...ended }).map((decision) => String(decision.id));
    } catch (error) {
      return { done: false, reason: error?.message || String(error) };
    }
    if (ids.length === 0) return { done: false, missing: true };
  }
  let outcome = { done: true };
  for (const id of ids) {
    const one = await endDecision(call, id, ended.result, ended.labels.length);
    if (outcome.done) outcome = one;
  }
  return outcome;
}

/** Caco's JSON through `execFileImpl`: what {@link settleDecision} calls. */
export const cacoCall = (execFileImpl, command = "caco") => (args) => execJson(execFileImpl, command, [...args, "--json"]);

// Interpret one `caco decision show` payload. Returns null while pending.
export function decisionOutcome(decision, choiceCount) {
  const status = String(decision?.status || "").trim().toLowerCase();
  if (!status || status === "active" || status === "pending") return null;
  if (status === "resolved") {
    const resolution = decision.resolution || {};
    const text = resolution.freeform_text ?? resolution.freeformText;
    if (typeof text === "string" && text.trim()) return { status: "freeform", text: text.trim(), source: "cacophony" };
    const index = resolution.selected_index ?? resolution.selectedIndex;
    if (Number.isInteger(index) && index >= 0 && index < choiceCount) {
      return { status: "selected", index, label: resolution.selected_label ?? resolution.selectedLabel, source: "cacophony" };
    }
    return { status: "cancelled", reason: "cacophony-resolved-without-answer", source: "cacophony" };
  }
  if (TERMINAL_CANCELLED.has(status)) return { status: "cancelled", reason: status === "discarded" ? "discarded" : `cacophony-${status}`, source: "cacophony" };
  return null;
}

export function createCacophonyDecisionBridge({
  env = process.env,
  persisted = {},
  syncPersisted = {},
  scope,
  execFileImpl = execFile,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = Date.now,
} = {}) {
  const config = resolveCacophonyDecisionConfig(env, persisted, syncPersisted, scope);
  const handles = new Map(); // decision id -> handle
  let timer = null;
  let polling = false;
  let stopped = false;
  // A failing `decision list` is retried after this long (doubling up to the fallback); 0: it works.
  let listBackoffMs = 0;
  let listRetryAt = 0;

  const refreshIdentity = () => {
    Object.assign(config, resolveCacophonyDecisionConfig(env, persisted, syncPersisted, scope));
    return config;
  };
  const call = (args) => cacoCall(execFileImpl, config.command)(args);

  const armPoll = () => {
    if (stopped || timer || polling) return;
    const live = [...handles.values()].filter((handle) => !handle.stopped);
    if (!live.length) return;
    // The newest question decides: a fresh one is read often even beside old ones.
    const age = Math.min(...live.map((handle) => now() - (handle.trackedAt ?? now())));
    let delay = decisionPollDelay(age, config);
    if (listBackoffMs > 0) delay = Math.max(delay, Math.min(listBackoffMs, listRetryAt - now()));
    timer = setTimer(poll, Math.max(config.pollMs, delay));
    timer?.unref?.();
  };

  const deliver = (handle, outcome) => {
    if (!outcome || handle.stopped) return;
    // Ended there: nothing is left to settle.
    handle.ended = true;
    handle.stopped = true;
    handles.delete(handle.decisionId);
    try { handle.onResolution?.(outcome); } catch {}
  };

  const showOne = async (handle) => {
    handle.shownAt = now();
    const decision = data(await call(["decision", "show", "--id", handle.decisionId]));
    if (decision?.found === false) {
      handle.missing = (handle.missing ?? 0) + 1;
      if (handle.missing >= DECISION_MISSING_LIMIT) {
        // Never invent an answer: stop reading it, and say so.
        handle.stopped = true;
        handles.delete(handle.decisionId);
        handle.warn?.(`Cacophony decision ${handle.decisionId} is not visible from this node; no longer following it there`);
      }
      return "missing";
    }
    handle.missing = 0;
    const outcome = decisionOutcome(decision, handle.choiceCount);
    if (outcome) deliver(handle, outcome);
    return outcome ? "terminal" : "active";
  };

  // A decision read on its own: at once when the list just lost it (its answer), else at most
  // once per fallback period.
  const dueForShow = (handle) => handle.shownAt === undefined || now() - handle.shownAt >= DECISION_FALLBACK_MS;

  async function poll() {
    timer = null;
    if (stopped || polling) return;
    polling = true;
    try {
      const live = [...handles.values()].filter((handle) => !handle.stopped && !handle.settling);
      if (!live.length) return;
      // One list of the project's active decisions, matched by id: never by filer, which the
      // daemon may store under another form of this agent's id than the one it was given.
      let active = null;
      if (listBackoffMs === 0 || now() >= listRetryAt) {
        try {
          active = new Set((await activeDecisions(call, config.project)).map((decision) => String(decision?.id || "")));
          listBackoffMs = 0;
        } catch (error) {
          listBackoffMs = Math.min(DECISION_FALLBACK_MS, Math.max(config.maxPollMs, listBackoffMs * 2));
          listRetryAt = now() + listBackoffMs;
          live[0]?.warn?.(`caco decision list failed (retrying in ${Math.round(listBackoffMs / 1000)}s): ${error?.message || String(error)}`);
        }
      }
      for (const handle of live) {
        if (handle.stopped || handle.settling) continue;
        if (active?.has(handle.decisionId)) {
          handle.unlisted = false;
          continue;
        }
        // Gone from a good list: most likely answered, so read it now; a decision the list
        // keeps leaving out while it is still active, or any decision while the list fails,
        // is read at the fallback pace only.
        const listedAway = active !== null && !handle.unlisted;
        if (!listedAway && !dueForShow(handle)) continue;
        try {
          const state = await showOne(handle);
          handle.unlisted = active !== null && state === "active";
        } catch (error) { handle.warn?.(error?.message || String(error)); }
      }
    } finally {
      polling = false;
      armPoll();
    }
  }

  const retries = new Set(); // timers of settles that will be tried again
  const later = (run, delay) => {
    if (stopped) return;
    const again = { timer: null };
    again.timer = setTimer(() => { retries.delete(again); void run(); }, delay);
    again.timer?.unref?.();
    retries.add(again);
  };

  /** End `ended` in Cacophony, however many tries it takes; resolves after the first. */
  const settleUntilDone = async (ended, { warn, onDone, tries = 0, missing = 0 } = {}) => {
    const outcome = await settleDecision(call, config, ended);
    const misses = outcome.missing ? missing + 1 : 0;
    const gone = misses >= SETTLE_MISSING_TRIES;
    if (outcome.reason && (!outcome.missing || gone)) {
      const name = `Cacophony decision ${ended.decisionId ?? `of question ${ended.asyncId}`}`;
      warn?.(outcome.done ? outcome.reason : `${name} is not settled yet${gone ? "" : "; trying again until it is"}: ${outcome.reason}`);
    }
    if (outcome.done || gone) { onDone?.(); return; }
    later(() => settleUntilDone(ended, { warn, onDone, tries: tries + 1, missing: misses }), settleRetryDelay(tries + 1));
  };

  const settle = async (handle, result) => {
    handle.localResult = result;
    if (handle.filing || handle.ended || handle.settling || result?.source === "cacophony") return;
    handle.settling = true;
    handle.stopped = true;
    if (handle.decisionId) handles.delete(handle.decisionId);
    await settleUntilDone(
      { asyncId: handle.asyncId, question: handle.question, labels: handle.labels, askedAt: handle.askedAt, endedAt: now(), decisionId: handle.decisionId ?? undefined, result },
      { warn: handle.warnSettle, onDone: () => { handle.ended = true; } },
    );
  };

  const track = (handle) => {
    handle.trackedAt = now();
    handles.set(handle.decisionId, handle);
    if (handle.localResult) void settle(handle, handle.localResult);
    else armPoll();
  };

  const newHandle = ({ asyncId, question = "", choices, askedAt, onResolution, onWarning, onUnsettled = onWarning }) => {
    const labels = shownLabels(choices);
    return {
      asyncId, question, labels, askedAt: askedAt ?? now(), choiceCount: labels.length, decisionId: null, onResolution,
      filing: false, stopped: false, ended: false, settling: false, localResult: null,
      // An answer Cacophony has not taken is said once, whatever was said before it.
      warn: once(onWarning), warnSettle: once(onUnsettled),
    };
  };

  const surface = (handle) => ({
    handle,
    settleLocal: (result) => settle(handle, result),
    stop: () => { handle.stopped = true; handle.ended = true; if (handle.decisionId) handles.delete(handle.decisionId); },
  });

  return {
    config,
    get pendingCount() { return [...handles.values()].filter((handle) => !handle.stopped).length; },
    // File a new decision for one async choice. Returns a handle immediately;
    // filing completes in the background and reports its ID via onDecisionId.
    // `mayBeFiled`: the question is from before a restart and its decision's id was not kept,
    // so it is looked for first: a second one would stay open for good.
    // `onUnsettled`: told once when an answer did not end the decision at the first try.
    start({ asyncId, question, context, choices, recommendIndex = 0, askedAt, mayBeFiled = false, onDecisionId, onResolution, onWarning, onUnsettled }) {
      refreshIdentity();
      if (!config.enabled || stopped) return null;
      const mirrored = choices.filter((choice) => !choice.appended);
      if (mirrored.length < 1) return null;
      const handle = newHandle({ asyncId, question, choices, askedAt, onResolution, onWarning, onUnsettled });
      const args = ["decision", "file", "--project", config.project, "--question", question, "--filer", config.agentId];
      for (const choice of mirrored) args.push("--option", choice.headline || choice.label);
      const recommended = mirrored[recommendIndex] || null;
      if (recommended) args.push("--recommend", recommended.headline || recommended.label);
      args.push("--context", decisionContext({ context, choices: mirrored, asyncId }));
      // Pi delivers answers to the agent itself; suppress the daemon's
      // duplicate resolve→filer direct-message wake where supported.
      if (!config.notifyFiler) args.push("--notify-filer", "false");
      const file = async () => {
        if (mayBeFiled) {
          const filed = decisionsFor(await activeDecisions(call, config.project), { agentId: config.agentId, ...handle, endedAt: now() })[0];
          if (filed) return filed.id;
        }
        const response = data(await call(args));
        return response?.decision_id || response?.decisionId;
      };
      handle.filing = true;
      void file().then((id) => {
        if (!id) throw new Error("caco decision file returned no decision_id");
        handle.filing = false;
        handle.decisionId = String(id);
        try { onDecisionId?.(handle.decisionId); } catch {}
        track(handle);
      }).catch((error) => {
        handle.filing = false;
        handle.warn(error?.message || String(error));
        // Cacophony may have filed it all the same: an answer given meanwhile looks for it.
        if (handle.localResult) void settle(handle, handle.localResult);
      });
      return surface(handle);
    },
    // Re-attach a decision filed before a Pi reload/restart.
    attach({ decisionId, asyncId, question, choices, askedAt, onResolution, onWarning, onUnsettled }) {
      refreshIdentity();
      if (!config.enabled || stopped || !decisionId) return null;
      const handle = newHandle({ asyncId, question, choices, askedAt, onResolution, onWarning, onUnsettled });
      handle.decisionId = String(decisionId);
      track(handle);
      return surface(handle);
    },
    // After a restart: end in Cacophony what ended here and is still open there. `questions`:
    // [{ asyncId, question, choices, askedAt, endedAt, decisionId, result }]. One list finds
    // them, so the usual case, that none is left, costs one call. `onUnsettled`: as for start.
    async settleEnded(questions, { onUnsettled } = {}) {
      const ended = questions.filter((question) => question.result && question.result.source !== "cacophony");
      if (ended.length === 0) return;
      refreshIdentity();
      if (!config.enabled) return;
      const unread = once(onUnsettled);
      const look = async (tries) => {
        if (stopped) return;
        let active;
        try { active = await activeDecisions(call, config.project); }
        catch (error) {
          unread(`caco decision list failed; ended questions are settled there once it works: ${error?.message || String(error)}`);
          later(() => look(tries + 1), settleRetryDelay(tries));
          return;
        }
        for (const { choices, ...question } of ended) {
          const labels = shownLabels(choices);
          const left = active.filter((decision) => question.decisionId && String(decision?.id) === String(question.decisionId));
          for (const decision of left.length > 0 ? left : decisionsFor(active, { agentId: config.agentId, ...question, labels })) {
            await settleUntilDone({ ...question, labels, decisionId: String(decision.id) }, { warn: once(onUnsettled) });
          }
        }
      };
      await look(1);
    },
    pollNow: () => poll(),
    // Stop polling without settling remote decisions: a reload re-attaches
    // them, and an operator answer after quit still reaches the next session.
    // It also settles what was still being tried here.
    dispose() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
      for (const again of retries) clearTimer(again.timer);
      retries.clear();
      handles.clear();
    },
  };
}
