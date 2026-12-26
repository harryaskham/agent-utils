// Cacophony visiting registration for pi-daemon (Durable) sessions (bd-cab485): the Durable
// counterpart of the TUI cacophony-runtime extension.
//
// A session registers as a visiting agent (`caco agent register --project P --session-id S`)
// by `/caco-agent-register`, or on its first run when auto-registration is on. The identity and
// Cacophony's visiting guidance are kept in the module's session state; CACO_AGENT_ID and
// CACO_PROJECT go into the session's environment overrides (pi-daemon >= 1.12), so `caco` in
// bash and the caco MCP server act as the agent; and a `cacophony` system prompt section tells
// the agent who it is. Managed agents already carry their identity in their environment and
// are left alone.
//
// `/caco-agent-deregister` (the operator's command; there is no tool for it) removes the
// registration again and marks the session (`deregistered` in the module's state): nothing
// registers it after that, neither its next run nor its variables, until `/caco-agent-register`.
// Archive instead saves just the visitor to restore on unarchive, not a permanent opt-out.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { agentFromVariables } from "./agent-chip.js";
import { explicitCacophonyIdentity, isPiCacoDisabled } from "./cacophony-runtime.js";
import { deregisterVisitor, inferVisitingProject, isSettledRefusal, registerInferringProject } from "./cacophony-project.js";

/** This module's name in pi-daemon (its file name), which keys its session state. */
export const MODULE = "cacophony";
/** pi-daemon's module state document (a session family keyed by module name), as a plain token. */
export const MODULE_STATE_DOC = {
  // checkpointWhen as pi-daemon's own (pi-durable 1.4 requires one; earlier versions ignore it).
  definition: {
    kind: "pi-daemon.module-state",
    version: 1,
    scope: "session",
    family: true,
    initial: () => ({ values: {} }),
    checkpointWhen: (_value, _ops, info) => (info?.deltasSinceBase ?? 0) >= 32,
  },
};

function bool(value, fallback = false) {
  if (value == null || String(value).trim() === "") return fallback;
  return /^(1|true|yes|on|enabled)$/i.test(String(value).trim());
}

/** The agent-utils settings slice for Cacophony, from Pi's settings.json. */
export function readCacophonySettings(env = process.env) {
  try {
    const dir = env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME || homedir(), ".pi", "agent");
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    return settings?.agentUtils?.cacophony || settings?.cacophony || {};
  } catch {
    return {};
  }
}

export function resolveConfig(env = process.env, settings = readCacophonySettings(env)) {
  const explicit = explicitCacophonyIdentity(env);
  return {
    disabled: isPiCacoDisabled(env),
    autoRegister: bool(env.PI_CACO_AUTO_REGISTER, bool(settings.autoRegister, false)),
    command: String(env.CACO_BIN || settings.command || "caco"),
    project: explicit.project || String(settings.project || "").trim(),
    runtimeAgentId: String(env.PI_CACO_RUNTIME_AGENT_ID || "").trim(),
  };
}

function execJson(execFileImpl, command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || stdout || error.message).trim().split("\n")[0].slice(0, 300)));
        return;
      }
      try {
        resolve(JSON.parse(String(stdout || "{}")));
      } catch (parseError) {
        reject(new Error(`invalid caco registration JSON: ${parseError.message}`));
      }
    });
  });
}

/** Cacophony's name for this node's pi-daemon AHP host. */
export const PI_DAEMON_AHP_HOST = "pi-daemon";

/** How long an unbound visitor waits before its next automatic host-binding attempt. */
export const HOST_BIND_RETRY_MS = 30 * 60_000;

/** Where a visitor's messages go, for /caco-runtime and /caco-agent-register. */
function deliveryOf(identity) {
  if (identity.ahpHost) return `messages arrive in this session (${identity.ahpHost} host)`;
  if (identity.inherited) return "messages follow the agent's original route";
  return "messages wait in `caco msg inbox`; once this node's caco can deliver into sessions (1.2.1911+), /caco-agent-register binds it";
}

/** Register a pi-daemon session as a visiting agent; the identity and guidance. */
export async function registerVisiting({ config, project, sessionId, sessionName, cwd, execFileImpl = execFile, now = () => Date.now() }) {
  // The visitor's checkout is the session's directory (bd-8c8f5f): never the pi-daemon worker's,
  // whose directory (the home directory) contains managed agents' checkouts.
  if (!cwd) throw new Error("the session's directory is unknown (pi-daemon passes it to modules from 1.13)");
  const args = ["agent", "register", "--project", project, "--session-id", sessionId, "--checkout-root", cwd];
  if (typeof sessionName === "string" && sessionName.trim()) args.push("--session-name", sessionName.trim());
  if (config.runtimeAgentId) args.push("--runtime-agent-id", config.runtimeAgentId);
  // The session is on this node's pi-daemon: Cacophony delivers its messages into it as to a
  // native pi-daemon agent (cacophony bd-6cf22b). An older caco refuses the flag; register
  // without it there, as before.
  let response;
  let ahpHost = PI_DAEMON_AHP_HOST;
  try {
    response = await execJson(execFileImpl, config.command, [...args, "--ahp-host", ahpHost, "--json"], { cwd });
  } catch (error) {
    if (!/--ahp-host|unrecogni[sz]ed flag/i.test(String(error?.message || error))) throw error;
    ahpHost = undefined;
    response = await execJson(execFileImpl, config.command, [...args, "--json"], { cwd });
  }
  const data = response?.data || response;
  const agentId = String(data?.id || data?.agent_id || data?.agentId || "").trim();
  const registeredProject = String(data?.project || project).trim();
  if (!agentId || registeredProject !== project) throw new Error("caco agent register returned no visiting-agent identity for the requested project");
  if (data.session_id != null && data.session_id !== sessionId) throw new Error("caco agent register returned a different session identity");
  return {
    agentId,
    project,
    sessionId,
    ...(config.runtimeAgentId ? { runtimeAgentId: config.runtimeAgentId } : {}),
    ...(ahpHost ? { ahpHost } : {}),
    registeredAt: now(),
    guidance: String(response?.guidance?.text || "").trim().slice(0, 16_000),
  };
}

/** The `cacophony` system prompt section: who this session is to Cacophony. */
export function identitySection() {
  return {
    key: "cacophony",
    async render(input, context) {
      let doc;
      try {
        doc = await input.read.snapshot(MODULE_STATE_DOC, MODULE, context);
      } catch {
        return undefined;
      }
      const identity = doc?.values?.identity;
      if (!identity?.agentId) return undefined;
      const head = `This session is the Cacophony visiting agent ${identity.agentId} in project ${identity.project}. Its shell has CACO_AGENT_ID and CACO_PROJECT set, so \`caco\` commands act as this agent.`;
      return identity.guidance ? `${head}\n\n${identity.guidance}` : head;
    },
  };
}

/** The module: section, commands and the auto-registration observer. */
export function createCacophonyModule({ env = process.env, settings, execFileImpl = execFile, now = () => Date.now() } = {}) {
  const config = resolveConfig(env, settings ?? readCacophonySettings(env));
  // Commands, run starts and host marks may overlap. Read the receipt *after* earlier
  // mutations finish (including an in-flight first registration), in this session only.
  const pending = new Map();
  const ordered = (fn) => async (...args) => {
    const { sessionId } = args.at(-1);
    const work = (pending.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(() => fn(...args));
    pending.set(sessionId, work);
    try { return await work; }
    finally { if (pending.get(sessionId) === work) pending.delete(sessionId); }
  };
  // When each session's host binding was last attempted in this process: an older caco cannot
  // bind, so the attempt is repeated after HOST_BIND_RETRY_MS (a caco update needs no restart).
  const rebound = new Map();
  // When an automatic request last failed, per session, directory and project: retried after
  // HOST_BIND_RETRY_MS, not on every run (Infinity: never, a refusal that will not change).
  const autoFailed = new Map();
  const askKey = (info, project) => [info.sessionId, info.cwd, project].join("\0");
  const noteFailure = (key, error) => autoFailed.set(key, isSettledRefusal(error) ? Infinity : now());

  /**
   * Bind a visitor this module registered before Cacophony routed by host (cacophony
   * bd-6cf22b): register again (same session and checkout, so the same identity) with the host.
   * The identity, with `ahpHost` when caco bound it.
   */
  const bindHost = async (scope, identity) => {
    rebound.set(scope.sessionId, now());
    const again = await registerVisiting({ config, project: identity.project, sessionId: scope.sessionId, cwd: scope.cwd, execFileImpl, now });
    if (again.agentId !== identity.agentId || !again.ahpHost) return identity;
    const bound = { ...identity, ahpHost: again.ahpHost };
    await scope.state.set("identity", bound);
    return bound;
  };
  const unbound = (identity, sessionId) =>
    Boolean(identity?.agentId) && identity.sessionId === sessionId && !identity.ahpHost && !identity.inherited;

  /**
   * Register (once at a time per session), keep the identity and set the session's variables.
   * With `infer` (the operator's command), a missing project comes from the checkout's git
   * remotes, and a project caco refuses for this checkout is replaced by the sole one its
   * remotes match; `note` then says so.
   */
  const register = async (scope, project, { infer = false } = {}) => {
    const { sessionId, state, env: sessionEnv, cwd } = scope;
    let identity = await state.get("identity");
    let note = "";
    // A receipt belongs to a session, not its mutable name or conversation.
    if (!identity?.agentId || identity.sessionId !== sessionId) {
      let sessionName;
      try {
        // Generic pi-daemon metadata API (bd-5fbc06), absent on older hosts.
        // Read live /name only; never use an auto title, env, or session ID.
        sessionName = await scope.getSessionName?.();
      } catch { /* Unavailable metadata leaves naming to Cacophony. */ }
      const attempt = (chosen) => registerVisiting({ config, project: chosen, sessionId, sessionName, cwd, execFileImpl, now });
      if (infer) {
        const registered = await registerInferringProject({
          requested: project,
          infer: () => inferVisitingProject({ run: (args) => execJson(execFileImpl, config.command, args, { cwd }), cwd, sessionId }),
          attempt,
        });
        identity = registered.result;
        note = registered.note;
      } else {
        identity = await attempt(project);
      }
      await state.set("identity", identity);
    }
    // Registered again (only the operator's command gets here once deregistered).
    if (await state.get("deregistered")) await state.set("deregistered", undefined);
    await sessionEnv.set({ CACO_AGENT_ID: identity.agentId, CACO_PROJECT: identity.project });
    if (await state.get("archivedVisitor")) await state.set("archivedVisitor", undefined);
    return { identity, note };
  };
  // Managed agents (or an operator-set identity) already have one in their environment.
  const preset = async (sessionEnv) => {
    const vars = (await sessionEnv?.get?.()) ?? {};
    return Boolean(vars.CACO_AGENT_ID) || Boolean(explicitCacophonyIdentity(env).agentId);
  };

  // Only a same-session receipt or a migrated visitor's session overrides are ours.
  // Never infer ownership from a profile variable or a receipt copied by a clone.
  const visitorOf = async (ctx) => {
    const identity = await ctx.state.get("identity");
    if (identity?.agentId) return identity.sessionId === ctx.sessionId ? identity : undefined;
    const vars = (await ctx.env.get?.()) ?? {};
    if (String(vars.CACO_AGENT_ID || "").startsWith("visiting-")) {
      return { agentId: String(vars.CACO_AGENT_ID), project: String(vars.CACO_PROJECT || "") };
    }
  };

  const remove = async (ctx, visitor, archive) => {
    const { agentId, project } = visitor;
    const known = await deregisterVisitor({
      run: (args) => execJson(execFileImpl, config.command, args, ctx.cwd ? { cwd: ctx.cwd } : {}),
      agentId,
    });
    // An archive is reversible, unlike /caco-agent-deregister. Do not resurrect a
    // registration Cacophony no longer knew, or assume the same id on a fresh register.
    if (archive) {
      if (known) await ctx.state.set("archivedVisitor", { sessionId: ctx.sessionId, agentId, project });
    } else {
      await ctx.state.set("deregistered", { agentId, project, at: now() });
      await ctx.state.set("archivedVisitor", undefined);
    }
    await ctx.state.set("identity", undefined);
    await ctx.env.set({ CACO_AGENT_ID: null, CACO_PROJECT: null });
    rebound.delete(ctx.sessionId);
    return known;
  };

  const archivedVisitor = async (ctx) => {
    const saved = await ctx.state.get("archivedVisitor");
    return saved?.sessionId === ctx.sessionId ? saved : undefined;
  };

  // A native (managed) agent's identity as the session's variables have it (pi-daemon 1.15's
  // env.all()), kept in the module's state for clients: pi-client's editor chips name the agent
  // (`cacophony▌router`), and clients never receive the variables themselves.
  const recordAgent = async (info) => {
    if (typeof info.env?.all !== "function") return;
    const agent = agentFromVariables(await info.env.all());
    const managed = agent === undefined || agent.agentId.startsWith("visiting-") ? undefined : agent;
    const kept = await info.state.get("agent");
    if (JSON.stringify(kept ?? null) !== JSON.stringify(managed ?? null)) await info.state.set("agent", managed);
  };

  const onStart = ordered(async (info) => {
    await recordAgent(info).catch(() => undefined);
    if (typeof info.env?.set !== "function") return;
    // The operator deregistered this session: neither a run nor its variables register it
    // again; only /caco-agent-register does.
    if (await info.state.get("deregistered") || await archivedVisitor(info)) return;
    // A session migrated from TUI Pi carries its visiting agent's identity in its variables
    // (pi-daemon's /migrate, bd-737651): it is that agent, as if registered here.
    const identity = await info.state.get("identity");
    const registered = identity?.agentId && identity.sessionId === info.sessionId;
    const vars = registered ? {} : ((await info.env.get?.()) ?? {});
    if (!registered) {
      const agentId = String(vars.CACO_AGENT_ID || "").trim();
      const project = String(vars.CACO_PROJECT || "").trim();
      if (agentId.startsWith("visiting-") && project) {
        await info.state.set("identity", { agentId, project, sessionId: info.sessionId, registeredAt: now(), guidance: "", inherited: true });
        return;
      }
    }
    // A visitor this module registered before Cacophony routed by host gets its host bound
    // (cacophony bd-6cf22b), so its messages reach this session. An older caco cannot bind:
    // the attempt is repeated at most every HOST_BIND_RETRY_MS, unless caco refused it for good.
    if (unbound(identity, info.sessionId)) {
      const key = askKey(info, identity.project);
      const last = rebound.get(info.sessionId);
      if (info.cwd && autoFailed.get(key) !== Infinity && (last === undefined || now() - last >= HOST_BIND_RETRY_MS)) {
        await bindHost(info, identity).catch((error) => noteFailure(key, error));
      }
      return;
    }
    // Automatic registration, on a session's first run (a session opened, cloned or moved
    // without a turn never registers): in the configured project (the worker's CACO_PROJECT or
    // CACOPHONY_PROJECT, agentUtils.cacophony.project, or the session's own variables), else the
    // one the checkout's git remotes match, as /caco-agent-register. A checkout no project
    // claims stays unregistered, and a refusal that will not change is not asked for again;
    // another failure is retried after HOST_BIND_RETRY_MS.
    if (!config.autoRegister) return;
    if (registered || (await preset(info.env))) return;
    const project = config.project || String(vars.CACO_PROJECT || vars.CACOPHONY_PROJECT || "").trim();
    if (!project && !info.cwd) return;
    const key = askKey(info, project);
    const failed = autoFailed.get(key);
    if (failed !== undefined && now() - failed < HOST_BIND_RETRY_MS) return;
    await register(info, project || undefined, { infer: true }).catch((error) => noteFailure(key, error));
  });

  return {
    extension: { name: "agent-utils-cacophony", sections: [identitySection()] },
    onArchive: ordered(async (ctx) => {
      if (config.disabled || await ctx.state.get("deregistered")) return;
      const visitor = await visitorOf(ctx);
      if (!visitor?.agentId.startsWith("visiting-") || !visitor.project) return;
      const current = (await ctx.env.all?.() ?? await ctx.env.get())?.CACO_AGENT_ID;
      if (current && current !== visitor.agentId) return;
      await remove(ctx, visitor, true);
    }),
    onUnarchive: ordered(async (ctx) => {
      if (config.disabled || await ctx.state.get("deregistered")) return;
      const saved = await archivedVisitor(ctx);
      if (!saved || await preset(ctx.env) || (await ctx.env.all?.())?.CACO_AGENT_ID) return;
      // Restore even a manually registered visitor, in its original project only.
      // Keep the marker on failure so /caco-runtime can explain how to retry.
      await register(ctx, saved.project);
    }),
    commands: {
      "caco-agent-register": {
        description: "Register this session as a Cacophony visiting agent; the project comes from the checkout's git remotes unless project=<name> is given",
        run: ordered(async (args, ctx) => {
          if (config.disabled) return ctx.notify("Cacophony is disabled here (DISABLE_PI_CACO or incognito).");
          if (typeof ctx.env?.set !== "function") return ctx.notify("/caco-agent-register needs pi-daemon 1.12 or later (per-session environment).");
          const text = String(args ?? "").trim();
          const match = /^project=([^\s=]+)$/.exec(text);
          if (text && !match) return ctx.notify("Usage: /caco-agent-register [project=<name>] (defaults to CACO_PROJECT or agentUtils.cacophony.project, else the project this checkout's git remotes match)");
          const project = match?.[1] || (await archivedVisitor(ctx))?.project || config.project;
          try {
            // A visitor registered here before host routing: bind it now, so its messages reach
            // this session (cacophony bd-6cf22b).
            const own = await ctx.state.get("identity");
            if (own?.agentId && own.sessionId === ctx.sessionId) {
              const identity = unbound(own, ctx.sessionId) && ctx.cwd ? await bindHost(ctx, own) : own;
              // The session's receipt wins over variables that need restoring.
              await ctx.env.set({ CACO_AGENT_ID: identity.agentId, CACO_PROJECT: identity.project });
              const lead = identity === own && own.ahpHost ? "Already the visiting agent" : "Visiting agent";
              return ctx.notify(`${lead} ${identity.agentId} in ${identity.project}: ${deliveryOf(identity)}.`);
            }
            // Variables a deregistered visitor left behind are not an identity.
            const left = await ctx.state.get("deregistered");
            if (!left && (await preset(ctx.env))) return ctx.notify("This session already has a Cacophony identity; use /caco-runtime.");
            const { identity, note } = await register(ctx, project, { infer: true });
            ctx.notify(`Registered as Cacophony visiting agent ${identity.agentId} in project ${identity.project}${note ? ` (${note})` : ""}.`);
          } catch (error) {
            ctx.notify(`Cacophony visiting-agent registration failed: ${error.message}`);
          }
        }),
      },
      "caco-agent-deregister": {
        description: "Remove this session's Cacophony visiting registration; it then stays unregistered until /caco-agent-register",
        run: ordered(async (args, ctx) => {
          if (String(args ?? "").trim()) return ctx.notify("Usage: /caco-agent-deregister");
          if (typeof ctx.env?.set !== "function") return ctx.notify("/caco-agent-deregister needs pi-daemon 1.12 or later (per-session environment).");
          const visitor = await visitorOf(ctx);
          if (!visitor) {
            if (await preset(ctx.env)) return ctx.notify("This session is a managed Cacophony agent: it is not deregistered here.");
            if (await ctx.state.get("deregistered")) return ctx.notify("Not registered, and it stays so until /caco-agent-register.");
            await ctx.state.set("deregistered", { at: now() });
            await ctx.state.set("archivedVisitor", undefined);
            return ctx.notify("Not registered; it now stays so (no automatic registration) until /caco-agent-register.");
          }
          let known;
          try {
            known = await remove(ctx, visitor, false);
          } catch (error) {
            return ctx.notify(`Cacophony deregistration failed: ${error.message}`);
          }
          ctx.notify(`Deregistered ${visitor.agentId}${visitor.project ? ` from ${visitor.project}` : ""}${known ? "" : " (Cacophony no longer knew it)"}; this session stays unregistered until /caco-agent-register.`);
        }),
      },
      "caco-runtime": {
        description: "Show this session's Cacophony identity",
        async run(_args, ctx) {
          const identity = await ctx.state.get("identity");
          const vars = (await ctx.env?.get?.()) ?? {};
          if (identity?.agentId) {
            const origin = identity.inherited ? "carried over by /migrate" : `registered ${new Date(identity.registeredAt).toISOString()}`;
            return ctx.notify(`visiting ${identity.agentId} in ${identity.project} (${origin}); ${deliveryOf(identity)}`);
          }
          const left = await ctx.state.get("deregistered");
          if (left) return ctx.notify(`not registered${left.agentId ? ` (was ${left.agentId}${left.project ? ` in ${left.project}` : ""}, deregistered ${new Date(left.at).toISOString()})` : ""}; it stays so until /caco-agent-register`);
          const saved = await archivedVisitor(ctx);
          if (saved && !vars.CACO_AGENT_ID) return ctx.notify(`not registered (archived ${saved.agentId} in ${saved.project}); unarchive restores it, or retry with /caco-agent-register`);
          if (vars.CACO_AGENT_ID) return ctx.notify(`managed ${vars.CACO_AGENT_ID} in ${vars.CACO_PROJECT ?? "?"} (environment)`);
          ctx.notify(config.disabled ? "disabled" : `not registered${config.autoRegister ? ` (registers on its next run, in ${config.project || vars.CACO_PROJECT || vars.CACOPHONY_PROJECT || "the project this checkout's git remotes match"})` : "; /caco-agent-register"}`);
        },
      },
    },
    /** Auto-registration on a session's first run; a native agent's identity, for clients. */
    observe(event, info) {
      if (event.type === "agent_start" && !config.disabled) return onStart(info);
    },
  };
}
