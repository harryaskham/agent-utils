// The fork card (bd-f65d20): /clone and /git fork with nothing after them ask how, in one form
// filled in with a plain copy, so that taking it as it stands makes what they always made. It is
// pi-daemon's card (ctx.ask, pi-daemon 1.15): whichever client the person uses draws it, and the
// command goes on with the answer.
//
// This file says what the form offers, reads its answers, and moves what goes along: a loop, a
// goal or a message that waits here is started there first and only then ended here, so that
// nothing is lost when the other session cannot take it. durable-git.js makes the fork.
import { loopOperations, LOOPS_DOC, formatInterval } from "./durable-loop.js";
import { goalOperations } from "./durable-goal.js";
import { MAX_FOCUS_CHARS } from "./fork-lane.js";

/** What a card's answer is known by, as `ctx.card.data.card`. */
export const FORK_CARD = "git.fork";
/** Most things one card offers to move, and hosts it offers to go to. */
const MAX_TAKEABLE = 40;
const MAX_NODES = 16;
const MAX_NAME = 120;
/** A message longer than this (its pictures, say) is not offered: it goes over in one frame. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** Durable's inbox of a conversation: the messages that wait for its turn to end. A plain token object. */
export const INBOX_DOC = {
  definition: { kind: "pi.inbox", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ items: [] }), checkpointWhen: (value) => value.items.length === 0 },
};
/** pi-daemon's mark on an input that no person typed (another agent's, a notice): it stays where it was sent. */
const ORIGIN_KEY = "origin";

const oneLine = (text) => String(text ?? "").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const quoted = (text) => `“${clip(oneLine(text), 60)}”`;

function scheduleLabel(number, entry) {
  if (entry.kind === "goal") return `Goal ${number}: ${quoted(entry.prompt)}`;
  if (entry.kind === "cron") return `Cron ${number}: ${entry.cron?.expression}, ${quoted(entry.prompt)}`;
  if (entry.kind === "after") return `Reminder ${number}: ${quoted(entry.prompt)}`;
  return `Loop ${number}: every ${formatInterval(entry.intervalSecs)}, ${quoted(entry.prompt)}`;
}

function messageText(content) {
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : []).map((block) => (block?.type === "text" ? block.text : `[${block?.type ?? "?"}]`)).join(" ");
}

/**
 * What this conversation has that could go along: its live loops, crons, reminders and goals, and
 * the messages the person sent that still wait for its turn to end. Each `{ id, label, kind, … }`.
 */
export async function takeableHere(ctx) {
  if (typeof ctx.harness?.snapshot !== "function") return [];
  const read = (...args) => Promise.resolve(ctx.harness.snapshot(...args, ctx.context)).catch(() => undefined);
  const [loops, inbox] = await Promise.all([read(LOOPS_DOC), read(INBOX_DOC, ctx.conversationId)]);
  const schedules = Object.entries(loops?.loops ?? {})
    .filter(([number, entry]) => /^\d+$/.test(number) && entry && entry.stopped !== true && String(entry.conversationId) === String(ctx.conversationId))
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([number, entry]) => ({ id: `${entry.kind ?? "loop"}-${number}-${entry.startedAt ?? 0}`, kind: entry.kind ?? "loop", number: Number(number), entry, label: scheduleLabel(number, entry) }));
  const messages = (Array.isArray(inbox?.items) ? inbox.items : [])
    .filter((item) => item?.mode !== "write" && item?.entry?.data?.[ORIGIN_KEY] === undefined && Buffer.byteLength(JSON.stringify(item.content ?? "")) <= MAX_MESSAGE_BYTES)
    .map((item) => ({ id: `message-${item.id}`, kind: "message", submission: item.id, mode: item.mode, content: item.content, label: `Waiting message: ${quoted(messageText(item.content))}` }));
  return [...schedules, ...messages].slice(0, MAX_TAKEABLE);
}

/**
 * The card (pi-daemon's `ctx.ask` argument). `title`: the copy's name as it stands. `repo`: the
 * directory is in a git repository, so it can have a worktree, here or on one of `nodes`.
 * `answers` and `problem`: asked again, after a fork that could not be made.
 */
export function forkCard({ title, repo = false, nodes = [], takeable = [], answers = {}, problem }) {
  const name = clip(oneLine(title), MAX_NAME);
  const where = [
    { id: "here", label: "This folder" },
    ...(repo ? [{ id: "tree", label: "A new worktree", description: "Its own branch and folder, from this commit" }] : []),
    ...(repo ? nodes.slice(0, MAX_NODES).map((node) => ({ id: `node:${node}`, label: `A worktree on ${oneLine(node)}`, description: "The repository is cloned there if need be" })) : []),
  ];
  const one = (id, options, otherwise) => (options.some((option) => option.id === answers[id]) ? answers[id] : otherwise);
  const form = [
    { id: "name", kind: "text", title: "Name", message: "The new session's name; a worktree's branch is called after it", required: true, max: MAX_NAME, defaultValue: oneLine(answers.name) || name },
    { id: "focus", kind: "text", title: "Its job", message: "What it is for, if anything: both agents are told", max: MAX_FOCUS_CHARS, ...(answers.focus ? { defaultValue: answers.focus } : {}) },
    { id: "start", kind: "boolean", title: "Start", message: "Start on that job at once", defaultValue: answers.start !== false },
  ];
  const modes = [
    { id: "work", label: "Works", description: "It may change files" },
    { id: "qa", label: "Read-only", description: "It answers questions; edits are refused" },
  ];
  form.push({ id: "mode", kind: "single-select", title: "May it edit", message: "What it may do", options: modes, defaultValue: one("mode", modes, "work") });
  if (where.length > 1) form.push({ id: "where", kind: "single-select", title: "Where", message: "Where it works", options: where, defaultValue: one("where", where, "here") });
  if (takeable.length > 0) {
    const wanted = Array.isArray(answers.take) ? answers.take : [];
    form.push({
      id: "take", kind: "multi-select", title: "Take along", message: "What moves to it, and ends here",
      options: takeable.map(({ id, label }) => ({ id, label })),
      defaultValue: takeable.map((item) => item.id).filter((id) => wanted.includes(id)),
    });
  }
  return {
    question: "Fork this conversation?",
    context: problem ? `It was not made: ${problem}` : "As it stands: a plain copy, in the same folder. This session goes on as it is.",
    form,
    submit: "Fork",
    command: "git",
    data: { card: FORK_CARD, title: name },
  };
}

/** A branch and folder name for a session's name. */
export function branchName(name) {
  const slug = oneLine(name).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").replace(/-{2,}/g, "-").slice(0, 60).replace(/^[-.]+|[-.]+$/g, "");
  return slug === "" || /\.lock$/i.test(slug) ? "fork" : slug;
}

/**
 * What a card's answers ask for: `{ title, branch, place: "here"|"tree"|"node", node?, lane?, job?,
 * take: [ids] }`. `lane` is undefined for a plain copy, of which nobody is told.
 */
export function forkPlan(answers, { title }) {
  const focus = clip(oneLine(answers?.focus), MAX_FOCUS_CHARS);
  const typed = clip(oneLine(answers?.name), MAX_NAME);
  // A name left as it was says less than the job does.
  const name = focus !== "" && (typed === "" || typed === title) ? clip(focus, 60) : typed || title;
  const where = typeof answers?.where === "string" ? answers.where : "here";
  const node = where.startsWith("node:") ? where.slice(5) : undefined;
  const mode = answers?.mode === "qa" ? "qa" : "work";
  const take = Array.isArray(answers?.take) ? answers.take.filter((id) => typeof id === "string") : [];
  const plain = where === "here" && focus === "" && mode === "work" && take.length === 0;
  return {
    title: name,
    branch: branchName(name),
    place: node !== undefined ? "node" : where === "tree" ? "tree" : "here",
    ...(node === undefined ? {} : { node }),
    ...(plain ? {} : { lane: { mode, ...(focus === "" ? {} : { focus }) } }),
    ...(focus !== "" && answers?.start !== false ? { job: focus } : {}),
    take,
  };
}

/**
 * What the fork is given once it is made, in order: `[{ label?, command?, content, confirm?, take?,
 * restore?, done? }]` (fork-session.js sends them). `chosen`: takeableHere's, those the person
 * ticked. A goal comes last: with nothing else to do, it is what starts the fork's work.
 */
export function handoverOf(ctx, chosen, { job, now = () => Date.now() } = {}) {
  const commit = (change) => ctx.harness.commit(change, ctx.context);
  const abort = async (taskId) => {
    if (taskId !== undefined && typeof ctx.harness.abortTask === "function") await Promise.resolve(ctx.harness.abortTask(Number(taskId), ctx.context)).catch(() => undefined);
  };
  const schedule = (item) => ({
    label: item.label,
    command: "loop",
    content: `/loop adopt ${JSON.stringify({
      kind: item.kind, prompt: item.entry.prompt, deliverAs: item.entry.deliverAs,
      ...(item.entry.intervalSecs === undefined ? {} : { intervalSecs: item.entry.intervalSecs }),
      ...(item.entry.cron === undefined ? {} : { cron: item.entry.cron }),
      ...(item.entry.occurrences === undefined ? {} : { occurrences: item.entry.occurrences }),
      ...(Number(item.entry.nextAt) > now() ? { nextAt: Number(item.entry.nextAt) } : {}),
    })}`,
    confirm: /^Moved here: /,
    async done() {
      for (const stopped of await loopOperations({ now }).stop(commit, item.number)) if (!stopped.shared) await abort(stopped.taskId);
    },
  });
  const goal = (item) => ({
    label: item.label,
    command: "goal",
    content: `/goal adopt ${JSON.stringify({ goal: item.entry.prompt, maxNudges: item.entry.maxNudges })}`,
    confirm: /^Moved here: /,
    async done() {
      const ended = await goalOperations({ now }).end(commit, ctx.conversationId, item.number);
      for (const taskId of ended.idle) await abort(taskId);
    },
  });
  const message = (item) => ({
    label: item.label,
    content: item.content,
    // Taken back here first: one this session has begun on stays its own.
    take: async () => (await ctx.harness.abortSubmission(item.submission, ctx.context, ctx.conversationId)) === "aborted",
    async restore() {
      const conversation = await ctx.harness.conversation(ctx.conversationId, ctx.context);
      await conversation.submit({ type: "input", content: item.content, whenBusy: item.mode, requestId: `pi-git.kept:${item.submission}` }, ctx.context);
    },
  });
  const of = (test, make) => chosen.filter((item) => test(item.kind)).map(make);
  return [
    ...of((kind) => kind !== "goal" && kind !== "message", schedule),
    ...(job === undefined ? [] : [{ content: job }]),
    ...of((kind) => kind === "message", message),
    ...of((kind) => kind === "goal", goal),
  ];
}
