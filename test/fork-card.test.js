// The fork card (bd-f65d20): /git fork alone asks how, in one form filled in with a plain copy;
// its answer makes the fork, and what goes along starts there before it ends here. The card itself
// is pi-daemon's (ctx.ask): tested there, and the whole way through a real host in the pull request.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import gitClient from "../extensions/durable/git-client.js";
import { INBOX_DOC, branchName, forkCard, forkPlan, handoverOf, takeableHere } from "../extensions/lib/fork-card.js";
import { createGitCommands, createGitRefresher } from "../extensions/lib/durable-git.js";
import { createGoalCommands } from "../extensions/lib/durable-goal.js";
import { LOOPS_DOC, createLoopCommands } from "../extensions/lib/durable-loop.js";
import { forkRoleNote, normalizeLane, originalNotice } from "../extensions/lib/fork-lane.js";
import { handOver } from "../extensions/lib/fork-session.js";

const schedules = {
  last: 5,
  loops: {
    1: { taskId: "11", prompt: "check CI\nand say", intervalSecs: 600, deliverAs: "followUp", startedAt: 1, conversationId: 1 },
    2: { taskId: "12", kind: "goal", prompt: "ship it", maxNudges: 7, nudges: 3, startedAt: 2, conversationId: 1 },
    3: { taskId: "13", kind: "cron", prompt: "standup", cron: { expression: "0 9 * * *", timeZone: "UTC" }, occurrences: 2, deliverAs: "steer", startedAt: 3, nextAt: 9e12, conversationId: 1 },
    4: { taskId: "14", prompt: "stopped", intervalSecs: 60, stopped: true, startedAt: 4, conversationId: 1 },
    5: { taskId: "15", prompt: "another chat's", intervalSecs: 60, startedAt: 5, conversationId: 9 },
  },
};
const inbox = {
  items: [
    { id: 21, mode: "followUp", content: "also rename it" },
    { id: 22, mode: "steer", content: "from an agent", entry: { kind: "pi.user", data: { origin: { kind: "agent" } } } },
    { id: 23, mode: "write", entry: {} },
  ],
};

/** A module command's context over plain documents: enough of Durable for the registry and the inbox. */
function session({ loops = { last: 0, loops: {} }, waiting = { items: [] }, cwd = "/w", placed = new Set() } = {}) {
  const docs = { loops: structuredClone(loops), inbox: structuredClone(waiting) };
  const seen = { notices: [], cards: [], kept: [], aborted: [], submitted: [], state: new Map(), tasks: 100 };
  const pick = (token) => (token.definition.kind === LOOPS_DOC.definition.kind ? docs.loops : token.definition.kind === INBOX_DOC.definition.kind ? docs.inbox : undefined);
  const ctx = {
    sessionId: "s", conversationId: 1, cwd, context: {},
    notify: (text) => seen.notices.push(text),
    keep: (keep) => seen.kept.push(keep),
    ask: async (card) => (seen.cards.push(card), { id: "7" }),
    getSessionMetadata: async () => ({ name: "Parser work" }),
    state: { get: async (key) => seen.state.get(key), set: async (key, value) => void seen.state.set(key, value) },
    env: { get: async () => ({}) },
    harness: {
      snapshot: async (token) => pick(token),
      commit: async (change) => change({ doc: async (token) => pick(token), createTask: async () => (seen.tasks += 1) }),
      abortTask: async (id) => void seen.aborted.push(id),
      abortSubmission: async (id) => {
        if (placed.has(id)) return "already_placed";
        docs.inbox.items = docs.inbox.items.filter((item) => item.id !== id);
        return "aborted";
      },
      conversation: async () => ({ submit: async (submission) => (seen.submitted.push(submission), { status: async () => ({ status: "done" }) }) }),
    },
  };
  return { ctx, docs, seen };
}

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
async function repository(t) {
  const dir = await mkdtemp(join(tmpdir(), "fork-card-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  execFileSync("git", ["init", "-qb", "main", root]);
  git(root, "commit", "-q", "--allow-empty", "-m", "one");
  return { dir, root };
}

test("what could go along: this conversation's live schedules and goals, and the person's own waiting messages", async () => {
  const { ctx } = session({ loops: schedules, waiting: inbox });
  assert.deepEqual((await takeableHere(ctx)).map((item) => item.label), [
    "Loop 1: every 10m, “check CI and say”",
    "Goal 2: “ship it”",
    "Cron 3: 0 9 * * *, “standup”",
    "Waiting message: “also rename it”",
  ]);
  assert.deepEqual(await takeableHere({ harness: {} }), []);
});

test("the card is filled in with a plain copy; without a repository or anything to take it has no such field", () => {
  const plain = forkCard({ title: "Parser work (fork)" });
  assert.deepEqual(plain.form.map((field) => field.id), ["name", "focus", "start", "mode"]);
  assert.deepEqual(forkPlan(Object.fromEntries(plain.form.map((field) => [field.id, field.defaultValue])), plain.data), { title: "Parser work (fork)", branch: "Parser-work-fork", place: "here", take: [] });
  const full = forkCard({ title: "x", repo: true, nodes: ["helsinki"], takeable: [{ id: "loop-1-1", label: "Loop 1" }] });
  assert.deepEqual(full.form.find((field) => field.id === "where").options.map((option) => option.id), ["here", "tree", "node:helsinki"]);
  assert.deepEqual(full.form.find((field) => field.id === "take").defaultValue, [], "nothing moves unless ticked");
  // Asked again after a fork that could not be made: as it was filled in, with why.
  const again = forkCard({ title: "x", repo: true, answers: { name: "docs", focus: "the docs", mode: "qa", where: "node:gone", start: false }, problem: "no such host" });
  assert.match(again.context, /no such host/);
  assert.deepEqual(again.form.map((field) => field.defaultValue), ["docs", "the docs", false, "qa", "here"]);
});

test("the answers: a job names the fork and starts it, and anything but a plain copy is told to both", () => {
  const title = "Parser work (fork)";
  assert.deepEqual(forkPlan({ name: title, focus: "fix the lexer", mode: "work", where: "tree", start: true, take: [] }, { title }), { title: "fix the lexer", branch: "fix-the-lexer", place: "tree", lane: { mode: "work", focus: "fix the lexer" }, job: "fix the lexer", take: [] });
  const quiet = forkPlan({ name: "Docs", focus: "write docs", mode: "qa", where: "node:helsinki", start: false }, { title });
  assert.deepEqual([quiet.title, quiet.node, quiet.lane, quiet.job], ["Docs", "helsinki", { mode: "qa", focus: "write docs" }, undefined]);
  assert.deepEqual(forkPlan({ name: title, take: ["goal-2-2"] }, { title }).lane, { mode: "work" }, "both are told of what moved");
  for (const [name, branch] of [["Fix: the lexer!", "Fix-the-lexer"], ["../..", "fork"], ["é ü", "e-u"], ["a.lock", "fork"], ["日本", "fork"]]) assert.equal(branchName(name), branch, name);
  const lane = normalizeLane({ mode: "work", moved: ["Loop 1: every 10m, “check CI”"], from: { title: "Parser work" } });
  assert.match(forkRoleNote(lane), /Moved here from the original, where they no longer run: Loop 1/);
  assert.match(originalNotice(lane), /Moved to it, so no longer yours: Loop 1/);
});

/** A fork's session as handOver talks to it: its commands run on `there`. */
function clientOf(there, { commands = ["loop", "goal"], refuse } = {}) {
  const loop = createLoopCommands({ task: {} });
  const goal = createGoalCommands({ task: {} });
  const calls = [];
  return {
    calls,
    async call(method, params) {
      if (method === "session.commands") return { items: commands.map((name) => ({ name, kind: "extension" })) };
      calls.push(params.content);
      if (refuse?.test(params.content)) throw new Error("the connection closed");
      const command = /^\/(loop|goal) ([\s\S]*)$/.exec(String(params.content));
      if (command === null) return { submissionId: 1 };
      there.seen.notices.length = 0;
      await { loop: loop.loop, goal: goal.goal }[command[1]].run(command[2], there.ctx);
      return { command: command[1], status: "done", notices: [...there.seen.notices] };
    },
  };
}

test("what goes along starts there, then ends here; goals last, and the job before the messages", async () => {
  const here = session({ loops: schedules, waiting: inbox });
  const there = session();
  const client = clientOf(there);
  const outcomes = await handOver(client, "fork", handoverOf(here.ctx, await takeableHere(here.ctx), { job: "fix it", now: () => 1_000 }), { at: 1 });
  assert.deepEqual(outcomes.map((outcome) => outcome.moved), [true, true, true, true, true]);
  assert.deepEqual(client.calls.map((content) => String(content).split(" ")[0]), ["/loop", "/loop", "fix", "also", "/goal"]);
  const [loop, cron, goal] = Object.values(there.docs.loops.loops);
  assert.deepEqual([loop.prompt, loop.intervalSecs], ["check CI\nand say", 600], "its line breaks too");
  assert.deepEqual([cron.kind, cron.occurrences, cron.deliverAs], ["cron", 2, "steer"], "as often as it had left");
  assert.ok(cron.nextAt > Date.now() && cron.nextAt <= Date.now() + 86_400_000, "at the next time of its schedule");
  assert.deepEqual([goal.prompt, goal.maxNudges, goal.nudges], ["ship it", 7, 0]);
  assert.ok(there.seen.kept.every((keep) => keep === false), "these commands are no chat entries");
  const left = Object.entries(here.docs.loops.loops).filter(([, entry]) => entry.stopped !== true).map(([number]) => number);
  assert.deepEqual(left, ["5"], "only another chat's loop runs on here");
  assert.deepEqual(here.seen.aborted, [11, 13, 12]);
  assert.deepEqual(here.docs.inbox.items.map((item) => item.id), [22, 23]);
});

test("a loop and a reminder keep their next time; one whose time is not told waits an interval", async () => {
  const there = session();
  const { loop } = createLoopCommands({ task: {}, now: () => 1_000_000 });
  await loop.run(`adopt ${JSON.stringify({ kind: "after", prompt: "look again", nextAt: 5_000_000 })}`, there.ctx);
  await loop.run(`adopt ${JSON.stringify({ kind: "loop", prompt: "poll", intervalSecs: 600 })}`, there.ctx);
  assert.deepEqual([there.docs.loops.loops[1].kind, there.docs.loops.loops[1].nextAt], ["after", 5_000_000]);
  assert.match(there.seen.notices[0], /^Moved here: #1: once, in .* — "look again"/);
  assert.match(there.seen.notices[1], /^Moved here: #2: every 10m — "poll"/);
  for (const bad of ["{}", '{"prompt":"x"}', '{"kind":"cron","prompt":"x"}', "{not json}"]) {
    await loop.run(`adopt ${bad}`, there.ctx);
    assert.match(there.seen.notices.at(-1), /not a schedule of another session/, bad);
  }
});

test("what cannot go stays: no such command there, a message begun on here, a connection lost", async () => {
  const here = session({ loops: schedules, waiting: inbox, placed: new Set([21]) });
  const items = await takeableHere(here.ctx);
  const outcomes = await handOver(clientOf(session(), { commands: [] }), "fork", handoverOf(here.ctx, items), {});
  assert.deepEqual(outcomes.map((outcome) => outcome.error), ["that session has no /loop", "that session has no /loop", "this session had begun on it", "that session has no /goal"]);
  assert.deepEqual(here.docs.loops, schedules);
  // Taken back here, then not delivered: it waits here again.
  const lost = session({ waiting: inbox });
  const [outcome] = await handOver(clientOf(session(), { refuse: /rename/ }), "fork", handoverOf(lost.ctx, await takeableHere(lost.ctx)), {});
  assert.equal(outcome.error, "the connection closed");
  assert.deepEqual(lost.seen.submitted.map(({ content, whenBusy }) => [content, whenBusy]), [["also rename it", "followUp"]]);
  // An older agent-utils there reads "adopt" as an interval, and says so.
  const older = { call: async (method) => (method === "session.commands" ? { items: [{ name: "loop", kind: "extension" }] } : { notices: ['Invalid interval "adopt". Use e.g. 30s, 5m, 1h.'] }) };
  const [refused] = await handOver(older, "fork", handoverOf(here.ctx, items.slice(0, 1)), {});
  assert.match(refused.error, /Invalid interval/);
  assert.equal(here.docs.loops.loops[1].stopped, undefined);
});

test("/git fork alone asks, and its answer makes the fork: a plain copy, or a worktree of its own", async (t) => {
  const { dir, root } = await repository(t);
  const { ctx, seen } = session({ cwd: root, loops: schedules });
  const made = [];
  const { git: command } = createGitCommands(createGitRefresher(), {
    root: join(dir, "worktrees"),
    nodes: ["helsinki"],
    forkSession: async (_ctx, fork) => {
      made.push(fork);
      return { id: `fork-${made.length}`, title: fork.title, cwd: fork.path, ...(fork.lane ? { lane: { applied: "applied" } } : {}), ...(fork.handover ? { handover: fork.handover.map(({ label }) => ({ label, moved: true })) } : {}) };
    },
  });
  await command.run("fork", ctx);
  assert.deepEqual(made, [], "nothing is made until it is answered");
  const [card] = seen.cards;
  assert.equal(card.data.title, "Parser work (fork)");
  assert.deepEqual(card.form.map((field) => field.id), ["name", "focus", "start", "mode", "where", "take"]);
  assert.deepEqual(seen.kept, [false], "the chat has the command once, with what came of it");

  const answer = (answers) => command.run("", { ...ctx, card: { id: "7", answer: "", answers: { ...Object.fromEntries(card.form.map((field) => [field.id, field.defaultValue ?? ""])), ...answers }, data: card.data } });
  await answer({});
  assert.deepEqual({ ...made[0], at: 0 }, { path: root, title: "Parser work (fork)", at: 0 });
  assert.equal(seen.submitted.length, 0, "of a plain copy nobody is told");
  assert.equal(seen.state.get("forked").session.id, "fork-1");
  assert.match(seen.notices.at(-1), /^Session "Parser work \(fork\)" has this conversation, in this directory; every client lists it\.$/);

  git(root, "branch", "fix-the-lexer");
  await answer({ focus: "fix the lexer", where: "tree", take: ["loop-1-1"] });
  assert.equal(made[1].path, join(dir, "worktrees", "project", "fix-the-lexer-2"), "a branch that exists is somebody's");
  assert.equal(git(made[1].path, "branch", "--show-current"), "fix-the-lexer-2");
  assert.deepEqual(made[1].handover.map((item) => item.label ?? item.content), ["Loop 1: every 10m, “check CI and say”", "fix the lexer"]);
  assert.deepEqual(made[1].lane.moved, ["Loop 1: every 10m, “check CI and say”"]);
  assert.match(seen.submitted.at(-1).entry.model[0].content[0].text, /fix the lexer[\s\S]*Moved to it, so no longer yours: Loop 1/, "this agent is told");
  assert.match(seen.notices.at(-1), /Moved there: Loop 1/);
  assert.equal(seen.state.get("forked").branch, "fix-the-lexer-2");
});

test("a place that could not be made is asked again, as it was filled in; a NAME or an older pi-daemon asks nothing", async (t) => {
  const { dir, root } = await repository(t);
  const { ctx, seen } = session({ cwd: root });
  const made = [];
  const { git: command } = createGitCommands(createGitRefresher(), {
    root: join(dir, "worktrees"), nodes: ["helsinki"],
    peerFor: () => async () => { throw new Error("ssh: no route to host"); },
    forkSession: async (_ctx, fork) => (made.push(fork), { id: "f", title: fork.title }),
  });
  await command.run("fork --ask Docs", ctx);
  assert.equal(seen.cards[0].data.title, "Docs");
  await command.run("", { ...ctx, card: { id: "7", answers: { name: "Docs", focus: "write", mode: "work", where: "node:helsinki", start: true }, data: seen.cards[0].data } });
  assert.deepEqual(made, []);
  assert.match(seen.cards[1].context, /It was not made: .*helsinki/);
  assert.equal(seen.cards[1].form.find((field) => field.id === "where").defaultValue, "node:helsinki");

  await command.run("fork Docs", ctx);
  assert.equal(made[0].title, "Docs");
  const { ask: _ask, ...older } = ctx;
  await command.run("fork", older);
  assert.equal(made[1].title, "Parser work (fork)");
  assert.equal(seen.cards.length, 2);
  assert.ok(command.getArgumentCompletions("fork --", ctx).some((item) => item.value.startsWith("fork --ask")));
  assert.deepEqual(command.getArgumentCompletions("fork --", older), []);
  await assert.rejects(stat(join(dir, "worktrees")), "no worktree was left");
});

test("pi-client's /clone alone asks where both sides can, and copies as before otherwise", async () => {
  const setup = (items, ui = { notify() {}, showQuestion: () => true }) => {
    const commands = new Map();
    const calls = [];
    const created = [];
    gitClient({ on() {}, replaceableCommands: ["choices", "clone"], registerCommand: (name, command) => commands.set(name, command) });
    const ctx = {
      ui, sessionManager: { getSessionId: () => "s" },
      chord: { call: async (method, params) => (calls.push([method, params.content ?? params.text]), method === "session.completions" ? { items } : {}), watchDocument: async () => () => {} },
      sessions: { list: () => [{ id: "s", title: "Parser work" }], create: async (options) => void created.push(options) },
    };
    return { clone: (args) => commands.get("clone").handler(args, ctx), calls, created };
  };
  const both = setup([{ insertText: "/git fork --ask " }]);
  await both.clone("");
  assert.deepEqual(both.calls, [["session.completions", "/git fork --"], ["conversation.submit", "/git fork --ask"]]);
  assert.deepEqual(both.created, []);
  await both.clone("Docs");
  assert.deepEqual(both.created, [{ title: "Docs", carry: true, kind: "copy" }]);
  for (const old of [setup([]), setup([{ insertText: "/git fork --ask " }], { notify() {} })]) {
    await old.clone("");
    assert.deepEqual(old.created, [{ title: "Parser work (clone)", carry: true, kind: "copy" }]);
  }
});
