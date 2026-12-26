import test from "node:test";
import assert from "node:assert/strict";

import {
  CACO_VISITOR_ENTRY_TYPE,
  createCacophonyRuntimeExtension,
  resolveCacophonyRuntimeConfig,
} from "../extensions/cacophony-runtime.js";
import {
  clearCacophonyRuntimeIdentity,
  getCacophonyRuntimeIdentity,
  isPiCacoDisabled,
} from "../extensions/lib/cacophony-runtime.js";
import { createCacophonyChoiceBridge } from "../extensions/lib/cacophony-choice.js";

function harness({ entries = [], sessionId = "pi-session", sessionName } = {}) {
  const commands = new Map();
  const handlers = new Map();
  const messages = [];
  const appended = [];
  const notifications = [];
  const events = [];
  const bus = new Map();
  const pi = {
    getSessionName() { return sessionName; },
    registerCommand(name, def) { commands.set(name, def); },
    registerMessageRenderer() {},
    on(name, fn) { const list = handlers.get(name) || []; list.push(fn); handlers.set(name, list); },
    appendEntry(type, data) { appended.push({ type: "custom", customType: type, data }); },
    sendMessage(message, options) { messages.push({ message, options }); },
    events: {
      emit(name, payload) { events.push({ name, payload }); for (const fn of bus.get(name) || []) fn(payload); },
      on(name, fn) { const list = bus.get(name) || []; list.push(fn); bus.set(name, list); return () => {}; },
    },
  };
  const ctx = {
    cwd: "/projects/actual-project",
    sessionManager: { getSessionId: () => sessionId, getBranch: () => [...entries, ...appended] },
    ui: { notify(message, level) { notifications.push({ message, level }); } },
  };
  const emit = async (name) => { for (const fn of handlers.get(name) || []) await fn({}, ctx); };
  return { pi, ctx, commands, handlers, messages, appended, notifications, events, emit,
    setSessionName(name) { sessionName = name; },
  };
}

const settle = async () => { await Promise.resolve(); await new Promise((resolve) => setImmediate(resolve)); };

test("/migrate into pi-daemon carries the registered visitor's identity (bd-737651)", async () => {
  clearCacophonyRuntimeIdentity();
  const env = { CACO_PROJECT: "p", TMUX: "yes", PI_CACO_AUTO_REGISTER: "0" };
  const h = harness({ sessionId: "pi-migrating" });
  const options = {
    env, settings: {},
    execFileImpl(_command, _args, _options, callback) { setImmediate(() => callback(null, JSON.stringify({ id: "visiting-tui", project: "p" }), "")); },
  };
  createCacophonyRuntimeExtension(options)(h.pi);
  await h.emit("session_start");
  const carried = {};
  const migrate = () => h.pi.events.emit("pi-durable:migrate", { carry: (vars) => Object.assign(carried, vars) });
  migrate();
  assert.deepEqual(carried, {}, "nothing to carry before registration");
  await h.commands.get("caco-agent-register").handler("", h.ctx);
  migrate();
  assert.deepEqual(carried, { CACO_AGENT_ID: "visiting-tui", CACO_PROJECT: "p" });
});

test("manual registration works with auto-registration off and deduplicates concurrent requests and reload", async () => {
  clearCacophonyRuntimeIdentity();
  const env = { CACO_PROJECT: "p", TMUX: "yes", PI_CACO_AUTO_REGISTER: "0" };
  const h = harness({ sessionName: "Before /name" });
  let calls = 0;
  let complete;
  const options = {
    env, settings: {},
    execFileImpl(_command, args, _options, callback) {
      calls++;
      assert.equal(args[args.indexOf("--session-name") + 1], "Live /name");
      complete = callback;
    },
  };
  createCacophonyRuntimeExtension(options)(h.pi);
  await h.emit("session_start");
  assert.equal(calls, 0);
  await h.commands.get("caco-runtime").handler("", h.ctx);
  assert.match(h.notifications.at(-1).message, /auto-registration off; use \/caco-agent-register/);
  const register = () => h.commands.get("caco-agent-register").handler("", h.ctx);
  h.setSessionName("Live /name");
  const first = register();
  const second = register();
  assert.equal(calls, 1);
  complete(null, JSON.stringify({ id: "visitor", project: "p" }), "");
  await Promise.all([first, second]);
  h.setSessionName("Renamed after registration");
  await register();
  assert.equal(calls, 1);
  assert.equal(h.appended.length, 1);
  assert.equal(h.events.length, 1);
  await h.emit("session_shutdown");
  const restored = harness({ entries: h.appended, sessionName: "Renamed on reload" });
  createCacophonyRuntimeExtension(options)(restored.pi);
  await restored.emit("session_start");
  assert.equal(getCacophonyRuntimeIdentity(env, restored.ctx).agentId, "visitor");
  assert.equal(calls, 1);
  assert.equal(restored.messages.length, 0);
  await restored.emit("session_shutdown");
});

test("manual command preserves the global disable; without a project it infers one or refuses", async () => {
  clearCacophonyRuntimeIdentity();
  const off = harness();
  let calls = 0;
  createCacophonyRuntimeExtension({ env: { DISABLE_PI_CACO: "1", CACO_PROJECT: "p", TMUX: "yes" }, settings: {}, execFileImpl() { calls++; } })(off.pi);
  await off.commands.get("caco-agent-register").handler("", off.ctx);
  assert.equal(calls, 0);
  assert.match(off.notifications.at(-1).message, /disabled by DISABLE_PI_CACO/);

  // A directory whose remotes match no configured project is never registered under its path.
  clearCacophonyRuntimeIdentity();
  const bare = harness();
  const previews = [];
  createCacophonyRuntimeExtension({
    env: { TMUX: "yes" }, settings: {},
    execFileImpl(_command, args, _options, callback) {
      previews.push(args);
      setImmediate(() => callback(null, JSON.stringify({ ok: true, preview: true, project: "--projects-actual-project", project_source: "derived path name" }), ""));
    },
  })(bare.pi);
  await bare.commands.get("caco-agent-register").handler("", bare.ctx);
  await settle();
  assert.deepEqual(previews, [["agent", "register", "--preview", "--checkout-root", "/projects/actual-project", "--session-id", "pi-session", "--json"]]);
  assert.match(bare.notifications.at(-1).message, /registration failed: no configured Cacophony project matches the git remotes/);
  assert.equal(getCacophonyRuntimeIdentity({}, bare.ctx).agentId, "");

  // Auto-registration waits for the first run, then infers the checkout's project as the command does.
  clearCacophonyRuntimeIdentity();
  const auto = harness();
  const autoCalls = [];
  createCacophonyRuntimeExtension({ env: { TMUX: "yes" }, settings: { agentUtils: { cacophony: { autoRegister: true } } }, execFileImpl(_c, args) { autoCalls.push(args); } })(auto.pi);
  await auto.emit("session_start");
  await settle();
  assert.equal(autoCalls.length, 0, "starting a session registers nothing");
  await auto.emit("agent_start");
  await settle();
  assert.deepEqual(autoCalls.map((args) => args.slice(0, 3)), [["agent", "register", "--preview"]]);
});

test("/caco-agent-register infers the checkout's project and replaces a refused one with the sole match", async () => {
  clearCacophonyRuntimeIdentity();
  const h = harness();
  const calls = [];
  createCacophonyRuntimeExtension({
    env: { TMUX: "yes" }, settings: {},
    execFileImpl(_command, args, _options, callback) {
      calls.push(args);
      const project = args.includes("--project") ? args[args.indexOf("--project") + 1] : null;
      setImmediate(() => {
        if (args.includes("--preview")) return callback(null, JSON.stringify({ ok: true, project: "android-utils", project_source: "cwd git remote" }), "");
        if (project === "tools") return callback(new Error("exit 1"), "", "error: visiting project 'tools' conflicts with caller checkout git remotes; matching configured projects: android-utils. Pass --project with one of these candidates");
        callback(null, JSON.stringify({ id: `visiting-${project}`, project }), "");
      });
    },
  })(h.pi);
  await h.commands.get("caco-agent-register").handler("", h.ctx);
  await settle();
  assert.deepEqual(calls.map((args) => args.includes("--preview") ? "preview" : args[args.indexOf("--project") + 1]), ["preview", "android-utils"]);
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).project, "android-utils");
  assert.ok(h.notifications.some((n) => n.message === "Cacophony project android-utils: inferred from this checkout's git remotes."), JSON.stringify(h.notifications));

  clearCacophonyRuntimeIdentity();
  const named = harness({ sessionId: "pi-named" });
  calls.length = 0;
  createCacophonyRuntimeExtension({
    env: { TMUX: "yes" }, settings: {},
    execFileImpl(_command, args, _options, callback) {
      calls.push(args);
      const project = args[args.indexOf("--project") + 1];
      setImmediate(() => project === "tools"
        ? callback(new Error("exit 1"), "", "error: visiting project 'tools' conflicts with caller checkout git remotes; matching configured projects: android-utils. Pass --project with one of these candidates")
        : callback(null, JSON.stringify({ id: `visiting-${project}`, project }), ""));
    },
  })(named.pi);
  await named.commands.get("caco-agent-register").handler("project=tools", named.ctx);
  await settle();
  assert.deepEqual(calls.map((args) => args[args.indexOf("--project") + 1]), ["tools", "android-utils"]);
  assert.equal(getCacophonyRuntimeIdentity({}, named.ctx).project, "android-utils");
  assert.ok(named.notifications.some((n) => /tools does not match this checkout's git remotes; android-utils is the only configured project they match/.test(n.message)), JSON.stringify(named.notifications));
});

test("global Cacophony disable and explicit identity resolution are fail closed", () => {
  assert.equal(isPiCacoDisabled({ DISABLE_PI_CACO: "1" }), true);
  const disabled = resolveCacophonyRuntimeConfig({ DISABLE_PI_CACO: "1", CACO_PROJECT: "p", TMUX: "x" }, { agentUtils: { cacophony: { autoRegister: true } } });
  assert.equal(disabled.disabled, true);
  const explicit = resolveCacophonyRuntimeConfig({ CACOPHONY_AGENT_ID: "a", CACOPHONY_PROJECT: "p" }, {});
  assert.equal(explicit.explicitAgentId, "a");
  assert.equal(explicit.project, "p");
});

test("visiting registration supports non-tmux hosts and uses the session cwd", async () => {
  clearCacophonyRuntimeIdentity();
  let calls = 0;
  const h = harness();
  createCacophonyRuntimeExtension({
    env: { CACO_PROJECT: "agent-utils" },
    settings: { agentUtils: { cacophony: { autoRegister: true } } },
    execFileImpl(_command, _args, options, callback) {
      calls += 1;
      assert.equal(options.cwd, h.ctx.cwd);
      callback(null, JSON.stringify({ id: "herdr-visitor", project: "agent-utils" }), "");
    },
  })(h.pi);
  await h.emit("session_start"); await h.emit("agent_start");
  await settle();
  await h.emit("session_start"); await h.emit("agent_start");
  assert.equal(calls, 1);
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).agentId, "herdr-visitor");
  await h.emit("session_shutdown");
});

test("successful registration publishes one durable runtime identity and context message", async () => {
  clearCacophonyRuntimeIdentity();
  let calls = 0;
  const h = harness({ sessionName: "  Parser work / café; $(not-a-shell)  " });
  createCacophonyRuntimeExtension({
    env: { CACO_PROJECT: "agent-utils", TMUX: "/tmp/tmux,1,0", CACO_BIN: "caco-test", PI_SESSION_NAME: "server-name" },
    settings: { agentUtils: { cacophony: { autoRegister: true } } },
    execFileImpl(command, args, _options, callback) {
      calls += 1;
      assert.equal(command, "caco-test");
      assert.deepEqual(args, ["agent", "register", "--project", "agent-utils", "--session-id", "pi-session", "--session-name", "Parser work / café; $(not-a-shell)", "--json"]);
      callback(null, JSON.stringify({ ok: true, data: { id: "visiting-1", project: "agent-utils" } }), "");
    },
  })(h.pi);
  await h.emit("session_start"); await h.emit("agent_start");
  await settle();
  assert.equal(calls, 1);
  assert.equal(h.appended[0].customType, CACO_VISITOR_ENTRY_TYPE);
  assert.deepEqual(getCacophonyRuntimeIdentity({}, h.ctx), {
    agentId: "visiting-1", project: "agent-utils", source: "registration", visiting: true, sessionId: "pi-session", disabled: false,
  });
  assert.match(h.messages[0].message.content, /visiting agent visiting-1/);
  assert.deepEqual(h.messages[0].options, { deliverAs: "nextTurn" });
  await h.emit("session_shutdown");
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).agentId, "", "visiting identity is session-scoped");
});

test("unnamed or unavailable live metadata never borrows a name from IDs or environment", async () => {
  for (const getSessionName of [undefined, () => undefined, () => "", () => " \t ", () => null, () => 42, () => { throw new Error("unavailable"); }]) {
    clearCacophonyRuntimeIdentity();
    const h = harness({ sessionId: "37e41c34-558f-4bb5-b31c-e1bd4d3956c5" });
    h.pi.getSessionName = getSessionName;
    let calls = 0;
    createCacophonyRuntimeExtension({
      env: { CACO_PROJECT: "p", PI_SESSION_NAME: "parent name", PI_SESSION_TITLE: "server title", PI_SESSION_ID: "parent", PI_CACO_RUNTIME_AGENT_ID: "pd-external" },
      settings: {},
      execFileImpl(_command, args, options, callback) {
        calls++;
        assert.deepEqual(args, ["agent", "register", "--project", "p", "--session-id", h.ctx.sessionManager.getSessionId(), "--runtime-agent-id", "pd-external", "--json"]);
        assert.equal(options.cwd, h.ctx.cwd);
        callback(null, JSON.stringify({ id: "visiting-unnamed", project: "p" }), "");
      },
    })(h.pi);
    await h.commands.get("caco-agent-register").handler("", h.ctx);
    assert.equal(calls, 1);
    await h.emit("session_shutdown");
  }
});

test("session receipt restores registration without rerunning CLI or duplicating its message", async () => {
  clearCacophonyRuntimeIdentity();
  let calls = 0;
  const entry = {
    type: "custom", customType: CACO_VISITOR_ENTRY_TYPE,
    data: { version: 2, status: "registered", agentId: "visiting-restored", project: "agent-utils", sessionId: "pi-session" },
  };
  const h = harness({ entries: [entry] });
  createCacophonyRuntimeExtension({
    env: { CACO_PROJECT: "agent-utils", TMUX: "yes" },
    settings: { agentUtils: { cacophony: { autoRegister: true } } },
    execFileImpl() { calls += 1; },
  })(h.pi);
  await h.emit("session_start");
  assert.equal(calls, 0);
  assert.equal(h.messages.length, 0);
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).agentId, "visiting-restored");
});

test("malformed registration never invents an identity and warns once", async () => {
  clearCacophonyRuntimeIdentity();
  const h = harness();
  createCacophonyRuntimeExtension({
    env: { CACO_PROJECT: "agent-utils", TMUX: "yes" },
    settings: { agentUtils: { cacophony: { autoRegister: true } } },
    execFileImpl(_command, _args, _options, callback) { callback(null, JSON.stringify({ ok: true, data: {} }), ""); },
  })(h.pi);
  await h.emit("session_start"); await h.emit("agent_start");
  await settle();
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).agentId, "");
  assert.match(h.notifications[0].message, /returned no durable/);
});

test("choice bridge consumes a visiting runtime identity and global disable overrides it", async () => {
  clearCacophonyRuntimeIdentity();
  const registered = harness();
  createCacophonyRuntimeExtension({
    env: { CACO_PROJECT: "agent-utils", PI_CACO_AUTO_REGISTER: "1" }, settings: {},
    execFileImpl(_command, _args, _options, callback) { callback(null, JSON.stringify({ id: "visitor", project: "agent-utils" }), ""); },
  })(registered.pi);
  await registered.emit("session_start"); await registered.emit("agent_start");
  await settle();
  {
    const bridge = createCacophonyChoiceBridge({ env: {}, persisted: {}, scope: registered.ctx });
    assert.equal(bridge.config.enabled, true, "choice mirroring reads the shared runtime identity without process-env mutation");
    const managedBridge = createCacophonyChoiceBridge({ env: { CACO_AGENT_ID: "a", CACO_PROJECT: "p" } });
    assert.equal(managedBridge.config.enabled, true);
    const disabledBridge = createCacophonyChoiceBridge({ env: { DISABLE_PI_CACO: "1", CACO_AGENT_ID: "a", CACO_PROJECT: "p" } });
    assert.equal(disabledBridge.config.enabled, false);
  }
  await registered.emit("session_shutdown");
});

test("registration injects Cacophony's visiting guidance into the context message", async () => {
  clearCacophonyRuntimeIdentity();
  const env = { CACO_PROJECT: "cacophony" };
  const before = { ...env };
  const h = harness();
  const guidance = "## Visiting agent\n\nUse CACOPHONY_ACTOR=visiting-g; publish regular PRs.";
  createCacophonyRuntimeExtension({
    env,
    settings: { agentUtils: { cacophony: { autoRegister: true } } },
    execFileImpl(_command, _args, _options, callback) {
      callback(null, JSON.stringify({ ok: true, data: { id: "visiting-g", project: "cacophony" }, guidance: { profile: "visiting", text: `${guidance}\n` } }), "");
    },
  })(h.pi);
  await h.emit("session_start"); await h.emit("agent_start");
  await settle();
  const message = h.messages[0].message;
  assert.match(message.content, /^Registered as Cacophony visiting agent visiting-g in project cacophony\.\n\n## Visiting agent/);
  assert.ok(message.content.endsWith("publish regular PRs."), "guidance is passed through trimmed");
  assert.equal(message.details.guidance, true);
  assert.equal(h.notifications.at(-1).message, "Registered as Cacophony visiting agent visiting-g in project cacophony.");
  assert.deepEqual(env, before, "guidance never changes the parent environment");
  await h.emit("session_shutdown");
});

test("registration without guidance keeps the one-line message", async () => {
  clearCacophonyRuntimeIdentity();
  const h = harness();
  createCacophonyRuntimeExtension({
    env: { CACO_PROJECT: "cacophony" },
    settings: { agentUtils: { cacophony: { autoRegister: true } } },
    execFileImpl(_command, _args, _options, callback) {
      callback(null, JSON.stringify({ ok: true, data: { id: "visiting-old", project: "cacophony" } }), "");
    },
  })(h.pi);
  await h.emit("session_start"); await h.emit("agent_start");
  await settle();
  assert.equal(h.messages[0].message.content, "Registered as Cacophony visiting agent visiting-old in project cacophony.");
  assert.equal(h.messages[0].message.details.guidance, false);
  await h.emit("session_shutdown");
});

test("auto-registration waits for the session's first run: starting, switching and moving register nothing; an unclaimed checkout stays silent", async () => {
  clearCacophonyRuntimeIdentity();
  const h = harness({ sessionId: "pi-a" });
  const calls = [];
  let clock = 0;
  let previewProject = "agent-utils";
  createCacophonyRuntimeExtension({
    env: { TMUX: "yes" },
    settings: { agentUtils: { cacophony: { autoRegister: true } } },
    now: () => clock,
    execFileImpl(_command, args, _options, callback) {
      calls.push(args);
      const sessionId = args[args.indexOf("--session-id") + 1];
      setImmediate(() => {
        if (args.includes("--preview")) {
          return callback(null, JSON.stringify({ project: previewProject, project_source: previewProject === "agent-utils" ? "cwd git remote" : "derived path name", session_id: sessionId }), "");
        }
        callback(null, JSON.stringify({ data: { id: `visiting-${sessionId}`, project: args[args.indexOf("--project") + 1], session_id: sessionId } }), "");
      });
    },
  })(h.pi);
  // /cd, /clone, /new, /resume: sessions start, and none registers.
  await h.emit("session_start");
  h.ctx.sessionManager.getSessionId = () => "pi-b";
  await h.emit("session_start");
  h.ctx.sessionManager.getSessionId = () => "pi-c";
  await h.emit("session_start");
  await settle();
  assert.deepEqual(calls, []);
  await h.commands.get("caco-runtime").handler("", h.ctx);
  assert.match(h.notifications.at(-1).message, /auto-registration on \(on the first run, in the project this checkout's git remotes match\)/);
  // Its first run: the checkout's project, once.
  await h.emit("agent_start");
  await settle(); await settle();
  assert.deepEqual(calls.map((args) => args.slice(0, 3)), [["agent", "register", "--preview"], ["agent", "register", "--project"]]);
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).agentId, "visiting-pi-c");
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).project, "agent-utils");
  assert.ok(h.notifications.some((n) => /inferred from this checkout's git remotes/.test(n.message)));
  await h.emit("agent_start");
  await settle();
  assert.equal(calls.length, 2);

  // Another session in a checkout no project claims: no warning, and not asked again each run.
  previewProject = "scratch";
  h.ctx.sessionManager.getSessionId = () => "pi-d";
  await h.emit("session_start");
  const before = h.notifications.length;
  await h.emit("agent_start");
  await settle(); await settle();
  await h.emit("agent_start");
  await settle(); await settle();
  assert.equal(calls.length, 3, "one preview");
  assert.equal(h.notifications.length, before, "silent");
  assert.equal(getCacophonyRuntimeIdentity({}, h.ctx).agentId, "");
  // However long it runs there (bd-a84b19).
  for (let i = 0; i < 5; i++) {
    clock += 31 * 60_000;
    await h.emit("agent_start");
    await settle(); await settle();
  }
  assert.equal(calls.length, 3, "not asked again in that directory");
  // The operator's command still asks; a new directory is asked about once.
  await h.commands.get("caco-agent-register").handler("", h.ctx);
  assert.equal(calls.length, 4);
  assert.match(h.notifications.at(-1).message, /registration failed: no configured Cacophony project matches the git remotes of/);
  h.ctx.cwd = "/projects/another";
  await h.emit("agent_start");
  await settle(); await settle();
  clock += 31 * 60_000;
  await h.emit("agent_start");
  await settle(); await settle();
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1)[calls.at(-1).indexOf("--checkout-root") + 1], "/projects/another");
  await h.emit("session_shutdown");
});

test("a refusal that will not change is asked for once per directory; a daemon that cannot be reached, again after 30 minutes (bd-a84b19)", async () => {
  clearCacophonyRuntimeIdentity();
  const h = harness({ sessionId: "pi-offline" });
  let clock = 0;
  let registers = 0;
  let refusal = "error: the local daemon at http://127.0.0.1:11100 is unreachable (operation timed out); start it with `caco up` and retry";
  createCacophonyRuntimeExtension({
    env: { CACO_PROJECT: "collective" }, settings: { agentUtils: { cacophony: { autoRegister: true } } }, now: () => clock,
    execFileImpl(_command, args, _options, callback) {
      setImmediate(() => {
        assert.ok(!args.includes("--preview"), "the project is known");
        registers += 1;
        callback(new Error("exit 2"), "", refusal);
      });
    },
  })(h.pi);
  const runAt = async (minutes) => {
    clock = minutes * 60_000;
    await h.emit("agent_start");
    await settle(); await settle();
    return registers;
  };
  assert.equal(await runAt(0), 1);
  assert.equal(await runAt(29), 1);
  assert.equal(await runAt(30), 2);
  assert.match(h.notifications.at(-1).message, /registration failed: error: the local daemon at .* is unreachable/);
  // A home directory with managed checkouts inside, as caco 1.2.2060 refuses it.
  refusal = "error: daemon error: visiting checkout collision with managed agent 0646bb9ba8726c6e (state: running, project: agent-utils, node: ms-dev-1); its checkout /home/u/.cacophony/agents/a/checkout is inside the visiting root /home/u; no custody transferred.";
  assert.equal(await runAt(60), 3);
  for (const minutes of [95, 130, 1_000]) assert.equal(await runAt(minutes), 3);
  await h.commands.get("caco-agent-register").handler("", h.ctx);
  assert.equal(registers, 4, "the operator's command still asks");
  h.ctx.cwd = "/projects/another";
  assert.equal(await runAt(1_001), 5, "another directory");
  await h.emit("session_shutdown");
});

test("/caco-agent-deregister removes the visitor, and neither a run nor a reload registers the session again", async () => {
  clearCacophonyRuntimeIdentity();
  const env = { CACO_PROJECT: "p", CACO_BIN: "/opt/caco", PI_CACO_AUTO_REGISTER: "1" };
  const calls = [];
  let refusal;
  const options = {
    env, settings: {}, now: () => 11,
    execFileImpl(command, args, _options, callback) {
      calls.push([command, ...args]);
      setImmediate(() => {
        if (args[1] === "deregister") return callback(null, JSON.stringify(refusal ? { ok: false, error: refusal } : { ok: true }), "");
        callback(null, JSON.stringify({ id: "visiting-tui", project: "p" }), "");
      });
    },
  };
  const registrations = () => calls.filter((call) => call[2] === "register").length;
  const h = harness({ sessionId: "pi-leaving" });
  createCacophonyRuntimeExtension(options)(h.pi);
  await h.emit("session_start");
  await h.emit("agent_start");
  await settle();
  assert.equal(getCacophonyRuntimeIdentity(env, h.ctx).agentId, "visiting-tui");
  assert.equal(registrations(), 1);

  // caco refuses for another reason: the registration stays.
  refusal = { code: "forbidden", message: "daemon error: not allowed" };
  await h.commands.get("caco-agent-deregister").handler("", h.ctx);
  assert.equal(h.notifications.at(-1).message, "Cacophony deregistration failed: daemon error: not allowed");
  assert.equal(getCacophonyRuntimeIdentity(env, h.ctx).agentId, "visiting-tui");
  refusal = undefined;
  await h.commands.get("caco-agent-deregister").handler("please", h.ctx);
  assert.equal(h.notifications.at(-1).message, "Usage: /caco-agent-deregister");

  await h.commands.get("caco-agent-deregister").handler("", h.ctx);
  assert.deepEqual(calls.at(-1), ["/opt/caco", "agent", "deregister", "--id", "visiting-tui", "--json"]);
  assert.equal(h.notifications.at(-1).message, "Deregistered visiting-tui from p; this session stays unregistered until /caco-agent-register.");
  assert.equal(getCacophonyRuntimeIdentity(env, h.ctx).agentId, "");
  assert.deepEqual(h.appended.at(-1).data, { version: 2, status: "deregistered", agentId: "visiting-tui", project: "p", sessionId: "pi-leaving", runtimeAgentId: "", deregisteredAt: 11 });
  assert.deepEqual(h.events.at(-1).payload, { agentId: "", project: "", sessionId: "pi-leaving", visiting: false, deregistered: true });

  // Auto-registration is on: later runs, and a reload of the session, register nothing.
  await h.emit("agent_start");
  await settle();
  assert.equal(registrations(), 1);
  await h.commands.get("caco-runtime").handler("", h.ctx);
  assert.equal(h.notifications.at(-1).message, "caco-runtime: deregistered; it stays unregistered until /caco-agent-register");
  await h.commands.get("caco-agent-deregister").handler("", h.ctx);
  assert.equal(h.notifications.at(-1).message, "Not registered, and it stays so until /caco-agent-register.");
  clearCacophonyRuntimeIdentity();
  const reloaded = harness({ sessionId: "pi-leaving", entries: h.appended });
  createCacophonyRuntimeExtension(options)(reloaded.pi);
  await reloaded.emit("session_start");
  await reloaded.emit("agent_start");
  await settle();
  assert.equal(getCacophonyRuntimeIdentity(env, reloaded.ctx).agentId, "", "the old receipt is not restored");
  assert.equal(registrations(), 1);

  // The operator's command registers it again; that receipt is the one a reload restores.
  await reloaded.commands.get("caco-agent-register").handler("", reloaded.ctx);
  await settle();
  assert.equal(registrations(), 2);
  assert.equal(getCacophonyRuntimeIdentity(env, reloaded.ctx).agentId, "visiting-tui");
  clearCacophonyRuntimeIdentity();
  const again = harness({ sessionId: "pi-leaving", entries: [...h.appended, ...reloaded.appended] });
  createCacophonyRuntimeExtension(options)(again.pi);
  await again.emit("session_start");
  assert.equal(getCacophonyRuntimeIdentity(env, again.ctx).agentId, "visiting-tui");
  assert.equal(registrations(), 2, "restored from its receipt");
  clearCacophonyRuntimeIdentity();
});

test("/caco-agent-deregister marks a session that never registered, and leaves a managed agent alone", async () => {
  clearCacophonyRuntimeIdentity();
  const calls = [];
  const execFileImpl = (command, args, _options, callback) => { calls.push(args); setImmediate(() => callback(null, JSON.stringify({ id: "visiting-x", project: "p" }), "")); };
  const env = { CACO_PROJECT: "p", PI_CACO_AUTO_REGISTER: "1" };
  const fresh = harness({ sessionId: "pi-fresh" });
  createCacophonyRuntimeExtension({ env, settings: {}, execFileImpl })(fresh.pi);
  await fresh.emit("session_start");
  await fresh.commands.get("caco-agent-deregister").handler("", fresh.ctx);
  assert.equal(fresh.notifications.at(-1).message, "Not registered; it now stays so (no automatic registration) until /caco-agent-register.");
  await fresh.emit("agent_start");
  await settle();
  assert.deepEqual(calls, [], "its first run registers nothing");

  const managedEnv = { CACO_AGENT_ID: "cluster-ctrl", CACO_PROJECT: "cacophony" };
  const managed = harness({ sessionId: "pi-managed" });
  createCacophonyRuntimeExtension({ env: managedEnv, settings: {}, execFileImpl })(managed.pi);
  await managed.emit("session_start");
  await managed.commands.get("caco-agent-deregister").handler("", managed.ctx);
  assert.equal(managed.notifications.at(-1).message, "This session is a managed Cacophony agent: it is not deregistered here.");
  assert.deepEqual(calls, []);
  assert.deepEqual(managed.appended, []);
  clearCacophonyRuntimeIdentity();
});
