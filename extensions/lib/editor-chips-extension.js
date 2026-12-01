// Editor chips extension factory (host-independent core). The Pi entry point
// is extensions/editor-chips.js, which supplies the running Pi's CustomEditor.
import { LOOPS_EVENT, LOOPS_REQUEST, nextLoopIn, shortDuration } from "./loop-indicator.js";
import { GIT_EVENT, GIT_REQUEST } from "./git-indicator.js";
import { CONTEXT_LIMIT_DOC, CONTEXT_LIMIT_KEY, branchContextLimit, storedLimit } from "./context-limit.js";
import { CACOPHONY_STATE_ADDRESS, runtimeAgentChip, stateAgentChip } from "./agent-chip.js";
import { GIT_STATE_DOC } from "./git-indicator.js";
import { LANE_STATE_KEY, normalizeLane } from "./fork-lane.js";
import { createLaneReader } from "./fork-lane-extension.js";
import { onCacophonyRuntimeIdentity } from "./cacophony-runtime.js";
import { readAgentSettings, agentSettingsPath } from "../pi-graphics/agent-io.js";
import { clampRenderedLineToWidth, clampRenderedRowsToWidth } from "../pi-graphics/ansi-width.js";
import { getOrCreateEditorChromeRegistry } from "../pi-graphics/fullscreen-contract.js";
import { subscribeSpeechIndicator } from "./speech-indicator.js";
import {
  buildEditorChipRails,
  editorBorderInfo,
  editorChipFieldSet,
  parseMcpCount,
  prettyDirectory,
  replaceEditorRails,
  resolveEditorChipsConfig,
  stripAnsi,
  summarizeUsage,
} from "./editor-chips.js";

function parseNumstat(output) {
  let additions = 0;
  let deletions = 0;
  for (const line of String(output || "").split(/\r?\n/)) {
    const [added, removed] = line.split(/\s+/, 3);
    if (/^\d+$/.test(added || "")) additions += Number(added);
    if (/^\d+$/.test(removed || "")) deletions += Number(removed);
  }
  return { additions, deletions };
}

function sanitizeStatus(text) {
  return String(text || "").replace(/[\r\n]+/g, " ").trim();
}

const STATUS_FAILURE = /\b(?:unconfigured|errors?|fail(?:ed|ure|ing)?|unavailable|invalid|blocked|denied)\b/i;

/** Redraw the loops chip's countdown this often while any session has loops. */
const LOOPS_REDRAW_MS = 30_000;
/** Ask for a session's loops at most this often (loop-client publishes changes as they happen). */
const LOOPS_REQUEST_MS = 10_000;
/** How often a pane's chips ask pi-git's client part for its session's git state. */
const GIT_REQUEST_MS = 10_000;

/** How old a directory's git branch and diff may be before it is read again. */
const GIT_STALE_MS = 15_000;
/** Directories whose git is remembered at once. */
const GIT_DIRECTORIES = 64;

export function createEditorChipsExtension({ settings, env = process.env, host } = {}) {
  const startupSettings = settings || readAgentSettings(agentSettingsPath()) || {};
  const config = resolveEditorChipsConfig(startupSettings, env);
  const configuredFields = editorChipFieldSet(config);
  const hiddenStatuses = new Set(config.hiddenStatuses);

  return function editorChipsExtension(pi) {
    if (!config.enabled) return;

    // CustomEditor must be the RUNNING Pi's class (keybindings, abort, focus
    // and hardware-cursor behaviour live there). The Pi entry
    // (extensions/editor-chips.js) injects it from lib/pi-host.js, whose static
    // import Pi's extension loader maps to Pi's own module — no reflection over
    // the live tree. Tests inject a stand-in.
    const CustomEditor = typeof host?.CustomEditor === "function" ? host.CustomEditor : null;
    const customEditorSource = host?.source || (CustomEditor ? "injected" : "unavailable");
    const loadCustomEditor = async () => CustomEditor;

    const state = {
      // Git's branch and diff per directory: pi-client draws several sessions at once (each
      // pane's chips are its own directory's), TUI Pi one.
      git: new Map(),
      refreshingGit: new Set(),
      // Sessions' git state as their host reads it (pi-git's git.mjs, through git-client.js in
      // pi-client): preferred to running git here, which a remote session's directory is not on.
      hostGit: new Map(),
      gitRequests: new Map(),
      gitUnsubscribe: null,
      // Each session's live loops (loop.mjs's client part publishes them), and when we last asked.
      loops: new Map(),
      loopRequests: new Map(),
      // Each session's /context limit: pi-client follows the daemon module's state; TUI Pi reads
      // the session's branch (cached by its length).
      contextLimits: new Map(),
      branchLimit: { length: -1, last: undefined, limit: null },
      loopTimer: null,
      loopsUnsubscribe: null,
      footerData: null,
      tui: null,
      editorRegistry: null,
      editorLease: null,
      footerFactory: null,
      originalSetFooter: null,
      originalSetFooterRaw: null,
      patchedSetFooter: null,
      footerUi: null,
      timers: new Set(),
      stopped: false,
      speech: null,
      speechUnsubscribe: null,
      // pi-client: each session's cacophony module state (its agent's identity), followed while
      // its pane is drawn. TUI Pi: a registration redraws the chips.
      agents: new Map(),
      agentUnsubscribe: null,
      // Each session's fork lane (bd-fd98a3): pi-client follows pi-git's module state; TUI Pi
      // reads its branch's role note.
      lanes: new Map(),
      statusCtx: null,
      reportedStatusFailures: new Set(),
    };

    // Hidden footer statuses are quiet while healthy; a failure is shown once.
    const reportHiddenFailure = (key, text) => {
      const id = `${key}\0${text}`;
      if (state.reportedStatusFailures.has(id) || !STATUS_FAILURE.test(text)) return;
      state.reportedStatusFailures.add(id);
      const ctx = state.statusCtx;
      queueMicrotask(() => {
        if (state.stopped || state.statusCtx !== ctx) return;
        try { ctx?.ui?.notify?.(text, "warning"); } catch {}
      });
    };

    const subscribeSpeech = () => {
      if (state.speechUnsubscribe || (!configuredFields.has("speech") && !configuredFields.has("meter"))) return;
      state.speechUnsubscribe = subscribeSpeechIndicator(pi, (speech) => {
        state.speech = speech;
        try { state.tui?.requestRender?.(); } catch {}
      }, { accept: () => !state.stopped && Boolean(state.editorLease) && configuredFields.has("speech") });
    };

    // The directory a ctx is in now: read before any await, as pi-client's ctx follows the pane
    // being drawn.
    const cwdOf = (ctx) => {
      try { return String(ctx?.cwd || process.cwd()); } catch { return process.cwd(); }
    };

    const sessionIdOf = (ctx) => {
      try { const id = ctx?.sessionManager?.getSessionId?.(); return id ? String(id) : undefined; } catch { return undefined; }
    };

    // The session's git state from its host, when pi-git publishes it; asked for now and then.
    const hostGitFor = (ctx) => {
      const sessionId = sessionIdOf(ctx);
      if (!sessionId || typeof pi.events?.emit !== "function") return undefined;
      const asked = state.gitRequests.get(sessionId) || 0;
      if (Date.now() - asked > GIT_REQUEST_MS) {
        state.gitRequests.set(sessionId, Date.now());
        while (state.gitRequests.size > GIT_DIRECTORIES) state.gitRequests.delete(state.gitRequests.keys().next().value);
        try { pi.events.emit(GIT_REQUEST, { sessionId }); } catch {}
      }
      return state.hostGit.get(sessionId);
    };

    const subscribeHostGit = () => {
      if (state.gitUnsubscribe || typeof pi.events?.on !== "function") return;
      if (!configuredFields.has("branch") && !configuredFields.has("diff")) return;
      state.gitUnsubscribe = pi.events.on(GIT_EVENT, (data) => {
        if (state.stopped || !data?.sessionId || !data.workspace || typeof data.workspace !== "object") return;
        state.hostGit.delete(String(data.sessionId));
        state.hostGit.set(String(data.sessionId), data.workspace);
        while (state.hostGit.size > GIT_DIRECTORIES) state.hostGit.delete(state.hostGit.keys().next().value);
        try { state.tui?.requestRender?.(); } catch {}
      });
    };
    subscribeHostGit();

    const refreshGit = async (ctx) => {
      // Its host reads this session's git (pi-git): none here.
      const sessionId = sessionIdOf(ctx);
      if (sessionId && state.hostGit.has(sessionId)) return;
      const cwd = cwdOf(ctx);
      if (state.refreshingGit.has(cwd)) return;
      state.refreshingGit.add(cwd);
      const previous = state.git.get(cwd);
      try {
        const [branch, diff] = await Promise.all([
          pi.exec("git", ["branch", "--show-current"], { timeout: 4000, cwd }),
          pi.exec("git", ["diff", "--numstat", "HEAD", "--"], { timeout: 4000, cwd }),
        ]);
        const inGitRepo = branch?.code === 0 && Boolean(String(branch.stdout || "").trim());
        const counts = inGitRepo && diff?.code === 0 ? parseNumstat(diff.stdout) : { additions: 0, deletions: 0 };
        state.git.set(cwd, { at: Date.now(), inGitRepo, branch: inGitRepo ? String(branch.stdout || "").trim() : "", ...counts });
      } catch {
        // A non-git directory, one not on this machine, or a transient failure: the last stable
        // data, else none, until it is stale again.
        state.git.set(cwd, { ...(previous || { inGitRepo: false, branch: "", additions: 0, deletions: 0 }), at: Date.now() });
      } finally {
        state.refreshingGit.delete(cwd);
        while (state.git.size > GIT_DIRECTORIES) state.git.delete(state.git.keys().next().value);
        try { state.tui?.requestRender?.(); } catch {}
      }
    };

    // The loops chip: loop-client publishes each session's loops; the countdown is redrawn
    // every 30 s while any session has loops.
    const subscribeLoops = () => {
      if (state.loopsUnsubscribe || !configuredFields.has("loops") || typeof pi.events?.on !== "function") return;
      state.loopsUnsubscribe = pi.events.on(LOOPS_EVENT, (data) => {
        if (state.stopped || !data?.sessionId) return;
        state.loops.set(String(data.sessionId), Array.isArray(data.loops) ? data.loops : []);
        const any = [...state.loops.values()].some((loops) => loops.length > 0);
        if (any && !state.loopTimer) {
          state.loopTimer = setInterval(() => { try { state.tui?.requestRender?.(); } catch {} }, LOOPS_REDRAW_MS);
          state.loopTimer.unref?.();
        } else if (!any && state.loopTimer) {
          clearInterval(state.loopTimer);
          state.loopTimer = null;
        }
        try { state.tui?.requestRender?.(); } catch {}
      });
    };
    subscribeLoops();

    // The loops of the session this ctx draws: asked for (now and then), the count and next.
    // A session's /context limit (agent-utils' context-limit), or null. pi-client: the daemon
    // module's per-session state, followed once per session (at most 64 at once); TUI Pi: the
    // session branch's last limit entry, read again only when the branch grows.
    const contextLimitFor = (ctx) => {
      if (typeof ctx?.chord?.watchDocument === "function") {
        const sessionId = sessionIdOf(ctx);
        if (!sessionId) return null;
        let entry = state.contextLimits.get(sessionId);
        if (entry === undefined) {
          entry = { limit: null, stop: undefined, stopped: false };
          state.contextLimits.set(sessionId, entry);
          while (state.contextLimits.size > GIT_DIRECTORIES) {
            const [oldest, gone] = state.contextLimits.entries().next().value;
            state.contextLimits.delete(oldest);
            gone.stopped = true;
            gone.stop?.();
          }
          const followed = entry;
          Promise.resolve()
            .then(() => ctx.chord.watchDocument(CONTEXT_LIMIT_DOC, (value) => {
              if (followed.stopped) return;
              const limit = storedLimit(value?.values?.[CONTEXT_LIMIT_KEY]);
              if (limit === followed.limit) return;
              followed.limit = limit;
              try { state.tui?.requestRender?.(); } catch {}
            }))
            .then((stop) => { if (followed.stopped) stop?.(); else followed.stop = stop; }, () => { if (state.contextLimits.get(sessionId) === followed) state.contextLimits.delete(sessionId); });
        }
        return entry.limit;
      }
      let entries = [];
      try { entries = ctx?.sessionManager?.getBranch?.() || []; } catch {}
      const cached = state.branchLimit;
      if (cached.length !== entries.length || cached.last !== entries.at(-1)) {
        state.branchLimit = { length: entries.length, last: entries.at(-1), limit: branchContextLimit(entries) };
      }
      return state.branchLimit.limit;
    };

    const loopsFor = (ctx) => {
      if (!configuredFields.has("loops")) return { loopsCount: 0 };
      let sessionId;
      try { sessionId = ctx?.sessionManager?.getSessionId?.(); } catch {}
      if (!sessionId) return { loopsCount: 0 };
      sessionId = String(sessionId);
      const asked = state.loopRequests.get(sessionId) || 0;
      if (Date.now() - asked > LOOPS_REQUEST_MS) {
        state.loopRequests.set(sessionId, Date.now());
        try { pi.events?.emit?.(LOOPS_REQUEST, { sessionId }); } catch {}
      }
      const loops = state.loops.get(sessionId) || [];
      const next = nextLoopIn(loops);
      return { loopsCount: loops.length, ...(next === undefined ? {} : { loopsNext: shortDuration(next) }) };
    };

    // The agent chip's identity for the session this ctx draws: TUI Pi's own, or (pi-client, whose
    // ctx has chord) what the session's cacophony module keeps, followed from its first draw.
    const showsAgent = configuredFields.has("directory") || configuredFields.has("agent");
    const agentFor = (ctx) => {
      if (!showsAgent) return undefined;
      if (typeof ctx?.chord?.watchDocument !== "function") {
        try { return runtimeAgentChip(env, ctx); } catch { return undefined; }
      }
      const sessionId = sessionIdOf(ctx);
      if (!sessionId) return undefined;
      let entry = state.agents.get(sessionId);
      if (entry === undefined) {
        const followed = (entry = { doc: undefined, stop: undefined, stopped: false });
        state.agents.set(sessionId, followed);
        while (state.agents.size > GIT_DIRECTORIES) {
          const [oldest, gone] = state.agents.entries().next().value;
          state.agents.delete(oldest);
          gone.stopped = true;
          try { gone.stop?.(); } catch {}
        }
        // Bound to the pane this ctx draws now; a host without the module never sends one.
        Promise.resolve(ctx.chord.watchDocument({ ...CACOPHONY_STATE_ADDRESS }, (value) => {
          if (followed.stopped) return;
          followed.doc = value;
          try { state.tui?.requestRender?.(); } catch {}
        })).then((stop) => {
          if (followed.stopped) { try { stop?.(); } catch {} } else followed.stop = stop;
        }, () => {});
      }
      return stateAgentChip(entry.doc, sessionId);
    };

    // The lane chip's lane for the session this ctx draws: TUI Pi's branch (its role note), or
    // (pi-client) what pi-git keeps in the session's module state, followed from its first draw.
    const showsLane = configuredFields.has("lane");
    const branchLane = createLaneReader();
    const laneFor = (ctx) => {
      if (!showsLane) return undefined;
      if (typeof ctx?.chord?.watchDocument !== "function") return branchLane(ctx);
      const sessionId = sessionIdOf(ctx);
      if (!sessionId) return undefined;
      let entry = state.lanes.get(sessionId);
      if (entry === undefined) {
        const followed = (entry = { lane: undefined, stop: undefined, stopped: false });
        state.lanes.set(sessionId, followed);
        while (state.lanes.size > GIT_DIRECTORIES) {
          const [oldest, gone] = state.lanes.entries().next().value;
          state.lanes.delete(oldest);
          gone.stopped = true;
          try { gone.stop?.(); } catch {}
        }
        Promise.resolve(ctx.chord.watchDocument({ ...GIT_STATE_DOC }, (value) => {
          if (followed.stopped) return;
          const lane = normalizeLane(value?.values?.[LANE_STATE_KEY]);
          if (JSON.stringify(lane) === JSON.stringify(followed.lane)) return;
          followed.lane = lane;
          try { state.tui?.requestRender?.(); } catch {}
        })).then((stop) => {
          if (followed.stopped) { try { stop?.(); } catch {} } else followed.stop = stop;
        }, () => {});
      }
      return entry.lane;
    };

    const valuesFor = (ctx) => {
      // The session's git as its host reads it (pi-git), else this ctx's directory's, refreshed
      // when missing or stale.
      const hosted = hostGitFor(ctx);
      const git = hosted
        ? { inGitRepo: hosted.repo === true, branch: hosted.branch || (hosted.oid ? String(hosted.oid).slice(0, 8) : ""), additions: Number(hosted.additions) || 0, deletions: Number(hosted.deletions) || 0 }
        : state.git.get(cwdOf(ctx));
      if (!hosted && (!git || Date.now() - git.at > GIT_STALE_MS)) void refreshGit(ctx);
      let footerBranch = "";
      let statuses = new Map();
      try { footerBranch = state.footerData?.getGitBranch?.() || ""; } catch {}
      try { statuses = state.footerData?.getExtensionStatuses?.() || statuses; } catch {}
      const usage = (() => {
        try { return ctx.getContextUsage?.() || {}; } catch { return {}; }
      })();
      // The whole conversation's spend: pi-client's ledger (it may load only a long conversation's
      // newest entries), else the entries' (TUI Pi has them all).
      const totals = (() => {
        try {
          const ledger = ctx.sessionUsage?.();
          if (ledger && Number.isFinite(Number(ledger.cost))) return { cost: Number(ledger.cost) };
          return summarizeUsage(ctx.sessionManager?.getEntries?.() || ctx.sessionManager?.getBranch?.() || []);
        } catch { return { cost: 0 }; }
      })();
      const contextMax = Number(usage.contextWindow ?? usage.contextWindowSize ?? ctx.model?.contextWindow ?? 0);
      const contextTokens = Number(usage.tokens ?? usage.contextTokens ?? 0);
      const windowPct = Number(usage.percent ?? usage.usedPercentage ?? (contextMax > 0 ? (contextTokens / contextMax) * 100 : 0));
      // A /context limit, else the limit the client says the conversation compacts at (pi-client:
      // one set for its model in the profile's compaction settings, or its own): the share of it,
      // and the chip says the limit, not the model's window.
      const compactAt = Number(usage.compactAt ?? 0);
      const contextLimit = contextLimitFor(ctx) || (compactAt > 0 && compactAt < contextMax ? compactAt : 0);
      const used = contextTokens > 0 ? contextTokens : (windowPct / 100) * contextMax;
      const contextPct = contextLimit > 0 ? (used / contextLimit) * 100 : windowPct;
      const provider = String(ctx.model?.provider || "model");
      return {
        provider,
        model: String(ctx.model?.id || "n/a"),
        effort: String(pi.getThinkingLevel?.() || ctx.thinkingLevel || "off").toLowerCase(),
        mcpCount: parseMcpCount(statuses),
        // The speech chip in its own session's pane only (pi-client's splits); none named: any.
        speech: (() => {
          const speech = state.speech;
          if (!speech?.sessionId) return speech;
          let sessionId;
          try { sessionId = ctx.sessionManager?.getSessionId?.(); } catch {}
          return sessionId === undefined || String(sessionId) === speech.sessionId ? speech : null;
        })(),
        cost: totals.cost,
        // pi-client's own: how the conversation's newest requests read the prompt cache.
        cache: (() => {
          try { return ctx.cacheStats?.(); } catch { return undefined; }
        })(),
        subscription: provider === "github-copilot" || provider === "kimi-coding",
        contextPct: Number.isFinite(contextPct) ? contextPct : 0,
        contextMax: Number.isFinite(contextMax) ? contextMax : 0,
        contextLimit: contextLimit > 0 ? contextLimit : 0,
        // Under ~ by the session's host's home (pi-client's ctx.home: a session on another host),
        // else this machine's.
        directory: prettyDirectory(ctx.cwd || process.cwd(), ctx.home || env.HOME || env.USERPROFILE),
        agent: agentFor(ctx),
        lane: laneFor(ctx),
        branch: footerBranch || git?.branch || "",
        inGitRepo: Boolean(git?.inGitRepo) || Boolean(footerBranch),
        additions: git?.additions || 0,
        deletions: git?.deletions || 0,
        ...loopsFor(ctx),
      };
    };

    const installFooter = (ctx) => {
      if (!config.hideFooter || typeof ctx.ui?.setFooter !== "function") return false;
      const factory = (tui, theme, footerData) => {
        state.footerData = footerData;
        state.tui ||= tui;
        const unsubscribe = (() => {
          try { return footerData?.onBranchChange?.(() => tui.requestRender()); } catch { return null; }
        })();
        return {
          __agentUtilsEditorChipsFooter: true,
          dispose() { try { unsubscribe?.(); } catch {} },
          invalidate() {},
          render(width) {
            state.footerData = footerData;
            const statuses = (() => {
              try { return [...(footerData?.getExtensionStatuses?.() || new Map()).entries()]; } catch { return []; }
            })().flatMap(([key, value]) => {
              const text = sanitizeStatus(value);
              if (!text) return [];
              if (hiddenStatuses.has(key)) { reportHiddenFailure(key, text); return []; }
              return [text];
            }).filter((text) => !/(?:\bMCP\s*:?\s*\(?\s*\d+|🔌\s*MCP)/i.test(text));
            if (statuses.length === 0) return [];
            const line = theme.fg("dim", statuses.join(" "));
            return [clampRenderedLineToWidth(line, width)];
          },
        };
      };
      factory.__agentUtilsEditorChipsFooter = true;
      state.footerFactory = factory;
      state.footerUi = ctx.ui;
      state.statusCtx = ctx;
      if (!state.originalSetFooter) {
        const staleOriginal = ctx.ui.setFooter.__agentUtilsEditorChipsOriginal;
        if (typeof staleOriginal === "function") ctx.ui.setFooter = staleOriginal;
        state.originalSetFooterRaw = ctx.ui.setFooter;
        state.originalSetFooter = state.originalSetFooterRaw.bind(ctx.ui);
        state.patchedSetFooter = function (next, ...rest) {
          if (next?.__agentUtilsEditorChipsFooter) return state.originalSetFooter(next, ...rest);
          // Keep later core/status extensions from restoring the redundant
          // default footer while hideFooter is active. Their status values still
          // flow through the shared FooterData provider consumed by our chips.
          return state.originalSetFooter(state.footerFactory, ...rest);
        };
        state.patchedSetFooter.__agentUtilsEditorChipsFooterGuard = true;
        state.patchedSetFooter.__agentUtilsEditorChipsOriginal = state.originalSetFooterRaw;
        ctx.ui.setFooter = state.patchedSetFooter;
      }
      state.originalSetFooter(factory);
      return true;
    };

    const installSurfaces = (ctx) => {
      if (typeof CustomEditor !== "function" || typeof ctx.ui?.setEditorComponent !== "function") return false;
      state.editorRegistry = getOrCreateEditorChromeRegistry(ctx.ui, {
        defaultFactory: (tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings),
      });
      state.editorLease = state.editorRegistry?.acquire({
        owner: "editor-chips",
        priority: 20,
        decorate(base, { tui, theme }) {
          state.tui = tui;
          if (!base || typeof base.render !== "function") return base;
          // Preserve the exact host editor object. Pi routes global abort,
          // key-release, focus and hardware-cursor behavior through that full
          // component; a proxy-shaped partial wrapper can break Escape/Ctrl-C.
          if (!base.__agentUtilsEditorChipsRender) {
            const originalRender = base.render.bind(base);
            base.__agentUtilsEditorChipsRender = originalRender;
            base.render = (width) => {
              const baseLines = originalRender(width);
              // What the editor wrote into its borders (working status, scroll markers) moves into chips.
              const borders = editorBorderInfo(baseLines);
              const indicator = base.embedWorkingStatus ? base.workingStatusIndicator : undefined;
              const working = indicator ? stripAnsi(String(indicator.renderInBorder?.(Math.max(1, width - 5)) ?? "")).trim() || borders.working : borders.working;
              // The editor's own memo: how short its directory was at the last draw (hysteresis).
              base.__agentUtilsEditorChipsMemo ??= {};
              const rails = buildEditorChipRails({ width, config, values: { ...valuesFor(ctx), working, scrollUp: borders.scrollUp, scrollDown: borders.scrollDown }, theme, memo: base.__agentUtilsEditorChipsMemo });
              return clampRenderedRowsToWidth(replaceEditorRails(baseLines, baseLines, rails), width);
            };
          }
          return base;
        },
      });
      installFooter(ctx);
      subscribeSpeech();
      try { ctx.ui?.setStatus?.("editor-chips", undefined); } catch {}
      return Boolean(state.editorLease);
    };

    pi.registerCommand("editor-chips", {
      description: "Show or repair configured editor rail chips.",
      handler: async (args, ctx) => {
        const action = String(args || "status").trim().toLowerCase();
        if (action === "repair" || action === "reload") {
          await loadCustomEditor();
          installSurfaces(ctx);
        }
        const owners = state.editorRegistry?.owners?.() || [];
        ctx.ui?.notify?.(`editor-chips:${config.enabled ? "enabled" : "disabled"} · mounted=${owners.includes("editor-chips")} · owners=${owners.join(",") || "none"} · footer=${config.hideFooter ? "hidden" : "normal"} · CustomEditor=${typeof CustomEditor === "function" ? customEditorSource : "unavailable"}`, typeof CustomEditor === "function" ? "info" : "warning");
      },
    });

    pi.on("session_start", async (_event, ctx) => {
      state.stopped = false;
      await loadCustomEditor();
      if (!installSurfaces(ctx)) {
        try { ctx.ui?.notify?.("Editor chips could not mount: CustomEditor host API unavailable", "warning"); } catch {}
        return;
      }
      // Some fullscreen/runtime extensions establish their singleton surfaces in
      // later session_start handlers. Reassert the lease after the startup event
      // drains; acquire() is owner-deduplicated, so this cannot stack wrappers.
      for (const delay of [0, 100]) {
        let timer;
        timer = setTimeout(() => {
          state.timers.delete(timer);
          if (state.stopped) return;
          try { installSurfaces(ctx); } catch {}
        }, delay);
        state.timers.add(timer);
        timer.unref?.();
      }
      if (showsAgent && !state.agentUnsubscribe && typeof ctx?.chord?.watchDocument !== "function") {
        state.agentUnsubscribe = onCacophonyRuntimeIdentity(() => { try { state.tui?.requestRender?.(); } catch {} }, ctx);
      }
      await refreshGit(ctx);
    });

    pi.on("session_shutdown", () => {
      state.stopped = true;
      for (const timer of state.timers) clearTimeout(timer);
      state.timers.clear();
      if (state.editorRegistry && state.editorLease) {
        try { state.editorRegistry.release(state.editorLease); } catch {}
      }
      state.editorLease = null;
      try { state.speechUnsubscribe?.(); } catch {}
      state.speechUnsubscribe = null;
      try { state.loopsUnsubscribe?.(); } catch {}
      for (const entry of state.contextLimits.values()) {
        entry.stopped = true;
        try { entry.stop?.(); } catch {}
      }
      state.contextLimits.clear();
      try { state.agentUnsubscribe?.(); } catch {}
      state.agentUnsubscribe = null;
      for (const entry of state.agents.values()) {
        entry.stopped = true;
        try { entry.stop?.(); } catch {}
      }
      state.agents.clear();
      for (const entry of state.lanes.values()) {
        entry.stopped = true;
        try { entry.stop?.(); } catch {}
      }
      state.lanes.clear();
      try { state.gitUnsubscribe?.(); } catch {}
      state.gitUnsubscribe = null;
      state.loopsUnsubscribe = null;
      if (state.loopTimer) clearInterval(state.loopTimer);
      state.loopTimer = null;
      state.speech = null;
      state.statusCtx = null;
      if (state.originalSetFooter && state.patchedSetFooter) {
        try { state.originalSetFooter(undefined); } catch {}
        if (state.footerUi?.setFooter === state.patchedSetFooter) state.footerUi.setFooter = state.originalSetFooterRaw;
      }
      state.originalSetFooter = null;
      state.originalSetFooterRaw = null;
      state.patchedSetFooter = null;
      state.footerFactory = null;
      state.footerUi = null;
      state.tui = null;
    });

    const reassertAfterCoreUpdate = (ctx) => {
      if (state.stopped) return;
      installSurfaces(ctx);
      let timer;
      timer = setTimeout(() => {
        state.timers.delete(timer);
        if (state.stopped) return;
        try { installSurfaces(ctx); state.tui?.requestRender?.(); } catch {}
      }, 0);
      state.timers.add(timer);
      timer.unref?.();
    };
    pi.on("model_select", async (_event, ctx) => { reassertAfterCoreUpdate(ctx); });
    pi.on("thinking_level_select", async (_event, ctx) => { reassertAfterCoreUpdate(ctx); });
    pi.on("turn_end", async (_event, ctx) => { await refreshGit(ctx); installFooter(ctx); });
    pi.on("tool_execution_end", async (event, ctx) => {
      if (["edit", "write", "bash"].includes(String(event?.toolName || ""))) await refreshGit(ctx);
    });
  };
}

