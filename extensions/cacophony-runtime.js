import { execFile } from "node:child_process";

import { readAgentSettings, agentSettingsPath } from "./pi-graphics/agent-io.js";
import {
  cacophonySessionId,
  clearCacophonyRuntimeIdentity,
  explicitCacophonyIdentity,
  getCacophonyRuntimeIdentity,
  isPiCacoDisabled,
  ownCacophonyRuntimeSession,
  setCacophonyRuntimeIdentity,
} from "./lib/cacophony-runtime.js";
import { deregisterVisitor, inferVisitingProject, registerInferringProject } from "./lib/cacophony-project.js";

export const CACO_VISITOR_ENTRY_TYPE = "agent-utils-cacophony-visitor";
export const CACO_VISITOR_MESSAGE_TYPE = "agent-utils-cacophony-registration";

function bool(value, fallback = false) {
  if (value == null || String(value).trim() === "") return fallback;
  return /^(1|true|yes|on|enabled)$/i.test(String(value).trim());
}

export function resolveCacophonyRuntimeConfig(env = process.env, settings = {}) {
  const persisted = settings?.agentUtils?.cacophony || settings?.cacophony || {};
  const explicit = explicitCacophonyIdentity(env);
  return {
    disabled: isPiCacoDisabled(env),
    autoRegister: bool(env.PI_CACO_AUTO_REGISTER, bool(persisted.autoRegister, false)),
    command: String(env.CACO_BIN || persisted.command || "caco"),
    project: explicit.project,
    explicitAgentId: explicit.agentId,
    // Explicit provenance supplied by the host/operator, NOT a managed Caco ID.
    // Classic Pi ExtensionContext does not expose Pi-Daemon's logical ID.
    runtimeAgentId: String(env.PI_CACO_RUNTIME_AGENT_ID || "").trim(),
  };
}

function execJson(execFileImpl, command, args, cwd) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, { cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { reject(new Error(String(stderr || stdout || error.message).trim())); return; }
      try { resolve(JSON.parse(String(stdout || "{}"))); }
      catch (error_) { reject(new Error(`invalid caco registration JSON: ${error_.message}`)); }
    });
  });
}

/**
 * What the session's receipts come to: the visitor to restore (`restored`), or that the
 * operator deregistered it since (`deregistered`: nothing registers it but /caco-agent-register).
 */
function visitorReceipt(entries, project, sessionId, runtimeAgentId) {
  let restored = null;
  let deregistered = false;
  for (const entry of entries || []) {
    if (entry?.type !== "custom" || entry.customType !== CACO_VISITOR_ENTRY_TYPE) continue;
    const data = entry.data;
    if (data?.sessionId !== sessionId) continue;
    if (data.status === "deregistered") {
      restored = null;
      deregistered = true;
    } else if (data.status === "registered" && String(data.project || "").trim() &&
        (!project || data.project === project) && String(data.agentId || "").trim() &&
        (data.runtimeAgentId || "") === runtimeAgentId) {
      restored = data;
      deregistered = false;
    }
  }
  return { restored, deregistered };
}

/** How long an automatic registration that failed waits before this session tries again. */
export const AUTO_RETRY_MS = 30 * 60_000;

export function createCacophonyRuntimeExtension({ env = process.env, settings, settingsPath, execFileImpl = execFile, now = () => Date.now() } = {}) {
  return function cacophonyRuntimeExtension(pi) {
    // Resolve inside the factory: a Pi-Daemon module import can be shared, but
    // each factory invocation runs in its own logical environment.
    const startupSettings = settings || readAgentSettings(settingsPath || agentSettingsPath()) || {};
    const config = resolveCacophonyRuntimeConfig(env, startupSettings);
    let active = null;
    let registration = null;
    // When an automatic registration last failed, per session and directory: not every run again.
    const autoFailed = new Map();
    const reset = () => {
      if (active) clearCacophonyRuntimeIdentity(active.sessionId, active);
      active = null;
      registration = null;
    };
    const activate = (ctx) => {
      const sessionId = cacophonySessionId(ctx);
      if (active?.sessionId !== sessionId) {
        reset();
        active = { sessionId };
        active.isCurrent = ownCacophonyRuntimeSession(sessionId, active);
      }
      return active;
    };
    const announce = (ctx, identity, guidance = "") => {
      const headline = `Registered as Cacophony visiting agent ${identity.agentId} in project ${identity.project}.`;
      // Cacophony's rendered `visiting` profile explains how visiting works;
      // the model receives it in full, the transcript shows one line.
      const content = guidance ? `${headline}\n\n${guidance}` : headline;
      pi.sendMessage?.({
        customType: CACO_VISITOR_MESSAGE_TYPE,
        content,
        display: true,
        details: { ...identity, visiting: true, guidance: Boolean(guidance) },
      }, { deliverAs: "nextTurn" });
      try { ctx.ui?.notify?.(headline, "info"); } catch {}
    };

    pi.registerMessageRenderer?.(CACO_VISITOR_MESSAGE_TYPE, (message, _options, theme) => ({
      render(width) {
        const first = String(message.content || "").split("\n")[0];
        const suffix = message.details?.guidance ? " · visiting guidance attached" : "";
        return [theme.fg("dim", `${first}${suffix}`.slice(0, width))];
      },
      invalidate() {},
    }));

    // pi-daemon's /migrate (bd-737651): the migrated session keeps this session's identity.
    pi.events?.on?.("pi-durable:migrate", (event) => {
      if (!active || typeof event?.carry !== "function") return;
      const identity = getCacophonyRuntimeIdentity(env, active.sessionId);
      if (identity.disabled || !identity.agentId || !identity.project) return;
      event.carry({ CACO_AGENT_ID: identity.agentId, CACO_PROJECT: identity.project });
    });

    const receiptOf = (ctx, project, sessionId) => {
      let entries = [];
      try { entries = ctx.sessionManager?.getBranch?.() || []; } catch {}
      return visitorReceipt(entries, project, sessionId, config.runtimeAgentId);
    };
    const deregisteredHere = (ctx) => receiptOf(ctx, config.project, cacophonySessionId(ctx)).deregistered;

    pi.registerCommand("caco-runtime", {
      description: "Show Agent Utils Cacophony identity/registration state.",
      handler: async (_args, ctx) => {
        activate(ctx);
        const identity = getCacophonyRuntimeIdentity(env, ctx);
        const status = identity.disabled
          ? "disabled by DISABLE_PI_CACO"
          : identity.agentId
            ? `${identity.visiting ? "visiting" : "managed"} ${identity.agentId} in ${identity.project} (${identity.source})`
            : registration
              ? "visiting registration in progress"
              : deregisteredHere(ctx)
                ? "deregistered; it stays unregistered until /caco-agent-register"
                : `unregistered; auto-registration ${config.autoRegister ? `on (on the first run, in ${config.project || "the project this checkout's git remotes match"})` : "off"}; use /caco-agent-register`;
        ctx.ui?.notify?.(`caco-runtime: ${status}`, "info");
      },
    });

    // `restoreOnly` (a session starting): restore this session's own receipt, register nothing.
    // Automatic registration waits for the session's first run, so sessions opened, switched to,
    // forked or moved without a turn never become visiting agents.
    const ensureRegistration = (ctx, { manual = false, project: requestedProject, restoreOnly = false } = {}) => {
      const owner = activate(ctx);
      if (config.disabled || isPiCacoDisabled(env)) {
        if (manual) ctx.ui?.notify?.("Cacophony integration disabled by DISABLE_PI_CACO; unset it to allow registration. To disable only boot registration, use PI_CACO_AUTO_REGISTER=0 instead.", "warning");
        return;
      }
      const existing = getCacophonyRuntimeIdentity(env, ctx);
      if (existing.agentId) {
        if (manual) ctx.ui?.notify?.(`Already registered as ${existing.agentId} in ${existing.project}.`, "info");
        return;
      }
      const project = requestedProject || config.project;
      const sessionId = owner.sessionId;
      if (!sessionId) {
        if (manual || (config.autoRegister && !restoreOnly)) ctx.ui?.notify?.("Cacophony registration requires the current Pi sessionManager.getSessionId(); inherited session environment is not a safe fallback.", "warning");
        return;
      }

      const { restored, deregistered } = receiptOf(ctx, project, sessionId);
      if (restored) {
        setCacophonyRuntimeIdentity({ ...restored, source: "session", visiting: true }, sessionId, owner);
        if (manual) ctx.ui?.notify?.(`Restored visiting agent ${restored.agentId} in ${restored.project}.`, "info");
        return;
      }
      if (restoreOnly) return;
      // Without a configured project, both infer the one the checkout's git remotes match
      // (registerInferringProject); automatically, a checkout matching none stays unregistered,
      // silently, and a failure waits AUTO_RETRY_MS before this session tries again.
      // The operator deregistered this session: only /caco-agent-register registers it again.
      if (!manual && (!config.autoRegister || deregistered)) return;
      const failureKey = `${sessionId}\0${ctx.cwd ?? ""}`;
      if (!manual) {
        const failed = autoFailed.get(failureKey);
        if (failed !== undefined && now() - failed < AUTO_RETRY_MS) return;
      }
      if (registration) {
        if (registration.project !== project && manual) ctx.ui?.notify?.(`Registration is already in progress for ${registration.project}; wait before choosing another project.`, "warning");
        return registration.promise;
      }

      const pending = { project: project || "this checkout's project" };
      registration = pending;
      const current = () => active === owner && owner.isCurrent() && registration === pending &&
        cacophonySessionId(ctx) === sessionId && !isPiCacoDisabled(env);
      const argsFor = (chosen) => {
        const args = ["agent", "register", "--project", chosen, "--session-id", sessionId];
        // Pi's /name metadata, read at registration time from this live runtime.
        // An absent name is not the session UUID, external ID, or inherited env.
        try {
          const name = pi.getSessionName?.();
          if (typeof name === "string" && name.trim()) args.push("--session-name", name.trim());
        } catch { /* Older/unavailable metadata leaves naming to Cacophony. */ }
        if (config.runtimeAgentId) args.push("--runtime-agent-id", config.runtimeAgentId);
        args.push("--json");
        return args;
      };
      const run = (args) => execJson(execFileImpl, config.command, args, ctx.cwd);
      const attempt = (chosen) => run(argsFor(chosen));
      let inferring = false;
      pending.promise = registerInferringProject({
        requested: project,
        infer: () => { inferring = true; return inferVisitingProject({ run, cwd: ctx.cwd, sessionId }); },
        attempt,
      })
        .then(({ result: response, project: chosen, note }) => {
          if (!current()) return null;
          const data = response?.data || response;
          const agentId = String(data?.id || data?.agent_id || data?.agentId || "").trim();
          const registeredProject = String(data?.project || chosen).trim();
          if (!agentId || registeredProject !== chosen) throw new Error("caco agent register returned no durable visiting-agent identity for the requested project");
          if (data.session_id != null && data.session_id !== sessionId) throw new Error("caco agent register returned a different session identity");
          if (data.runtime_agent_id != null && data.runtime_agent_id !== config.runtimeAgentId) throw new Error("caco agent register returned a different runtime identity");
          const identity = { version: 2, status: "registered", agentId, project: chosen, sessionId, runtimeAgentId: config.runtimeAgentId, registeredAt: Date.now() };
          if (!setCacophonyRuntimeIdentity({ ...identity, source: "registration", visiting: true }, sessionId, owner)) return null;
          pi.appendEntry?.(CACO_VISITOR_ENTRY_TYPE, identity);
          if (note) { try { ctx.ui?.notify?.(`Cacophony project ${chosen}: ${note}.`, "info"); } catch {} }
          announce(ctx, identity, String(response?.guidance?.text || "").trim());
          try { pi.events?.emit?.("agent-utils:cacophony-identity", { ...identity, visiting: true }); } catch {}
          return identity;
        })
        .catch((error) => {
          if (!manual) autoFailed.set(failureKey, now());
          // A checkout no project claims is simply not a visitor, unless asked.
          const unclaimed = inferring && /no configured Cacophony project matches|no project can be inferred/.test(String(error?.message || error));
          if (current() && (manual || !unclaimed)) {
            try { ctx.ui?.notify?.(`Cacophony visiting-agent registration failed: ${error?.message || String(error)}`, "warning"); } catch {}
          }
          return null;
        })
        .finally(() => { if (registration === pending) registration = null; });
      return pending.promise;
    };

    pi.registerCommand("caco-agent-register", {
      description: "Register this session as a Cacophony visiting agent; the project comes from the checkout's git remotes unless project=<name> is given.",
      handler: async (args, ctx) => {
        const text = String(args || "").trim();
        const match = /^project=([^\s=]+)$/.exec(text);
        if (text && !match) {
          ctx.ui?.notify?.("Usage: /caco-agent-register [project=<name>] (defaults to CACO_PROJECT or CACOPHONY_PROJECT, else the project this checkout's git remotes match)", "warning");
          return;
        }
        await ensureRegistration(ctx, { manual: true, project: match?.[1] });
      },
    });

    // The operator's command only: no tool removes a registration.
    pi.registerCommand("caco-agent-deregister", {
      description: "Remove this session's Cacophony visiting registration; it then stays unregistered until /caco-agent-register.",
      handler: async (args, ctx) => {
        const say = (text, level = "info") => { try { ctx.ui?.notify?.(text, level); } catch {} };
        if (String(args || "").trim()) return say("Usage: /caco-agent-deregister", "warning");
        const owner = activate(ctx);
        if (config.disabled || isPiCacoDisabled(env)) return say("Cacophony integration disabled by DISABLE_PI_CACO; there is no registration to remove.", "warning");
        // A registration in flight finishes first: its visitor is then removed.
        if (registration?.promise) await registration.promise.catch(() => null);
        const sessionId = owner.sessionId;
        if (!sessionId) return say("Cacophony deregistration requires the current Pi sessionManager.getSessionId().", "warning");
        const identity = getCacophonyRuntimeIdentity(env, ctx);
        // A managed agent (or an operator-set identity) is Cacophony's own to stop.
        if (identity.agentId && !identity.visiting) return say("This session is a managed Cacophony agent: it is not deregistered here.", "warning");
        const mark = (visitor = {}) => pi.appendEntry?.(CACO_VISITOR_ENTRY_TYPE, { version: 2, status: "deregistered", ...visitor, sessionId, runtimeAgentId: config.runtimeAgentId, deregisteredAt: now() });
        if (!identity.agentId) {
          if (receiptOf(ctx, config.project, sessionId).deregistered) return say("Not registered, and it stays so until /caco-agent-register.");
          mark();
          return say("Not registered; it now stays so (no automatic registration) until /caco-agent-register.");
        }
        let known;
        try {
          known = await deregisterVisitor({ run: (argv) => execJson(execFileImpl, config.command, argv, ctx.cwd), agentId: identity.agentId });
        } catch (error) {
          return say(`Cacophony deregistration failed: ${error?.message || String(error)}`, "warning");
        }
        if (active !== owner || !owner.isCurrent()) return;
        mark({ agentId: identity.agentId, project: identity.project });
        clearCacophonyRuntimeIdentity(sessionId, owner);
        // The session's custody stays with this runtime, for a later /caco-agent-register.
        owner.isCurrent = ownCacophonyRuntimeSession(sessionId, owner);
        try { pi.events?.emit?.("agent-utils:cacophony-identity", { agentId: "", project: "", sessionId, visiting: false, deregistered: true }); } catch {}
        say(`Deregistered ${identity.agentId} from ${identity.project}${known ? "" : " (Cacophony no longer knew it)"}; this session stays unregistered until /caco-agent-register.`);
      },
    });

    // Successful switches/new sessions/forks provide the fresh context. Do not
    // clear on before_* events: another extension can cancel the transition.
    pi.on("session_start", (_event, ctx) => { void ensureRegistration(ctx, { restoreOnly: true }); });
    // The first run is the session's first activity: register then (and on later runs while
    // unregistered), never merely for starting.
    pi.on("agent_start", (_event, ctx) => { void ensureRegistration(ctx); });
    pi.on("session_shutdown", reset);
  };
}

export default createCacophonyRuntimeExtension();
