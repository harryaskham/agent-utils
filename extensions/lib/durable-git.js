// pi-git's daemon part (git.mjs): the git state of a pi-daemon session's working directory, read
// on the session's host after each turn, for the client part (git-client.js: the editor chips,
// later a repo sidebar). pi-daemon knows nothing of git: this is a profile module (its `observe`
// and `commands`), and the state is the module's own per-session state, the Durable document
// `pi-daemon.module-state` keyed "git", which clients watch over /chord.
//
// A refresh runs after a turn ends (agent_end), never inside a tool call: it is started and
// left to run (the observer returns at once), a newer one aborts it, it is killed after
// GIT_TIMEOUT_MS, and a repository whose git is slow is refreshed less often (backoff). It reads
// with --no-optional-locks (GIT_OPTIONAL_LOCKS=0), so it never takes the index lock the agent's
// own git may want. The result is written in one state.set (one Durable commit).
import { execFile } from "node:child_process";

import { ForkBaseConflict, describeBase, forkBaseNote, forkOnBase } from "./git-fork-base.js";
import { peerCall } from "./session-fork/core.js";
import { forkWorktreeOnNode, repoStatusOnNode } from "./session-fork/worktree.js";
import { forkSessionFor } from "./fork-session.js";
import { FORK_CARD, forkCard, forkPlan, handoverOf, takeableHere } from "./fork-card.js";
import { agentDirOf, localNodeName, readClientSettings } from "./daemon-chord.js";
import { LANE_STATE_KEY, forkRoleNote, laneSummary, normalizeLane, originalNotice, splitWords, takeLane } from "./fork-lane.js";
import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** The module's name (git.mjs), which keys its state document. */
export const GIT_MODULE = "git";
/** The state key of the session's workspace. */
export const WORKSPACE_KEY = "workspace";
/** pi-client watches this document for a session's git state. */
export { GIT_STATE_DOC } from "./git-indicator.js";
/** A refresh's git commands get this long, together. */
export const GIT_TIMEOUT_MS = 5_000;
/** A refresh slower than this backs the next automatic one off. */
export const SLOW_GIT_MS = 1_500;
export const MIN_BACKOFF_MS = 30_000;
export const MAX_BACKOFF_MS = 10 * 60_000;
/** Sessions whose refreshes are tracked at once (the oldest let go). */
export const MAX_GIT_SESSIONS = 256;
/** Most bytes read from one git command. */
const MAX_GIT_OUTPUT = 4 * 1024 * 1024;
/** Most worktrees a repository's state lists. */
export const MAX_WORKTREES = 64;

/** The environment git runs with: the session's overrides, never prompting or taking optional locks. */
export function gitEnv(overrides = {}, base = process.env) {
  const env = { ...base, ...overrides, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  // git-ssh-multiplex and the like: PI_GIT_SSH_COMMAND is git's SSH command for this host.
  if (env.PI_GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = env.PI_GIT_SSH_COMMAND;
  return env;
}

/** Run git in `cwd`: { code, stdout, stderr }, or a rejection when aborted or failing to start. */
export function runGit(args, { cwd, env, signal }) {
  return new Promise((resolvePromise, reject) => {
    execFile("git", ["--no-optional-locks", ...args], { cwd, env, signal, maxBuffer: MAX_GIT_OUTPUT, encoding: "utf8" }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
      if (error && typeof error.code !== "number") return reject(error);
      resolvePromise({ code: error ? error.code : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/** `git status --porcelain=v2 --branch`, summarised. */
export function parseStatus(text) {
  const status = { branch: "", detached: false, oid: "", upstream: "", ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 };
  for (const line of String(text).split("\n")) {
    if (line.startsWith("# branch.oid ")) status.oid = line.slice(13).trim() === "(initial)" ? "" : line.slice(13).trim();
    else if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim();
      status.detached = head === "(detached)";
      status.branch = status.detached ? "" : head;
    } else if (line.startsWith("# branch.upstream ")) status.upstream = line.slice(18).trim();
    else if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+) -(\d+)/.exec(line);
      if (match) {
        status.ahead = Number(match[1]);
        status.behind = Number(match[2]);
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      if (xy[0] !== ".") status.staged += 1;
      if (xy[1] !== ".") status.unstaged += 1;
    } else if (line.startsWith("u ")) status.conflicts += 1;
    else if (line.startsWith("? ")) status.untracked += 1;
  }
  return status;
}

/** `git diff --numstat`: lines added and removed (binary files count none). */
export function parseNumstat(text) {
  let additions = 0;
  let deletions = 0;
  for (const line of String(text).split("\n")) {
    const [added, removed] = line.split("\t");
    if (/^\d+$/.test(added ?? "")) additions += Number(added);
    if (/^\d+$/.test(removed ?? "")) deletions += Number(removed);
  }
  return { additions, deletions };
}

/**
 * The git state of `cwd`: `{ repo: false }` outside a repository, else its root, the main
 * worktree's root (`worktree` when this is a linked worktree), the branch (or detached HEAD's
 * commit), upstream and ahead/behind, and counts of staged, unstaged, untracked and conflicted
 * files and of lines added and removed against HEAD.
 */
export async function readWorkspace(cwd, { env, signal, run = runGit } = {}) {
  const options = { cwd, env, signal };
  const paths = await run(["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], options);
  if (paths.code !== 0) return { repo: false };
  const [top, gitDir, commonDir] = paths.stdout.split("\n").map((line) => line.trim());
  if (!top) return { repo: false };
  const absolute = (path) => (isAbsolute(path) ? path : resolve(cwd, path));
  const linked = Boolean(gitDir && commonDir) && absolute(gitDir) !== absolute(commonDir);
  const common = commonDir ? absolute(commonDir) : join(top, ".git");
  const mainRoot = basename(common) === ".git" ? dirname(common) : top;
  const status = await run(["status", "--porcelain=v2", "--branch"], options);
  if (status.code !== 0) throw new Error("git status failed");
  const parsed = parseStatus(status.stdout);
  const diff = parsed.oid ? await run(["diff", "--numstat", "HEAD", "--"], options) : { code: 0, stdout: "" };
  // The repository's worktrees (its main one first): /repo's sessions are those in any of them.
  const trees = await run(["worktree", "list", "--porcelain"], options);
  const worktrees = trees.code === 0 ? parseWorktrees(trees.stdout).map((tree) => tree.path).filter(Boolean).slice(0, MAX_WORKTREES) : [];
  return {
    repo: true,
    root: top,
    mainRoot,
    worktree: linked,
    project: basename(mainRoot),
    worktrees,
    ...parsed,
    ...(diff.code === 0 ? parseNumstat(diff.stdout) : { additions: 0, deletions: 0 }),
  };
}

/**
 * Refreshes sessions' git state into their module state. `refresh` resolves with the new state,
 * or undefined when it was skipped (backing off), superseded by a newer refresh, or failed (the
 * last good state stays, with `failedAt` and `error`).
 */
export function createGitRefresher({ run = runGit, now = () => Date.now(), timeoutMs = GIT_TIMEOUT_MS, slowMs = SLOW_GIT_MS, maxSessions = MAX_GIT_SESSIONS } = {}) {
  const sessions = new Map();
  const entryOf = (sessionId) => {
    let entry = sessions.get(sessionId);
    if (entry) sessions.delete(sessionId);
    else entry = { controller: undefined, backoffUntil: 0, failures: 0 };
    sessions.set(sessionId, entry);
    while (sessions.size > maxSessions) {
      const [oldest, gone] = sessions.entries().next().value;
      sessions.delete(oldest);
      gone.controller?.abort(new Error("superseded"));
    }
    return entry;
  };

  async function refresh(sessionId, { cwd, env, state }, { force = false } = {}) {
    if (!sessionId || !cwd || typeof state?.set !== "function") return undefined;
    const entry = entryOf(sessionId);
    if (!force && entry.backoffUntil > now()) return undefined;
    entry.controller?.abort(new Error("superseded"));
    const controller = new AbortController();
    entry.controller = controller;
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    timer.unref?.();
    const started = now();
    try {
      await stat(cwd);
      const overrides = typeof env?.get === "function" ? await env.get().catch(() => ({})) : {};
      const workspace = await readWorkspace(cwd, { env: gitEnv(overrides), signal: controller.signal, run });
      if (controller.signal.aborted) throw controller.signal.reason;
      const tookMs = now() - started;
      entry.failures = 0;
      entry.backoffUntil = tookMs > slowMs ? now() + Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, tookMs * 20)) : 0;
      const value = { ...workspace, cwd, at: now(), tookMs };
      await state.set(WORKSPACE_KEY, value);
      return value;
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason : error;
      if (reason?.message === "superseded") return undefined;
      entry.failures += 1;
      entry.backoffUntil = now() + Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** (entry.failures - 1));
      const previous = await Promise.resolve(state.get?.(WORKSPACE_KEY)).catch(() => undefined);
      const failed = reason?.message === "timeout" ? "timeout" : reason?.code === "ENOENT" ? "missing" : "error";
      await Promise.resolve(state.set(WORKSPACE_KEY, { ...(previous && typeof previous === "object" ? previous : {}), cwd, failedAt: now(), error: failed })).catch(() => {});
      return undefined;
    } finally {
      clearTimeout(timer);
      if (entry.controller === controller) entry.controller = undefined;
    }
  }

  return {
    refresh,
    /** Abort every refresh in flight. */
    stop() {
      for (const entry of sessions.values()) entry.controller?.abort(new Error("superseded"));
      sessions.clear();
    },
  };
}

/** The module's observer: after each turn, the session's git state, refreshed in the background. */
export function createGitObserver(refresher, { run = runGit, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const tracking = new Map();
  return (event, info) => {
    if (event?.type !== "agent_end") return;
    void refresher.refresh(info?.sessionId, info ?? {}).catch(() => {});
    // The repositories git_track follows, each bounded; a newer turn's refresh supersedes this one.
    if (!info?.sessionId) return;
    tracking.get(info.sessionId)?.abort(new Error("superseded"));
    const controller = new AbortController();
    tracking.set(info.sessionId, controller);
    void refreshTracked(info, { run, timeoutMs, signal: controller.signal })
      .catch(() => {})
      .finally(() => {
        if (tracking.get(info.sessionId) === controller) tracking.delete(info.sessionId);
      });
  };
}

/**
 * The repositories a session follows besides its own directory (git_track): a Durable session
 * document the tool commits to, which the observer reads after each turn (pi-daemon's
 * ctx.snapshot). A plain token object, as Durable's defineDoc returns.
 */
export const TRACKED_DOC = {
  // checkpointWhen: pi-durable 1.4 requires a base policy (earlier versions ignore it); changes stay deltas.
  definition: { kind: "agent-utils.git-tracked", version: 1, scope: "session", initial: () => ({ paths: [] }), checkpointWhen: () => false },
};
/** The module state key of the followed repositories' states. */
export const TRACKED_KEY = "tracked";
/** Most repositories one session follows. */
export const MAX_TRACKED = 8;

/** Read the followed repositories' states into module state (`tracked`); nothing when none are followed. */
export async function refreshTracked(info, { run = runGit, timeoutMs = GIT_TIMEOUT_MS, signal, now = () => Date.now() } = {}) {
  if (typeof info?.snapshot !== "function" || typeof info?.state?.set !== "function") return undefined;
  const doc = await Promise.resolve(info.snapshot(TRACKED_DOC)).catch(() => undefined);
  const paths = Array.isArray(doc?.paths) ? doc.paths.filter((path) => typeof path === "string").slice(0, MAX_TRACKED) : [];
  if (paths.length === 0) {
    const previous = await Promise.resolve(info.state.get?.(TRACKED_KEY)).catch(() => undefined);
    if (Array.isArray(previous) && previous.length > 0) await info.state.set(TRACKED_KEY, []);
    return [];
  }
  const overrides = typeof info.env?.get === "function" ? await info.env.get().catch(() => ({})) : {};
  const tracked = [];
  for (const path of paths) {
    if (signal?.aborted) return undefined;
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    timer.unref?.();
    try {
      await stat(path);
      tracked.push({ path, ...(await readWorkspace(path, { env: gitEnv(overrides), signal: controller.signal, run })), at: now() });
    } catch (error) {
      tracked.push({ path, repo: false, error: controller.signal.aborted ? "timeout" : error?.code === "ENOENT" ? "missing" : "error", at: now() });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
  if (signal?.aborted) return undefined;
  await info.state.set(TRACKED_KEY, tracked);
  return tracked;
}

/**
 * git_track: the agent follows another repository in its session (as when it works in one beside
 * the session's directory); its branch and changes show beside the session's own (the sidebar),
 * refreshed after each turn. No tool is wrapped to guess which repository the agent touched.
 */
export function createGitTrackTool({ run = runGit, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const text = (value, isError = false) => {
    const output = [{ type: "text", text: value }];
    // `output` for pi-durable 1.2 and later, `content` for earlier hosts.
    return { output, content: output, ...(isError ? { isError: true } : {}) };
  };
  return {
    name: "git_track",
    label: "Git track",
    description:
      "Follow another git repository in this session: its branch and changes show beside the session's own and refresh after each turn. path: a directory in the repository (absolute, or relative to the session's directory); stop: true to stop following it. Without a path, lists the repositories followed.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "A directory in the repository" },
        stop: { type: "boolean", description: "Stop following it" },
      },
    },
    replay: "safe",
    async execute(args, api, context) {
      const commit = (change) => api.commit(change, context);
      const path = typeof args?.path === "string" ? args.path.trim() : "";
      if (path === "") {
        const paths = await commit(async (tx) => [...((await tx.doc(TRACKED_DOC)).paths ?? [])]);
        return text(paths.length ? `Following: ${paths.join(", ")}` : "No other repository is followed.");
      }
      const resolved = await Promise.resolve(api.env?.absolutePath?.(path, context)).catch(() => undefined);
      const absolute = resolved?.ok ? resolved.value : path;
      if (!isAbsolute(absolute)) return text("git_track: give an absolute path, or one relative to the session's directory.", true);
      const top = await run(["rev-parse", "--show-toplevel"], { cwd: absolute, env: gitEnv(), signal: AbortSignal.timeout(timeoutMs) }).catch(() => ({ code: 1, stdout: "" }));
      const root = top.code === 0 ? top.stdout.trim() : "";
      if (!root) return text(`git_track: ${absolute} is not in a git repository.`, true);
      const stop = args?.stop === true;
      await commit(async (tx) => {
        const doc = await tx.doc(TRACKED_DOC);
        doc.paths = (doc.paths ?? []).filter((followed) => followed !== root);
        if (!stop) doc.paths.push(root);
        if (doc.paths.length > MAX_TRACKED) doc.paths.splice(0, doc.paths.length - MAX_TRACKED);
      });
      if (stop) return text(`No longer following ${root}.`);
      const workspace = await readWorkspace(root, { env: gitEnv(), signal: AbortSignal.timeout(timeoutMs), run }).catch(() => undefined);
      return text(`Following ${root}: ${workspace ? workspaceSummary(workspace) : "its state shows after this turn"}.`);
    },
  };
}

/** One line for a workspace state. */
export function workspaceSummary(workspace) {
  if (!workspace || workspace.repo === false) return "Not a git repository.";
  const head = workspace.branch || (workspace.oid ? `detached at ${workspace.oid.slice(0, 8)}` : "no commits yet");
  const parts = [head];
  if (workspace.upstream) parts.push(`${workspace.upstream} ↑${workspace.ahead} ↓${workspace.behind}`);
  const changed = [
    workspace.staged ? `${workspace.staged} staged` : "",
    workspace.unstaged ? `${workspace.unstaged} modified` : "",
    workspace.untracked ? `${workspace.untracked} untracked` : "",
    workspace.conflicts ? `${workspace.conflicts} conflicted` : "",
  ].filter(Boolean);
  parts.push(changed.length ? `${changed.join(", ")} (+${workspace.additions} −${workspace.deletions})` : "clean");
  if (workspace.worktree) parts.push(`worktree of ${workspace.mainRoot}`);
  return parts.join(" · ");
}

/** A repository's state as a sidebar panel's lines: branch and project, upstream, changes, worktree. */
export function workspacePanel(workspace) {
  if (!workspace || workspace.repo === false) return undefined;
  const head = workspace.branch || (workspace.oid ? `detached ${workspace.oid.slice(0, 8)}` : "no commits");
  const lines = [`⎇ ${head}  ${workspace.project ?? ""}`.trimEnd()];
  if (workspace.upstream) lines.push(`  ↑${workspace.ahead ?? 0} ↓${workspace.behind ?? 0} ${workspace.upstream}`);
  const changed = [
    workspace.staged ? `${workspace.staged} staged` : "",
    workspace.unstaged ? `${workspace.unstaged} modified` : "",
    workspace.untracked ? `${workspace.untracked} untracked` : "",
    workspace.conflicts ? `${workspace.conflicts} conflicted` : "",
  ].filter(Boolean);
  lines.push(changed.length ? `  ${changed.join(", ")} +${workspace.additions ?? 0} −${workspace.deletions ?? 0}` : "  clean");
  if (workspace.worktree) lines.push(`  worktree of ${basename(workspace.mainRoot ?? "")}`);
  return lines;
}

/** Where `/git wt fork` puts worktrees: $XDG_STATE_HOME/pi-daemon/worktrees (or ~/.local/state/...). */
export function worktreesRoot(env = process.env) {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(env.HOME || homedir(), ".local", "state");
  return join(state, "pi-daemon", "worktrees");
}

const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]{1,100}(?<![./])$/;

/**
 * `git worktree add` for `name` under the managed directory (<root>/<project>/<name>): on a new
 * branch `name` from HEAD, or on branch `name` when it exists. Returns { path, branch, created }.
 *
 * With `rebase` ({ base }, bd-658ee5): BASE is fetched first, and the branch starts on HEAD (or
 * branch `name`) rebased onto it (./git-fork-base.js); the result adds `placed` (the base and how
 * the branch sits on it) and `previous` (where an existing branch `name` was). A conflict throws
 * ForkBaseConflict before any worktree or branch is made or moved.
 */
export async function forkWorktree(cwd, name, { env, root = worktreesRoot(env), run = runGit, signal, rebase, tmp } = {}) {
  if (!BRANCH_NAME.test(name)) throw new Error(`not a usable worktree/branch name: ${name}`);
  const workspace = await readWorkspace(cwd, { env, signal, run });
  if (!workspace.repo) throw new Error("this session's directory is not in a git repository");
  const path = join(root, workspace.project, name.replace(/\//g, "-"));
  const options = { cwd: workspace.root, env, signal };
  const previous = (await run(["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`], options)).stdout.trim() || undefined;
  const exists = previous !== undefined;
  const placed = rebase === undefined ? undefined : await forkOnBase(workspace.root, exists ? `refs/heads/${name}` : "HEAD", rebase.base, { run, env, signal, ...(tmp ? { tmp } : {}) });
  await mkdir(dirname(path), { recursive: true });
  const args =
    placed === undefined ? (exists ? ["worktree", "add", path, name] : ["worktree", "add", "-b", name, path, "HEAD"])
    : exists && placed.commit === previous ? ["worktree", "add", path, name]
    : ["worktree", "add", exists ? "-B" : "-b", name, path, placed.commit];
  const added = await run(args, options);
  if (added.code !== 0) throw new Error(`git worktree add failed for ${path} (is ${name} checked out elsewhere, or the path taken?)`);
  return { path, branch: name, created: !exists, ...(placed === undefined ? {} : { placed, ...(exists ? { previous } : {}) }) };
}

/** `--rebase[=BASE]` among `/git` words (bd-658ee5): { words without it, rebase: { base } }, or no `rebase`. */
export function takeRebase(words) {
  const at = words.findIndex((word) => word === "--rebase" || word.startsWith("--rebase="));
  if (at < 0) return { words };
  const rest = [...words];
  const [flag] = rest.splice(at, 1);
  if (flag.startsWith("--rebase=")) return { words: rest, rebase: { base: flag.slice("--rebase=".length) || undefined } };
  // `--rebase BASE`: the word after it, when it is no option and NAME is there besides it (`wt fork NAME`).
  const next = rest[at];
  if (next !== undefined && !next.startsWith("-") && rest.length - 1 >= 3) {
    rest.splice(at, 1);
    return { words: rest, rebase: { base: next } };
  }
  return { words: rest, rebase: { base: undefined } };
}

/**
 * Keep `text` in this conversation as a user message (pi-daemon's own entry kind, as /splice writes
 * them), with no turn: a fork carries it, so its first message says where it starts. "written", or
 * "queued" while the conversation works (it lands at its next boundary), or "unsupported" on a
 * pi-daemon whose module commands lack the harness.
 */
export async function keepNote(ctx, text, data, requestId) {
  if (ctx.conversationId === undefined || typeof ctx.harness?.conversation !== "function") return "unsupported";
  const conversation = await ctx.harness.conversation(ctx.conversationId, ctx.context);
  if (!conversation) return "unsupported";
  const message = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
  const submission = await conversation.submit({ type: "write", requestId, entry: { kind: "pi.user", model: [message], data: { piGit: data } } }, ctx.context);
  const record = typeof submission?.status === "function" ? await submission.status(ctx.context).catch(() => undefined) : undefined;
  return record && record.status !== "done" ? "queued" : "written";
}

/** The forked record's `base` (the client part says it as it opens the fork). */
const baseRecord = (placed) => ({ ref: placed.base.ref, commit: placed.base.commit, subject: placed.base.subject, how: placed.how, own: placed.own, replayed: placed.replayed, head: placed.commit, fetchedAt: placed.base.fetchedAt });

/** Keep the fork's base note in this conversation (keepNote's answer, or "failed"). */
async function keepForkNote(ctx, { name, path, host, placed, previous, at }) {
  const text = forkBaseNote({ name, path, host, placed, previous });
  const data = { fork: { name, path, ...(host ? { host } : {}), base: baseRecord(placed), ...(previous ? { previous } : {}) } };
  return keepNote(ctx, text, data, `pi-git.fork-base:${host ?? ""}:${name}:${placed.commit}:${at}`).catch(() => "failed");
}

/** What the notice adds about the note: nothing when it is in the conversation, as it should be. */
function noteSaid(noted) {
  if (noted === undefined) return "";
  if (noted === "failed") return " (The note of its base could not be kept in this conversation.)";
  if (noted === "queued") return " This conversation is working: the note of its base lands here when its turn ends, too late for the fork's copy of it.";
  if (noted === "unsupported") return " (This pi-daemon gives module commands no harness, so the base is not noted in the conversation.)";
  return "";
}

/**
 * The fork's session, made now on the worktree's host (./fork-session.js), so every client lists
 * it: `{ made }`, `{ skipped }` with --no-session, or `{ error }` (the client part may still make
 * one: pi-client's cross-host clone, or a host before pi-daemon 1.14).
 */
async function makeForkSession(forkSession, ctx, fork) {
  if (fork.noSession) return { skipped: true };
  try {
    return { made: await forkSession(ctx, fork) };
  } catch (error) {
    return { error };
  }
}

/** The fork record's part about its session, for the client part. */
const sessionRecord = (session) => (session.made ? { session: { id: session.made.id, title: session.made.title, ...(session.made.host ? { host: session.made.host } : {}) } } : session.skipped ? { noSession: true } : {});

/**
 * A fork's lane as it is sent (bd-fd98a3): the lane asked for, with where it came from (this
 * session's title and directory) and where the fork is. Undefined without one.
 */
async function forkLane(ctx, asked, { cwd, branch, host, shared = false, at }) {
  if (asked === undefined) return undefined;
  const metadata = typeof ctx.getSessionMetadata === "function" ? await ctx.getSessionMetadata().catch(() => undefined) : undefined;
  return normalizeLane({ ...asked, from: { sessionId: ctx.sessionId, title: metadata?.name ?? metadata?.title, cwd: ctx.cwd }, cwd, branch, host, shared, at });
}

/**
 * After a fork with a lane was made: this conversation's notice of it (keepNote: no turn, and
 * written after the fork's copy, so the fork has none), and what the command says of it.
 */
async function noticeLane(ctx, lane, session, { title, cwd, host, at }) {
  if (lane === undefined) return "";
  if (!session.made) return ` Its lane (${laneSummary(lane)}) needs the fork's session, which was not made: nothing was noted.`;
  const outcome = session.made.lane ?? {};
  const kept = { ...lane, ...(outcome.restricted ? { restricted: true } : {}) };
  const noted = await keepNote(ctx, originalNotice(kept, { title, cwd, host }), { forkNotice: { lane: kept, session: session.made.id, ...(host ? { host } : {}) } }, `pi-git.fork-notice:${session.made.id}:${at}`).catch(() => "failed");
  const rights = lane.mode === "qa" ? (outcome.restricted ? "read-only, without edit and write tools" : "read-only by its note (this host could not take its edit tools)") : "it may edit";
  const applied =
    outcome.applied === "applied" ? "it has its role note"
    : outcome.applied === "no-module" ? "its role note is in its context, but that session has no pi-git to keep its lane for the chips"
    : outcome.error ? `its role note could not be written there (${outcome.error})`
    : "its role note is in its context";
  const told = noted === "written" ? "this session has a notice of it" : noted === "queued" ? "this session's notice of it lands when its turn ends" : "this session could not keep a notice of it";
  return ` Lane ${laneSummary(lane)} (${rights}): ${applied}; ${told}.`;
}

/** `/git lane apply LANE` in a fork just made: its role note (unless an import carried it) and its lane, for the chips. */
async function applyLane(ctx, json) {
  let raw;
  try {
    raw = JSON.parse(json);
  } catch {
    raw = undefined;
  }
  const lane = normalizeLane(raw);
  if (lane === undefined) return ctx.notify("/git lane apply: not a lane (mode work or qa).");
  const noted = raw.noted === true ? "carried" : await keepNote(ctx, forkRoleNote(lane), { lane }, `pi-git.lane:${ctx.sessionId}:${lane.at ?? ""}`).catch(() => "failed");
  await ctx.state.set(LANE_STATE_KEY, lane);
  return ctx.notify(`Lane ${laneSummary(lane)}${lane.mode === "qa" ? " (read-only)" : ""}${noted === "failed" ? "; its role note could not be written" : ""}.`);
}

/** What the notice says of the session: where it is, or why there is none ("unsupported" says nothing: pi-client makes one, as before). */
function sessionSaid(session, cd) {
  if (session.made) return ` Session "${session.made.title}" there has this conversation; every client lists it.`;
  if (session.skipped) return ` No session (--no-session): ${cd} continues this conversation there.`;
  if (session.error?.code === "unsupported") return "";
  return ` No session was made there (${session.error?.message ?? session.error}): ${cd} continues this conversation there.`;
}

/** A rebase that could not be done, as /git wt fork says it: nothing forked. */
function rebaseRefusal(name, node, error, existed) {
  const where = node === undefined ? "" : ` @${node}`;
  if (error instanceof ForkBaseConflict) {
    const base = error.details.base.ref;
    const branch = existed ? `branch ${name} is as it was` : `no branch ${name} made`;
    return `/git wt fork ${name}${where} --rebase: ${error.message}. Nothing was forked (the rebase was aborted; no worktree, ${branch}). Resolve it in this checkout (git rebase ${base}), or fork without --rebase.`;
  }
  return `/git wt fork ${name}${where} --rebase: ${error?.message ?? error}`;
}

/** `git worktree list --porcelain`: [{ path, branch, head, detached }]. */
export function parseWorktrees(text) {
  const worktrees = [];
  let current;
  for (const line of String(text).split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice(9), branch: "", head: "", detached: false };
      worktrees.push(current);
    } else if (current && line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (current && line.startsWith("branch ")) current.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (current && line === "detached") current.detached = true;
  }
  return worktrees;
}

/** What a failure on another node means for the user: an SSH or pi-session problem, said plainly. */
function nodeError(node, error) {
  const message = error?.message ?? String(error);
  if (error?.code === "protocol" || /Unknown peer action|protocol mismatch/.test(message)) return `${node}'s pi-session is older than this: update agent-utils there (${message})`;
  if (error?.code === "peer-output" || (error?.code === "process" && /ssh/.test(message))) return `cannot reach pi-session on ${node} over SSH (ssh ${node} must work without a prompt, with agent-utils installed): ${message}`;
  return message;
}

/** `/git @node`'s state of this repository on that node, in a few lines. */
export function nodeStatusText(node, status) {
  if (!status.exists) return `${node}: no ${status.repo} (/git wt fork NAME @${node} clones it there)`;
  const head = status.branch || `detached ${String(status.head ?? "").slice(0, 8)}`;
  const lines = [`${node}: ${status.repo} ⎇ ${head}${status.ahead !== undefined ? ` ↑${status.ahead} ↓${status.behind}` : ""}${status.hasCommit === false ? " · lacks this HEAD" : ""}`];
  for (const tree of status.worktrees ?? []) lines.push(`  ${tree.path}  ${tree.branch || `detached ${String(tree.head).slice(0, 8)}`}`);
  return lines.join("\n");
}

/**
 * The module's commands: /git (status), /git wt list, /git wt fork NAME [--rebase[=BASE]] [@node],
 * /git fork [NAME] (a session in this directory; alone it asks how, bd-f65d20), focus=TEXT mode=work|qa on either (the fork's
 * lane, bd-fd98a3), /git lane, /git @node.
 */
export function createGitCommands(refresher, { run = runGit, root, tmp, peerFor = (node) => (payload) => peerCall({ remote: node }, payload), forkSession = forkSessionFor, nodes } = {}) {
  const envOf = async (ctx) => gitEnv(typeof ctx.env?.get === "function" ? await ctx.env.get().catch(() => ({})) : {});

  /** The hosts a fork may go to: this one's pi-client hosts, but itself. */
  const nodesOf = async (ctx) => {
    if (nodes !== undefined) return nodes;
    const env = typeof ctx.env?.all === "function" ? { ...(await ctx.env.all().catch(() => ({}))), ...process.env } : process.env;
    const here = localNodeName(env);
    return readClientSettings(agentDirOf(env)).hosts.map((host) => host.name).filter((name) => name !== here && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(name));
  };

  /** Ask how to fork (fork-card.js): the command returns, and goes on with the answer in forkAsAnswered. */
  const askFork = async (ctx, { title, answers, problem }) => {
    const [repo, others, takeable] = await Promise.all([
      envOf(ctx).then((env) => run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: ctx.cwd, env, signal: AbortSignal.timeout(GIT_TIMEOUT_MS) })).then((found) => found.code === 0, () => false),
      nodesOf(ctx).catch(() => []),
      takeableHere(ctx),
    ]);
    // The chat keeps the command once, with what came of it.
    ctx.keep?.(false);
    await ctx.ask(forkCard({ title, repo, nodes: others, takeable, answers, problem }));
  };

  /** A branch for the fork that is nobody's: NAME, else NAME-2 and so on. */
  const freeBranch = async (name, { cwd, env }) => {
    for (let count = 1; count < 100; count += 1) {
      const candidate = count === 1 ? name : `${name}-${count}`;
      const found = await run(["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`], { cwd, env, signal: AbortSignal.timeout(GIT_TIMEOUT_MS) });
      if (found.code !== 0) return candidate;
    }
    throw new Error(`branches ${name} to ${name}-99 all exist`);
  };

  /** Make the fork a card's answers ask for; asked again, with why, when its place could not be made. */
  const forkAsAnswered = async (ctx) => {
    const { answers = {}, data } = ctx.card;
    const plan = forkPlan(answers, { title: data.title });
    const wanted = new Set(plan.take);
    // As they are now: one that ended while the card waited does not go.
    const chosen = wanted.size === 0 ? [] : (await takeableHere(ctx)).filter((item) => wanted.has(item.id));
    let place = { path: ctx.cwd };
    try {
      if (plan.place !== "here") {
        const env = await envOf(ctx);
        const branch = await freeBranch(plan.branch, { cwd: ctx.cwd, env });
        place = plan.place === "node" ? await forkWorktreeOnNode(ctx.cwd, branch, plan.node, { call: peerFor(plan.node) }) : await forkWorktree(ctx.cwd, branch, { env, run, ...(root ? { root } : {}) });
      }
    } catch (error) {
      return askFork(ctx, { title: data.title, answers, problem: plan.node === undefined ? (error?.message ?? String(error)) : nodeError(plan.node, error) });
    }
    const at = Date.now();
    const { path, branch } = place;
    const lane = await forkLane(ctx, plan.lane && { ...plan.lane, moved: chosen.map((item) => item.label) }, { cwd: path, branch, host: plan.node, shared: plan.place === "here", at });
    const handover = handoverOf(ctx, chosen, { job: plan.job });
    const session = await makeForkSession(forkSession, ctx, { path, title: plan.title, ...(plan.node === undefined ? {} : { node: plan.node }), at, ...(lane ? { lane } : {}), ...(handover.length > 0 ? { handover } : {}) });
    if (!session.made && plan.place === "here") return ctx.notify(`No fork was made (${session.error?.message ?? session.error}).`);
    const outcomes = (session.made?.handover ?? []).filter((outcome) => outcome.label !== undefined);
    const moved = outcomes.filter((outcome) => outcome.moved).map((outcome) => outcome.label);
    const said = await noticeLane(ctx, lane && { ...lane, moved }, session, { title: plan.title, cwd: path, host: plan.node, at });
    // The client part opens it, from this record.
    await ctx.state.set("forked", {
      path, title: plan.title, from: ctx.cwd, at,
      ...(plan.place === "here" ? { here: true } : { branch, created: place.created }),
      ...(plan.node === undefined ? {} : { host: plan.node }),
      ...(lane ? { lane } : {}),
      ...sessionRecord(session),
    });
    const where = plan.place === "here" ? "in this directory" : `in ${path}${plan.node === undefined ? "" : ` on ${plan.node}`}, on ${place.created ? "new " : ""}branch ${branch}`;
    const kept = outcomes.filter((outcome) => !outcome.moved).map((outcome) => `${outcome.label} (${outcome.error})`);
    return ctx.notify(
      [
        session.made ? `Session "${plan.title}" has this conversation, ${where}; every client lists it.` : `Worktree ${where.slice(3)}.${sessionSaid(session, plan.node === undefined ? `/cd ${path}` : `/cd @${plan.node} ${path}`)}`,
        said.trim(),
        moved.length > 0 ? `Moved there: ${moved.join("; ")}.` : "",
        kept.length > 0 ? `Stayed here: ${kept.join("; ")}.` : "",
        !session.made && chosen.length > 0 ? `Stayed here: ${chosen.map((item) => item.label).join("; ")}.` : "",
      ].filter(Boolean).join(" "),
    );
  };

  return {
    git: {
      description: "Git for this session's directory: /git (status, refreshed now), /git wt list, /git wt fork NAME (a worktree and branch NAME, under ~/.local/state/pi-daemon/worktrees, and a session there with this conversation), /git wt fork NAME @node (there), --rebase[=BASE] (the fork on freshly fetched BASE, default origin's default branch), --no-session (the worktree only), /git fork [NAME] (a session in this directory with this conversation; without a NAME, or with --ask, it asks how), focus=TEXT mode=work|qa (the fork's lane: it gets a role note, this session a notice; qa refuses edits), /git lane, /git @node",
      // Pi's argument completions (pi-daemon reads them; older hosts ignore them).
      getArgumentCompletions(prefix, ctx) {
        const text = String(prefix ?? "").trimStart().toLowerCase();
        return [
          { value: "status", label: "status", description: "Refresh now and show the state" },
          { value: "wt list", label: "wt list", description: "The repository's worktrees" },
          { value: "wt fork ", label: "wt fork NAME [focus=TEXT] [mode=work|qa] [--rebase[=BASE]] [--no-session] [@node]", description: "A worktree on a new branch, and a session there with this conversation (on another node with @node; on freshly fetched BASE, else origin's default branch, with --rebase; the worktree only with --no-session; a lane with focus=/mode=)" },
          { value: "fork ", label: "fork [NAME] [focus=TEXT] [mode=work|qa]", description: "A session in this same directory with this conversation, in its own lane: it gets a role note, this session a notice; qa refuses edits" },
          // pi-git's client part looks for this one: whether /clone may ask here.
          ...(typeof ctx?.ask === "function" ? [{ value: "fork --ask ", label: "fork --ask [NAME]", description: "Ask how to fork: its name and job, where it works, and what goes along" }] : []),
          { value: "lane", label: "lane", description: "This session's fork lane, if it has one" },
          { value: "@", label: "@node", description: "This repository on another node" },
        ].filter((item) => item.value.startsWith(text));
      },
      async run(args, ctx) {
        // The answer to the card /git fork asked (bd-f65d20).
        if (ctx.card?.data?.card === FORK_CARD) return forkAsAnswered(ctx);
        // `@node` (bd-9fcd6a): another pi-daemon node, reached over SSH by its name; `--dirty omit`;
        // `--rebase[=BASE]` (bd-658ee5): the fork's branch on freshly fetched BASE.
        // `/git lane apply LANE`: a fork's lane, sent by the command that made it (bd-fd98a3).
        const applying = /^lane\s+apply\s+(\{[\s\S]*\})\s*$/.exec(String(args ?? "").trim());
        // A fork's lane record, sent by the command that made the fork: not kept as a chat entry
        // (pi-daemon #598, bd-b132bf; older hosts lack keep).
        if (applying) { ctx.keep?.(false); return applyLane(ctx, applying[1]); }
        // Words split at whitespace outside quotes (`focus="a b"` is one).
        let words = splitWords(args);
        // `focus=TEXT` and `mode=work|qa` (bd-fd98a3): the fork's lane.
        const laned = takeLane(words);
        if (laned.error) return ctx.notify(`/git: ${laned.error}`);
        const lane = laned.lane;
        words = laned.words;
        const node = words.find((word) => word.startsWith("@"))?.slice(1);
        words = words.filter((word) => !word.startsWith("@"));
        const dirtyAt = words.indexOf("--dirty");
        const dirty = dirtyAt >= 0 ? words[dirtyAt + 1] : undefined;
        if (dirtyAt >= 0) words.splice(dirtyAt, 2);
        // `--no-session`: the worktree only; otherwise its session is made now, for every client.
        const noSession = words.includes("--no-session");
        words = words.filter((word) => word !== "--no-session");
        const taken = takeRebase(words);
        const rebase = taken.rebase;
        words = taken.words;
        const [sub = "status", ...rest] = words;
        if (!ctx.cwd) return ctx.notify("/git: this session's directory is not known.");
        if (node !== undefined && !/^[a-zA-Z0-9_][a-zA-Z0-9_.@:%-]*$/.test(node)) return ctx.notify(`/git: not a node name: @${node}`);
        if (rebase !== undefined && !((sub === "wt" || sub === "worktree") && rest[0] === "fork")) return ctx.notify("/git: --rebase[=BASE] is for /git wt fork NAME.");
        const forking = sub === "fork" || ((sub === "wt" || sub === "worktree") && rest[0] === "fork");
        if (lane !== undefined && !forking) return ctx.notify("/git: focus= and mode= are for /git wt fork NAME and /git fork.");
        if (lane !== undefined && noSession) return ctx.notify("/git: a lane (focus=, mode=) is the fork's session's: drop --no-session.");
        if (sub === "lane") {
          const current = normalizeLane(await ctx.state.get(LANE_STATE_KEY));
          return ctx.notify(current ? `Lane ${laneSummary(current)}${current.mode === "qa" ? " (read-only)" : ""}${current.from?.title ? `, forked from ${current.from.title}` : ""}.` : "This session has no fork lane (/git fork or /git wt fork with focus= and mode= make one).");
        }
        if (sub === "fork") {
          if (node !== undefined) return ctx.notify("/git fork stays in this directory, on this host: /git wt fork NAME @node forks to another node.");
          if (noSession || dirty !== undefined) return ctx.notify("/git fork: a session in this directory; --no-session and --dirty are for /git wt fork.");
          const at = Date.now();
          const metadata = typeof ctx.getSessionMetadata === "function" ? await ctx.getSessionMetadata().catch(() => undefined) : undefined;
          // `/git fork` alone, or with --ask, asks how where this pi-daemon has cards (1.15).
          const asking = rest.includes("--ask");
          const named = rest.filter((word) => word !== "--ask").join(" ").trim();
          if ((asking || named === "") && lane === undefined && typeof ctx.ask === "function") {
            return askFork(ctx, { title: named || `${metadata?.name ?? metadata?.title ?? "session"} (fork)` });
          }
          const title = named || lane?.focus || `${metadata?.name ?? metadata?.title ?? "session"} (${lane?.mode ?? "fork"})`;
          const sent = await forkLane(ctx, lane, { cwd: ctx.cwd, shared: true, at });
          const session = await makeForkSession(forkSession, ctx, { path: ctx.cwd, title, at, ...(sent ? { lane: sent } : {}) });
          if (!session.made) return ctx.notify(`/git fork: no session was made (${session.error?.message ?? session.error}).`);
          const said = await noticeLane(ctx, sent, session, { title, cwd: ctx.cwd, at });
          // The client part opens it, from this record.
          await ctx.state.set("forked", { path: ctx.cwd, title, here: true, from: ctx.cwd, at, ...(sent ? { lane: sent } : {}), ...sessionRecord(session) });
          return ctx.notify(`Session "${title}" has this conversation, in this directory; every client lists it.${said}`);
        }
        if (node !== undefined && (sub === "status" || sub === "st")) {
          try {
            return ctx.notify(nodeStatusText(node, await repoStatusOnNode(ctx.cwd, node, { call: peerFor(node) })));
          } catch (error) {
            return ctx.notify(`/git @${node}: ${nodeError(node, error)}`);
          }
        }
        if (sub === "status" || sub === "st") {
          const workspace = await refresher.refresh(ctx.sessionId, ctx, { force: true });
          return ctx.notify(workspace ? workspaceSummary(workspace) : "/git: git did not answer in time; the last state stays.");
        }
        if (sub === "wt" || sub === "worktree") {
          const [action = "list", name] = rest;
          const env = await envOf(ctx);
          if (action === "list") {
            const listed = await run(["worktree", "list", "--porcelain"], { cwd: ctx.cwd, env });
            if (listed.code !== 0) return ctx.notify("/git wt list: not a git repository.");
            const lines = parseWorktrees(listed.stdout).map((tree) => `${tree.path}  ${tree.branch || (tree.detached ? `detached ${tree.head.slice(0, 8)}` : "")}`);
            return ctx.notify(lines.join("\n") || "No worktrees.");
          }
          if (action === "fork" && node !== undefined) {
            if (!name) return ctx.notify(`/git wt fork NAME @${node}: a name for the worktree and its branch.`);
            let forked;
            let placed;
            let refused;
            // With --rebase, the commit put there is this HEAD rebased onto BASE, fetched here first.
            const commitFor = async (repo) => {
              try {
                placed = await forkOnBase(repo.root, repo.commit, rebase.base, { run, env, ...(tmp ? { tmp } : {}) });
                return placed.commit;
              } catch (error) {
                refused = error;
                throw error;
              }
            };
            try {
              forked = await forkWorktreeOnNode(ctx.cwd, name, node, { dirty, call: peerFor(node), ...(rebase ? { commitFor } : {}) });
            } catch (error) {
              if (refused !== undefined) return ctx.notify(rebaseRefusal(name, node, refused, false));
              return ctx.notify(`/git wt fork @${node}: ${nodeError(node, error)}`);
            }
            const at = Date.now();
            const noted = placed === undefined ? undefined : await keepForkNote(ctx, { name, path: forked.path, host: node, placed, at });
            const laneSent = await forkLane(ctx, lane, { cwd: forked.path, branch: forked.branch, host: node, at });
            // Its session there, with this conversation (after the note, so the copy has it).
            const session = await makeForkSession(forkSession, ctx, { path: forked.path, title: forked.branch, node, at, noSession, ...(laneSent ? { lane: laneSent } : {}) });
            const laneSaid = await noticeLane(ctx, laneSent, session, { title: forked.branch, cwd: forked.path, host: node, at });
            // The client part opens that session (or, with none, makes one by pi-daemon's cross-host clone).
            await ctx.state.set("forked", { path: forked.path, branch: forked.branch, created: forked.created, host: node, from: ctx.cwd, at, ...(placed ? { base: baseRecord(placed) } : {}), ...(laneSent ? { lane: laneSent } : {}), ...sessionRecord(session) });
            const sent = forked.sent ? (placed !== undefined && placed.how === "rebased" ? "with its rebased commits" : "with this repository's unpushed commits") : "";
            const how = [forked.cloned ? "cloned there" : "", sent].filter(Boolean).join(", ");
            return ctx.notify(`Worktree ${forked.path} on ${node}, on ${forked.created ? "new " : ""}branch ${forked.branch}${placed ? `, ${describeBase(placed)}` : ""}${how ? ` (${how})` : ""}.${noteSaid(noted)}${sessionSaid(session, `/cd @${node} ${forked.path}`)}${laneSaid}`);
          }
          if (action === "fork") {
            if (!name) return ctx.notify("/git wt fork NAME: a name for the worktree and its branch.");
            let forked;
            try {
              forked = await forkWorktree(ctx.cwd, name, { env, run, ...(root ? { root } : {}), ...(rebase ? { rebase } : {}), ...(tmp ? { tmp } : {}) });
            } catch (error) {
              if (rebase === undefined) throw error;
              return ctx.notify(rebaseRefusal(name, undefined, error, String(error?.details?.from ?? "").startsWith("refs/heads/")));
            }
            const at = Date.now();
            const { placed, previous, ...made } = forked;
            const noted = placed === undefined ? undefined : await keepForkNote(ctx, { name, path: forked.path, placed, previous, at });
            const laneSent = await forkLane(ctx, lane, { cwd: forked.path, branch: forked.branch, at });
            // Its session, with this conversation (after the note, so the copy has it).
            const session = await makeForkSession(forkSession, ctx, { path: forked.path, title: forked.branch, at, noSession, ...(laneSent ? { lane: laneSent } : {}) });
            const laneSaid = await noticeLane(ctx, laneSent, session, { title: forked.branch, cwd: forked.path, at });
            // The client part opens that session (or, with none, makes one), from this record.
            await ctx.state.set("forked", { ...made, from: ctx.cwd, at, ...(placed ? { base: baseRecord(placed) } : {}), ...(laneSent ? { lane: laneSent } : {}), ...sessionRecord(session) });
            return ctx.notify(`Worktree ${forked.path} on ${forked.created ? "new " : ""}branch ${forked.branch}${placed ? `, ${describeBase(placed)}` : ""}.${noteSaid(noted)}${sessionSaid(session, `/cd ${forked.path}`)}${laneSaid}`);
          }
        }
        return ctx.notify("/git: status, wt list, wt fork NAME [focus=TEXT] [mode=work|qa] [--rebase[=BASE]] [@node], fork [--ask] [NAME] [focus=TEXT] [mode=work|qa], lane, @node");
      },
    },
  };
}
