// Which Cacophony project a visiting registration belongs to when the operator names none, or
// names one the checkout cannot be. Cacophony decides from the checkout's git remotes: a
// remote matching exactly one configured project names it (several are settled by branch);
// remotes matching nothing, or a directory without remotes, never name one here.
// Also how a visitor's registration is removed again (deregisterVisitor).

const CONFLICT = /conflicts with caller checkout git remotes; matching configured projects: (.+?)\. Pass --project/;

/**
 * The only configured project a refused request could have meant, from caco's refusal
 * ("visiting project 'x' conflicts with caller checkout git remotes; matching configured
 * projects: y. …"). Null unless exactly one project is listed.
 */
export function soleConflictCandidate(message) {
  const match = CONFLICT.exec(String(message || ""));
  const names = match ? match[1].split(",").map((name) => name.trim()).filter(Boolean) : [];
  return names.length === 1 ? names[0] : null;
}

const unclaimed = (message) => Object.assign(new Error(message), { unclaimed: true });

/**
 * Ask caco which configured project the checkout at `cwd` belongs to, by its git remotes.
 * `--preview` registers nothing and issues no credentials; an explicit `--checkout-root`
 * never inherits a project from the environment. `run(args)` executes caco and resolves its
 * JSON (rejecting with caco's message, which lists candidates when several match). An error
 * with `unclaimed` says that no project is this directory's: asking again there changes nothing.
 */
export async function inferVisitingProject({ run, cwd, sessionId }) {
  if (!cwd) throw unclaimed("the session's directory is unknown, so no project can be inferred; use /caco-agent-register project=<name>");
  const response = await run(["agent", "register", "--preview", "--checkout-root", cwd, "--session-id", sessionId, "--json"]);
  const data = response?.data || response;
  const project = String(data?.project || "").trim();
  if (!project || data?.project_source !== "cwd git remote") {
    throw unclaimed(`no configured Cacophony project matches the git remotes of ${cwd}; use /caco-agent-register project=<name>`);
  }
  return project;
}

/** caco's refusals of this very session, directory and project (it prints no status, only these). */
const SETTLED = /visiting checkout collision|invalid visiting checkout root|conflicts with caller checkout git remotes|project '[^']*' is not configured|registration id collision|session marker already registered/;

/**
 * Whether the same request would be refused again: no project claims the directory, or caco
 * refuses it for this session, directory and project. Such a request is not repeated
 * automatically; one that failed otherwise (a daemon that is down, a timeout) is.
 */
export function isSettledRefusal(error) {
  return Boolean(error?.unclaimed) || SETTLED.test(String(error?.message || error));
}

/**
 * Register with `requested`, inferring it when absent, and retrying once with the sole
 * matching project when caco refuses `requested` for this checkout. `attempt(project)`
 * registers; the note says why the project differs from what was asked, if it does.
 */
export async function registerInferringProject({ requested, infer, attempt }) {
  let project = String(requested || "").trim();
  let note = "";
  if (!project) {
    project = await infer();
    note = "inferred from this checkout's git remotes";
  }
  try {
    return { result: await attempt(project), project, note };
  } catch (error) {
    const sole = soleConflictCandidate(error?.message);
    if (!sole || sole === project) throw error;
    const result = await attempt(sole);
    return { result, project: sole, note: `${project} does not match this checkout's git remotes; ${sole} is the only configured project they match` };
  }
}

/** Whether caco's refusal says Cacophony does not know the agent (any more). */
const GONE = /agent[ _]not[ _]found|not registered|no such agent|unknown agent/i;

/**
 * Remove a visiting agent's registration (`caco agent deregister`). True when caco removed
 * it, false when Cacophony no longer knew the agent; any other refusal throws. `run(args)`
 * executes caco and resolves its JSON; caco answers a refusal as
 * `{ ok: false, error: { code, message } }` with a zero exit.
 */
export async function deregisterVisitor({ run, agentId }) {
  let response;
  try {
    response = await run(["agent", "deregister", "--id", agentId, "--json"]);
  } catch (error) {
    if (GONE.test(String(error?.message || error))) return false;
    throw error;
  }
  if (response?.ok !== false) return true;
  const refusal = `${response.error?.code ?? ""} ${response.error?.message ?? ""}`.trim();
  if (GONE.test(refusal)) return false;
  throw new Error(String(response.error?.message || response.error?.code || "caco refused").slice(0, 300));
}
