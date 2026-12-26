// Cacophony visiting registration for pi-daemon sessions (extensions/durable/cacophony.mjs).
import test from "node:test";
import assert from "node:assert/strict";

import { MODULE, MODULE_STATE_DOC, createCacophonyModule, identitySection } from "../extensions/lib/durable-cacophony.js";

/**
 * A fake `caco agent register --json`, recording its calls. `--preview` answers with
 * `preview` ({ project, source }); a `--project` listed in `conflicts` is refused as caco
 * refuses a project the checkout's remotes do not match.
 */
function fakeCaco({ id = "visiting-abc", guidance = "Visiting agents coordinate through beads.", fail, preview = { project: "derived", source: "derived path name" }, conflicts = {}, olderCaco = false, deregister } = {}) {
  const calls = [];
  const cwds = [];
  const execFileImpl = (command, args, options, callback) => {
    calls.push([command, ...args]);
    cwds.push(options?.cwd);
    const project = args.includes("--project") ? args[args.indexOf("--project") + 1] : undefined;
    const sessionId = args[args.indexOf("--session-id") + 1];
    setImmediate(() => {
      if (fail) return callback(new Error("exit 1"), "", typeof fail === "string" ? fail : "caco: daemon unavailable\nmore");
      // `caco agent deregister --json`: a refusal is `{ ok: false }` with a zero exit.
      if (args[1] === "deregister") {
        const agentId = args[args.indexOf("--id") + 1];
        const refusal = deregister?.(agentId);
        return callback(null, JSON.stringify(refusal ? { ok: false, error: refusal } : { ok: true, data: { id: agentId, deregistered: true } }), "");
      }
      if (olderCaco && args.includes("--ahp-host")) {
        return callback(new Error("exit 1"), "", "Error: bd-4c8fdd: `caco agent register` is a state-mutating command and received unrecognised flag(s): --ahp-host. Refusing to proceed");
      }
      if (args.includes("--preview")) {
        return callback(null, JSON.stringify({ ok: true, preview: true, project: preview.project, project_source: preview.source, session_id: sessionId }), "");
      }
      if (conflicts[project]) {
        return callback(new Error("exit 1"), "", `error: visiting project '${project}' conflicts with caller checkout git remotes; matching configured projects: ${conflicts[project].join(", ")}. Pass --project with one of these candidates`);
      }
      callback(null, JSON.stringify({ data: { id: typeof id === "function" ? id(sessionId) : id, project, session_id: sessionId }, guidance: { text: guidance } }), "");
    });
  };
  return { calls, cwds, execFileImpl };
}

/** A module command / observer context: module state and the session's variables. */
function sessionContext(sessionId = "s1", vars = {}, cwd = "/work/project", sessionName) {
  const values = new Map();
  const env = { ...vars };
  const notices = [];
  return {
    notices,
    env,
    setSessionName(name) { sessionName = name; },
    ctx: {
      sessionId,
      getSessionName: async () => sessionName,
      ...(cwd === null ? {} : { cwd }),
      notify: (text) => notices.push(text),
      state: { get: async (key) => values.get(key), set: async (key, value) => void values.set(key, value) },
      env: {
        get: async () => ({ ...env }),
        set: async (changes) => {
          for (const [key, value] of Object.entries(changes)) value === null ? delete env[key] : (env[key] = value);
        },
      },
    },
  };
}

test("without the session's directory (an older pi-daemon) registration is refused, not run elsewhere", async () => {
  const caco = fakeCaco();
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl });
  const { ctx, notices } = sessionContext("pd-session-9", {}, null);
  await module.commands["caco-agent-register"].run("project=agent-utils", ctx);
  assert.deepEqual(caco.calls, []);
  assert.match(notices.at(-1), /registration failed: the session's directory is unknown/);
});

test("a session migrated from TUI Pi keeps its visiting agent's identity from its variables (bd-737651)", async () => {
  const caco = fakeCaco();
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl, now: () => 9 });
  const { ctx, notices } = sessionContext("pd-migrated", { CACO_AGENT_ID: "visiting-tui", CACO_PROJECT: "pi-daemon" });
  await module.observe({ type: "agent_start" }, { sessionId: ctx.sessionId, state: ctx.state, env: ctx.env, cwd: ctx.cwd });
  assert.deepEqual(caco.calls, [], "no registration: it already is the agent");
  assert.deepEqual(await ctx.state.get("identity"), { agentId: "visiting-tui", project: "pi-daemon", sessionId: "pd-migrated", registeredAt: 9, guidance: "", inherited: true });
  await module.commands["caco-runtime"].run("", ctx);
  assert.equal(notices.at(-1), "visiting visiting-tui in pi-daemon (carried over by /migrate); messages follow the agent's original route");
  // A managed agent's identity in the environment is not taken as a visitor's.
  const managed = sessionContext("pd-managed-2", { CACO_AGENT_ID: "cluster-ctrl", CACO_PROJECT: "cacophony" });
  await module.observe({ type: "agent_start" }, { sessionId: "pd-managed-2", state: managed.ctx.state, env: managed.ctx.env });
  assert.equal(await managed.ctx.state.get("identity"), undefined);
});

test("/caco-agent-register registers the session, keeps its identity and sets its variables", async () => {
  const caco = fakeCaco();
  const module = createCacophonyModule({ env: { CACO_BIN: "/opt/caco", HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl, now: () => 5 });
  const { ctx, notices, env } = sessionContext("pd-session-1");
  await module.commands["caco-agent-register"].run("project=agent-utils", ctx);
  // From the session's directory, which is the visitor's checkout (bd-8c8f5f).
  assert.deepEqual(caco.calls, [["/opt/caco", "agent", "register", "--project", "agent-utils", "--session-id", "pd-session-1", "--checkout-root", "/work/project", "--ahp-host", "pi-daemon", "--json"]]);
  assert.deepEqual(caco.cwds, ["/work/project"]);
  assert.equal(notices.at(-1), "Registered as Cacophony visiting agent visiting-abc in project agent-utils.");
  assert.deepEqual(env, { CACO_AGENT_ID: "visiting-abc", CACO_PROJECT: "agent-utils" });
  assert.deepEqual(await ctx.state.get("identity"), {
    agentId: "visiting-abc",
    project: "agent-utils",
    sessionId: "pd-session-1",
    ahpHost: "pi-daemon",
    registeredAt: 5,
    guidance: "Visiting agents coordinate through beads.",
  });
  await module.commands["caco-runtime"].run("", ctx);
  assert.match(notices.at(-1), /^visiting visiting-abc in agent-utils/);

  // Usage, no project, a failing caco, and the off switch.
  await module.commands["caco-agent-register"].run("agent-utils", ctx);
  assert.match(notices.at(-1), /^Usage:/);
  await module.commands["caco-agent-register"].run("", sessionContext().ctx);
  const other = sessionContext("s2");
  await module.commands["caco-agent-register"].run("", other.ctx);
  assert.match(other.notices.at(-1), /registration failed: no configured Cacophony project matches the git remotes of \/work\/project/,
    "a directory whose remotes match no project is never registered under its path name");
  const failing = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: fakeCaco({ fail: true }).execFileImpl });
  const failed = sessionContext("s3");
  await failing.commands["caco-agent-register"].run("project=p", failed.ctx);
  assert.equal(failed.notices.at(-1), "Cacophony visiting-agent registration failed: caco: daemon unavailable");
  assert.deepEqual(failed.env, {});
  const off = createCacophonyModule({ env: { DISABLE_PI_CACO: "1", HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl });
  const disabled = sessionContext("s4");
  await off.commands["caco-agent-register"].run("project=p", disabled.ctx);
  assert.match(disabled.notices.at(-1), /disabled/);
});

test("/caco-agent-register infers the project from the checkout, and replaces a refused one with the sole match", async () => {
  // No project named or configured: caco's preview names it from the checkout's remotes.
  const inferring = fakeCaco({ preview: { project: "android-utils", source: "cwd git remote" } });
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: inferring.execFileImpl });
  const session = sessionContext("pd-infer", {}, "/work/android-utils");
  await module.commands["caco-agent-register"].run("", session.ctx);
  assert.deepEqual(inferring.calls[0], ["caco", "agent", "register", "--preview", "--checkout-root", "/work/android-utils", "--session-id", "pd-infer", "--json"]);
  assert.deepEqual(inferring.calls[1].slice(0, 5), ["caco", "agent", "register", "--project", "android-utils"]);
  assert.equal(session.notices.at(-1), "Registered as Cacophony visiting agent visiting-abc in project android-utils (inferred from this checkout's git remotes).");
  assert.equal(session.env.CACO_PROJECT, "android-utils");

  // A named project the checkout cannot be: the only project its remotes match is used.
  const refusing = fakeCaco({ conflicts: { tools: ["android-utils"] } });
  const retrying = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: refusing.execFileImpl });
  const named = sessionContext("pd-conflict", {}, "/work/android-utils");
  await retrying.commands["caco-agent-register"].run("project=tools", named.ctx);
  assert.deepEqual(refusing.calls.map((call) => call[call.indexOf("--project") + 1]), ["tools", "android-utils"]);
  assert.equal(named.notices.at(-1), "Registered as Cacophony visiting agent visiting-abc in project android-utils (tools does not match this checkout's git remotes; android-utils is the only configured project they match).");

  // Several candidates stay a refusal naming them: the operator chooses.
  const ambiguous = fakeCaco({ conflicts: { tools: ["mono", "health"] } });
  const strict = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: ambiguous.execFileImpl });
  const several = sessionContext("pd-several", {}, "/work/mono");
  await strict.commands["caco-agent-register"].run("project=tools", several.ctx);
  assert.equal(ambiguous.calls.length, 1);
  assert.match(several.notices.at(-1), /registration failed: error: visiting project 'tools' conflicts .*mono, health/);
  assert.deepEqual(several.env, {});
});

test("manual registration reads live /name once and does not rename a visitor on retry or reload", async () => {
  const caco = fakeCaco();
  const options = { env: { HOME: "/nonexistent", PI_SESSION_NAME: "server-name" }, settings: {}, execFileImpl: caco.execFileImpl };
  const module = createCacophonyModule(options);
  const session = sessionContext("pd-named", {}, "/work/named", "Old name");
  session.setSessionName("  Parser / café; $(not-a-shell)  ");
  await Promise.all([
    module.commands["caco-agent-register"].run("project=p", session.ctx),
    module.commands["caco-agent-register"].run("project=p", session.ctx),
  ]);
  assert.deepEqual(caco.calls, [["caco", "agent", "register", "--project", "p", "--session-id", "pd-named", "--checkout-root", "/work/named", "--session-name", "Parser / café; $(not-a-shell)", "--ahp-host", "pi-daemon", "--json"]]);
  assert.deepEqual(caco.cwds, ["/work/named"]);
  const receipt = await session.ctx.state.get("identity");
  session.setSessionName("Renamed after registration");
  await module.commands["caco-agent-register"].run("project=p", session.ctx);
  // Even if environment overrides need restoring, the session's receipt wins.
  delete session.env.CACO_AGENT_ID;
  delete session.env.CACO_PROJECT;
  await createCacophonyModule(options).commands["caco-agent-register"].run("project=p", session.ctx);
  assert.equal(caco.calls.length, 1);
  assert.deepEqual(await session.ctx.state.get("identity"), receipt);
  assert.equal(session.env.CACO_AGENT_ID, receipt.agentId);
});

test("Durable unnamed and older hosts never borrow a display name from environment or IDs", async () => {
  for (const getSessionName of [undefined, async () => undefined, async () => "", async () => " \t ", async () => null, async () => 42, async () => { throw new Error("unavailable"); }]) {
    const caco = fakeCaco();
    const env = { HOME: "/nonexistent", PI_SESSION_NAME: "server name", PI_SESSION_TITLE: "server title", PI_SESSION_ID: "parent", PI_CACO_RUNTIME_AGENT_ID: "pd-external" };
    const module = createCacophonyModule({ env, settings: {}, execFileImpl: caco.execFileImpl });
    const { ctx } = sessionContext("37e41c34-558f-4bb5-b31c-e1bd4d3956c5", { PI_SESSION_NAME: "parent name" });
    ctx.getSessionName = getSessionName;
    ctx.title = "Not explicit name metadata";
    await module.commands["caco-agent-register"].run("project=p", ctx);
    assert.deepEqual(caco.calls, [["caco", "agent", "register", "--project", "p", "--session-id", ctx.sessionId, "--checkout-root", ctx.cwd, "--runtime-agent-id", "pd-external", "--ahp-host", "pi-daemon", "--json"]]);
  }
});

test("concurrent Durable sessions use their own names, while forks in one session retain its visitor", async () => {
  const caco = fakeCaco({ id: (id) => `visiting-${id}` });
  const env = { HOME: "/nonexistent", CACO_PROJECT: "p", PI_CACO_AUTO_REGISTER: "1", PI_SESSION_NAME: "server name" };
  const module = createCacophonyModule({ env, settings: {}, execFileImpl: caco.execFileImpl });
  const names = ["Same name", "Same name", "Child task", undefined];
  const sessions = names.map((name, i) => sessionContext(`s${i}`, {}, "/same-checkout", name));
  const resolveName = [];
  for (const { ctx } of sessions) ctx.getSessionName = () => new Promise(resolve => resolveName.push(resolve));
  const flights = sessions.map(({ ctx }) => module.observe({ type: "agent_start" }, ctx));
  // Metadata is asynchronous and completions may interleave across sessions.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolveName.length, 4);
  for (let i = 3; i >= 0; i--) resolveName[i](names[i]);
  await Promise.all(flights);
  assert.equal(caco.calls.length, 4);
  for (let i = 0; i < 4; i++) {
    const { ctx, env: vars } = sessions[i];
    const args = caco.calls.find(call => call[call.indexOf("--session-id") + 1] === ctx.sessionId);
    if (names[i]) assert.equal(args[args.indexOf("--session-name") + 1], names[i]);
    else assert.equal(args.includes("--session-name"), false);
    assert.equal(vars.CACO_AGENT_ID, `visiting-s${i}`);
    assert.equal((await ctx.state.get("identity")).sessionId, ctx.sessionId);
    // /fork is a child conversation of the same Durable session, not a new identity.
    await module.observe({ type: "agent_start" }, { ...ctx, conversationId: `fork-${i}` });
  }
  assert.equal(caco.calls.length, 4);
  assert.equal(env.CACO_AGENT_ID, undefined, "worker environment is unchanged");

  // A new logical session (/clone), even with a copied receipt, is not its parent.
  const clone = sessionContext("clone", {}, "/same-checkout", "Clone's own name");
  await clone.ctx.state.set("identity", await sessions[0].ctx.state.get("identity"));
  await module.observe({ type: "agent_start" }, clone.ctx);
  assert.equal(caco.calls.length, 5);
  assert.equal(caco.calls[4][caco.calls[4].indexOf("--session-name") + 1], "Clone's own name");
  assert.equal(clone.env.CACO_AGENT_ID, "visiting-clone");
  assert.equal(sessions[0].env.CACO_AGENT_ID, "visiting-s0");
});

test("named Durable sessions preserve managed and disable precedence for manual and automatic registration", async () => {
  for (const [env, vars] of [
    [{ DISABLE_PI_CACO: "1" }, {}],
    [{}, { CACO_AGENT_ID: "managed", CACO_PROJECT: "p" }],
    [{ CACO_AGENT_ID: "managed", CACO_PROJECT: "p" }, {}],
    [{}, { CACO_AGENT_ID: "visiting-migrated", CACO_PROJECT: "p" }],
  ]) {
    const caco = fakeCaco();
    const module = createCacophonyModule({ env: { HOME: "/nonexistent", PI_CACO_AUTO_REGISTER: "1", CACO_PROJECT: "p", ...env }, settings: {}, execFileImpl: caco.execFileImpl });
    const { ctx } = sessionContext("preserved", vars);
    let nameReads = 0;
    ctx.getSessionName = async () => { nameReads++; return "Human name"; };
    await module.commands["caco-agent-register"].run("project=p", ctx);
    await module.observe({ type: "agent_start" }, ctx);
    assert.equal(nameReads, 0);
    assert.deepEqual(caco.calls, []);
  }
});

test("the cacophony section names the registered agent and carries the guidance", async () => {
  const section = identitySection();
  assert.equal(section.key, "cacophony");
  const read = (doc) => ({ read: { snapshot: async (token, key) => (token === MODULE_STATE_DOC && key === MODULE ? doc : undefined) } });
  assert.equal(await section.render(read(undefined), {}), undefined);
  const text = await section.render(read({ values: { identity: { agentId: "visiting-abc", project: "agent-utils", guidance: "Use beads." } } }), {});
  assert.match(text, /^This session is the Cacophony visiting agent visiting-abc in project agent-utils\./);
  assert.match(text, /CACO_AGENT_ID and CACO_PROJECT/);
  assert.match(text, /\n\nUse beads\.$/);
});

test("with auto-registration, a session's first run registers it once; managed sessions are left alone", async () => {
  const caco = fakeCaco({ id: "visiting-auto" });
  const module = createCacophonyModule({ env: { PI_CACO_AUTO_REGISTER: "1", CACO_PROJECT: "home", HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl });
  const { ctx, env } = sessionContext("pd-auto");
  const info = { sessionId: ctx.sessionId, state: ctx.state, env: ctx.env, cwd: ctx.cwd };
  await Promise.all([module.observe({ type: "agent_start" }, info), module.observe({ type: "agent_start" }, info)]);
  await module.observe({ type: "agent_start" }, info);
  assert.equal(caco.calls.length, 1, "registered once");
  assert.deepEqual(env, { CACO_AGENT_ID: "visiting-auto", CACO_PROJECT: "home" });
  await module.observe({ type: "message_end" }, info);
  assert.equal(caco.calls.length, 1);

  const managed = sessionContext("pd-managed", { CACO_AGENT_ID: "cluster-ctrl", CACO_PROJECT: "cacophony" });
  await module.observe({ type: "agent_start" }, { sessionId: "pd-managed", state: managed.ctx.state, env: managed.ctx.env });
  assert.equal(caco.calls.length, 1, "a managed session is not registered");
  await module.commands["caco-runtime"].run("", managed.ctx);
  assert.equal(managed.notices.at(-1), "managed cluster-ctrl in cacophony (environment)");

  // Without auto-registration nothing happens on a run.
  const manual = createCacophonyModule({ env: { CACO_PROJECT: "home", HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl });
  const quiet = sessionContext("pd-quiet");
  await manual.observe({ type: "agent_start" }, { sessionId: "pd-quiet", state: quiet.ctx.state, env: quiet.ctx.env });
  assert.equal(caco.calls.length, 1);
  await manual.commands["caco-runtime"].run("", quiet.ctx);
  assert.equal(quiet.notices.at(-1), "not registered; /caco-agent-register");
});

test("a pi-daemon session registers on the node's pi-daemon host, so caco delivers into it (cacophony bd-6cf22b)", async () => {
  const caco = fakeCaco({ id: "visiting-host" });
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: { project: "p", autoRegister: true }, execFileImpl: caco.execFileImpl, now: () => 5 });
  const { ctx } = sessionContext("pd-host", {}, "/work/host");
  await module.observe({ type: "agent_start" }, { sessionId: ctx.sessionId, state: ctx.state, env: ctx.env, cwd: ctx.cwd });
  assert.deepEqual(caco.calls.at(-1).slice(-3), ["--ahp-host", "pi-daemon", "--json"]);
  assert.equal((await ctx.state.get("identity")).ahpHost, "pi-daemon");

  // An older caco refuses the flag: the session registers as before, without a host.
  const older = fakeCaco({ id: "visiting-older", olderCaco: true });
  const legacy = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: { project: "p", autoRegister: true }, execFileImpl: older.execFileImpl, now: () => 5 });
  const second = sessionContext("pd-older", {}, "/work/older");
  await legacy.observe({ type: "agent_start" }, { sessionId: second.ctx.sessionId, state: second.ctx.state, env: second.ctx.env, cwd: second.ctx.cwd });
  assert.equal(older.calls.length, 2);
  assert.ok(!older.calls[1].includes("--ahp-host"));
  const identity = await second.ctx.state.get("identity");
  assert.equal(identity.agentId, "visiting-older");
  assert.equal(identity.ahpHost, undefined);
});

test("an older caco cannot bind a visitor: it is retried later, and /caco-agent-register binds it on demand", async () => {
  let clock = 1_000;
  let older = true;
  const calls = [];
  const execFileImpl = (command, args, options, callback) => {
    calls.push(args);
    setImmediate(() => {
      if (older && args.includes("--ahp-host")) return callback(new Error("exit 1"), "", "received unrecognised flag(s): --ahp-host. Refusing to proceed");
      callback(null, JSON.stringify({ data: { id: "visiting-old", project: "p", session_id: "pd-retry" } }), "");
    });
  };
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl, now: () => clock });
  const { ctx, notices } = sessionContext("pd-retry", { CACO_AGENT_ID: "visiting-old", CACO_PROJECT: "p" }, "/work/retry");
  await ctx.state.set("identity", { agentId: "visiting-old", project: "p", sessionId: "pd-retry", registeredAt: 1, guidance: "" });
  const info = { sessionId: ctx.sessionId, state: ctx.state, env: ctx.env, cwd: ctx.cwd };

  await module.commands["caco-runtime"].run("", ctx);
  assert.match(notices.at(-1), /^visiting visiting-old in p \(registered .*\); messages wait in `caco msg inbox`/);

  // The node's caco predates host delivery: the identity stays unbound, and the next run within
  // the retry interval does not ask again.
  await module.observe({ type: "agent_start" }, info);
  const tried = calls.length;
  assert.equal((await ctx.state.get("identity")).ahpHost, undefined);
  clock += 60_000;
  await module.observe({ type: "agent_start" }, info);
  assert.equal(calls.length, tried);

  // /caco-agent-register binds on demand (an older caco says why it cannot).
  await module.commands["caco-agent-register"].run("", ctx);
  assert.match(notices.at(-1), /^Visiting agent visiting-old in p: messages wait in `caco msg inbox`/);

  // caco is updated: the next attempt after the interval binds the same identity.
  older = false;
  clock += 31 * 60_000;
  await module.observe({ type: "agent_start" }, info);
  assert.equal((await ctx.state.get("identity")).ahpHost, "pi-daemon");
  assert.equal((await ctx.state.get("identity")).agentId, "visiting-old");
  await module.commands["caco-runtime"].run("", ctx);
  assert.match(notices.at(-1), /; messages arrive in this session \(pi-daemon host\)$/);
  await module.commands["caco-agent-register"].run("", ctx);
  assert.equal(notices.at(-1), "Already the visiting agent visiting-old in p: messages arrive in this session (pi-daemon host).");
});

test("a visitor registered before host routing gets its host bound once (cacophony bd-6cf22b)", async () => {
  const caco = fakeCaco({ id: "visiting-old" });
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl, now: () => 7 });
  const { ctx } = sessionContext("pd-old", {}, "/work/old");
  await ctx.state.set("identity", { agentId: "visiting-old", project: "p", sessionId: "pd-old", registeredAt: 1, guidance: "" });
  const info = { sessionId: ctx.sessionId, state: ctx.state, env: ctx.env, cwd: ctx.cwd };
  await module.observe({ type: "agent_start" }, info);
  await module.observe({ type: "agent_start" }, info);
  assert.equal(caco.calls.length, 1, "bound once");
  assert.deepEqual(caco.calls[0].slice(0, 8), ["caco", "agent", "register", "--project", "p", "--session-id", "pd-old", "--checkout-root"]);
  assert.equal((await ctx.state.get("identity")).ahpHost, "pi-daemon");
  // A migrated session's inherited identity keeps its terminal route.
  const migrated = sessionContext("pd-migrated-bind", { CACO_AGENT_ID: "visiting-tui", CACO_PROJECT: "p" }, "/work/migrated");
  await module.observe({ type: "agent_start" }, { sessionId: migrated.ctx.sessionId, state: migrated.ctx.state, env: migrated.ctx.env, cwd: migrated.ctx.cwd });
  await module.observe({ type: "agent_start" }, { sessionId: migrated.ctx.sessionId, state: migrated.ctx.state, env: migrated.ctx.env, cwd: migrated.ctx.cwd });
  assert.equal(caco.calls.length, 1);
});

test("auto-registration infers the checkout's project on the first run, uses a session's own CACOPHONY_PROJECT, and leaves an unclaimed checkout alone", async () => {
  // Nothing configured: the project the checkout's git remotes match, on the session's first run.
  const caco = fakeCaco({ id: "visiting-inferred", preview: { project: "agent-utils", source: "cwd git remote" } });
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: { autoRegister: true }, execFileImpl: caco.execFileImpl, now: () => 1 });
  const fresh = sessionContext("pd-fresh", {}, "/work/agent-utils");
  await module.commands["caco-runtime"].run("", fresh.ctx);
  assert.match(fresh.notices.at(-1), /not registered \(registers on its next run, in the project this checkout's git remotes match\)/);
  assert.equal(caco.calls.length, 0, "a session that has not run is not registered");
  await module.observe({ type: "agent_start" }, fresh.ctx);
  assert.deepEqual(caco.calls.map((call) => call.slice(1, 4)), [["agent", "register", "--preview"], ["agent", "register", "--project"]]);
  assert.equal(caco.calls[1][4], "agent-utils");
  assert.deepEqual(fresh.env, { CACO_AGENT_ID: "visiting-inferred", CACO_PROJECT: "agent-utils" });
  await module.observe({ type: "agent_start" }, fresh.ctx);
  assert.equal(caco.calls.length, 2, "once");

  // A session's own CACOPHONY_PROJECT names it; no inference.
  const named = sessionContext("pd-named", { CACOPHONY_PROJECT: "cacophony" }, "/work/cacophony");
  await module.observe({ type: "agent_start" }, named.ctx);
  assert.deepEqual(caco.calls.at(-1).slice(1, 5), ["agent", "register", "--project", "cacophony"]);
  assert.equal(caco.calls.filter((call) => call.includes("--preview")).length, 1);

  // A checkout no project claims: unregistered and silent, not asked again on every run.
  let clock = 1;
  const none = fakeCaco({ preview: { project: "scratch", source: "derived path name" } });
  const quiet = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: { autoRegister: true }, execFileImpl: none.execFileImpl, now: () => clock });
  const scratch = sessionContext("pd-scratch", {}, "/tmp/scratch");
  await quiet.observe({ type: "agent_start" }, scratch.ctx);
  await quiet.observe({ type: "agent_start" }, scratch.ctx);
  assert.equal(none.calls.length, 1, "one preview");
  assert.deepEqual(scratch.env, {});
  assert.deepEqual(scratch.notices, []);
  // However long it runs there (bd-a84b19); a new directory is asked about once.
  for (let i = 0; i < 5; i++) {
    clock += 31 * 60_000;
    await quiet.observe({ type: "agent_start" }, scratch.ctx);
  }
  assert.equal(none.calls.length, 1, "not asked again in that directory");
  await quiet.commands["caco-agent-register"].run("", scratch.ctx);
  assert.equal(none.calls.length, 2, "the operator's command still asks");
  scratch.ctx.cwd = "/tmp/another";
  await quiet.observe({ type: "agent_start" }, scratch.ctx);
  clock += 31 * 60_000;
  await quiet.observe({ type: "agent_start" }, scratch.ctx);
  assert.equal(none.calls.length, 3);
  assert.equal(none.cwds.at(-1), "/tmp/another");

  // A daemon that cannot be reached is asked again after 30 minutes.
  const down = fakeCaco({ fail: true });
  const offline = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: { autoRegister: true, project: "p" }, execFileImpl: down.execFileImpl, now: () => clock });
  const waiting = sessionContext("pd-offline", {}, "/work/p");
  await offline.observe({ type: "agent_start" }, waiting.ctx);
  clock += 29 * 60_000;
  await offline.observe({ type: "agent_start" }, waiting.ctx);
  assert.equal(down.calls.length, 1);
  clock += 60_000;
  await offline.observe({ type: "agent_start" }, waiting.ctx);
  assert.equal(down.calls.length, 2);
});

test("a refusal that will not change is asked for once per directory and project, registering or binding (bd-a84b19)", async () => {
  // A home directory with managed checkouts inside, as caco 1.2.2060 refuses it.
  const collision = "error: daemon error: visiting checkout collision with managed agent 0646bb9ba8726c6e (state: running, project: agent-utils, node: ms-dev-1); its checkout /home/u/.cacophony/agents/a/checkout is inside the visiting root /home/u; no custody transferred.";
  const caco = fakeCaco({ fail: collision });
  let clock = 1;
  const module = createCacophonyModule({ env: { HOME: "/nonexistent", CACO_PROJECT: "collective" }, settings: { autoRegister: true }, execFileImpl: caco.execFileImpl, now: () => clock });
  const runs = async (ctx, count = 4) => {
    for (let i = 0; i < count; i++) {
      await module.observe({ type: "agent_start" }, ctx);
      clock += 35 * 60_000;
    }
    return caco.calls.length;
  };
  const home = sessionContext("pd-home", {}, "/home/u");
  assert.equal(await runs(home.ctx), 1);
  await module.commands["caco-agent-register"].run("", home.ctx);
  assert.match(home.notices.at(-1), /registration failed: error: daemon error: visiting checkout collision/);
  assert.equal(caco.calls.length, 2, "the operator's command still asks");
  home.ctx.cwd = "/work/another";
  assert.equal(await runs(home.ctx), 3, "another directory");

  // A visitor from before host routing, whose binding caco refuses the same way.
  const old = sessionContext("pd-unbound", {}, "/home/u");
  await old.ctx.state.set("identity", { agentId: "visiting-old", project: "collective", sessionId: "pd-unbound", registeredAt: 1, guidance: "" });
  assert.equal(await runs(old.ctx), 4);
  assert.equal((await old.ctx.state.get("identity")).agentId, "visiting-old");
});

test("archive removes only the visitor, and unarchive restores its saved project after a restart (bd-dd7e73)", async () => {
  const first = fakeCaco();
  const session = sessionContext("mine", {}, "/work/p", "Before");
  const { ctx, env } = session;
  ctx.env.all = async () => ({ ...env });
  const module = createCacophonyModule({ env: {}, settings: {}, execFileImpl: first.execFileImpl });
  await module.commands["caco-agent-register"].run("project=mine", ctx);
  await module.onArchive(ctx);
  await module.onArchive(ctx);
  assert.deepEqual(first.calls.map(call => call[2]), ["register", "deregister"]);
  assert.deepEqual(first.calls[1].slice(3), ["--id", "visiting-abc", "--json"]);
  assert.deepEqual(env, {});
  assert.equal(await ctx.state.get("identity"), undefined);
  assert.equal(await ctx.state.get("deregistered"), undefined);
  await module.commands["caco-runtime"].run("", ctx);
  assert.match(session.notices.at(-1), /archived visiting-abc in mine/);

  const second = fakeCaco({ id: "visiting-back" });
  const again = createCacophonyModule({ env: {}, settings: { project: "other" }, execFileImpl: second.execFileImpl });
  session.setSessionName("After");
  await again.onUnarchive(ctx);
  await again.onUnarchive(ctx);
  assert.deepEqual(second.calls, [["caco", "agent", "register", "--project", "mine", "--session-id", "mine",
    "--checkout-root", "/work/p", "--session-name", "After", "--ahp-host", "pi-daemon", "--json"]]);
  assert.deepEqual(env, { CACO_AGENT_ID: "visiting-back", CACO_PROJECT: "mine" });
  assert.equal((await ctx.state.get("identity")).agentId, "visiting-back");
  assert.equal(await ctx.state.get("archivedVisitor"), undefined);
});

test("archive waits for first registration, blocks another run and respects a manual opt-out while archived", async () => {
  const caco = fakeCaco();
  const module = createCacophonyModule({ env: {}, settings: { autoRegister: true, project: "p" }, execFileImpl: caco.execFileImpl });
  const { ctx, env } = sessionContext();
  const start = () => module.observe({ type: "agent_start" }, ctx);
  await Promise.all([start(), module.onArchive(ctx), start()]);
  assert.deepEqual(caco.calls.map(call => call[2]), ["register", "deregister"]);
  await module.commands["caco-agent-deregister"].run("", ctx);
  await module.onUnarchive(ctx);
  await start();
  assert.deepEqual(env, {});
  assert.equal(caco.calls.length, 2);
  assert.equal(await ctx.state.get("archivedVisitor"), undefined);
  assert.ok(await ctx.state.get("deregistered"));
});

test("marks ignore fresh, managed, disabled, explicitly deregistered and foreign sessions", async () => {
  const caco = fakeCaco();
  const options = { env: {}, settings: { autoRegister: true, project: "p" }, execFileImpl: caco.execFileImpl };
  const module = createCacophonyModule(options);
  const visitor = { CACO_AGENT_ID: "visiting-parent", CACO_PROJECT: "p" };
  const clone = sessionContext("clone", visitor);
  const parent = { sessionId: "parent", agentId: "visiting-parent", project: "p" };
  await clone.ctx.state.set("identity", parent);
  await clone.ctx.state.set("archivedVisitor", parent);
  const optedOut = sessionContext("out");
  await module.commands["caco-agent-deregister"].run("", optedOut.ctx);
  const managed = sessionContext("native", { CACO_AGENT_ID: "controller", CACO_PROJECT: "p" });
  for (const { ctx, env } of [clone, managed, optedOut, sessionContext("fresh")]) {
    const before = { ...env };
    await module.onArchive(ctx);
    await module.onUnarchive(ctx);
    assert.deepEqual(env, before);
  }
  const disabled = createCacophonyModule({ ...options, env: { DISABLE_PI_CACO: "1" } });
  await disabled.onArchive(sessionContext("off", visitor).ctx);
  assert.deepEqual(caco.calls, []);
});

test("archive of a migrated visitor: preserve on refusal, do not revive a stale id, retry a failed restore", async () => {
  const visitor = { CACO_AGENT_ID: "visiting-tui", CACO_PROJECT: "original" };
  const { ctx, env } = sessionContext("migrated", visitor);
  const moduleFor = caco => createCacophonyModule({ env: {}, settings: {}, execFileImpl: caco.execFileImpl });
  const refused = moduleFor(fakeCaco({ deregister: () => ({ code: "busy" }) }));
  await assert.rejects(refused.onArchive(ctx), /busy/);
  assert.deepEqual(env, visitor);
  assert.equal(await ctx.state.get("archivedVisitor"), undefined);

  const gone = fakeCaco({ deregister: () => ({ code: "agent_not_found" }) });
  const stale = sessionContext("stale", visitor);
  await moduleFor(gone).onArchive(stale.ctx);
  await moduleFor(gone).onUnarchive(stale.ctx);
  assert.deepEqual(gone.calls.map(call => call[2]), ["deregister"]);
  assert.deepEqual(stale.env, {});

  const ok = fakeCaco();
  await moduleFor(ok).onArchive(ctx);
  await assert.rejects(moduleFor(fakeCaco({ fail: true })).onUnarchive(ctx), /daemon unavailable/);
  assert.deepEqual(env, {});
  assert.equal((await ctx.state.get("archivedVisitor")).project, "original");
  await moduleFor(ok).commands["caco-agent-register"].run("", ctx);
  assert.deepEqual(env, { CACO_AGENT_ID: "visiting-abc", CACO_PROJECT: "original" });
  assert.equal(await ctx.state.get("archivedVisitor"), undefined);
});

test("/caco-agent-deregister removes the registration, and the session stays unregistered until the operator registers it", async () => {
  const caco = fakeCaco({ id: "visiting-auto" });
  const module = createCacophonyModule({ env: { PI_CACO_AUTO_REGISTER: "1", CACO_PROJECT: "home", CACO_BIN: "/opt/caco", HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl, now: () => 7 });
  const { ctx, env, notices } = sessionContext("pd-leave");
  const info = { sessionId: ctx.sessionId, state: ctx.state, env: ctx.env, cwd: ctx.cwd };
  await module.observe({ type: "agent_start" }, info);
  assert.deepEqual(env, { CACO_AGENT_ID: "visiting-auto", CACO_PROJECT: "home" });

  await module.commands["caco-agent-deregister"].run("now", ctx);
  assert.equal(notices.at(-1), "Usage: /caco-agent-deregister");
  await module.commands["caco-agent-deregister"].run("", ctx);
  assert.deepEqual(caco.calls.at(-1), ["/opt/caco", "agent", "deregister", "--id", "visiting-auto", "--json"]);
  assert.equal(notices.at(-1), "Deregistered visiting-auto from home; this session stays unregistered until /caco-agent-register.");
  assert.equal(await ctx.state.get("identity"), undefined);
  assert.deepEqual(await ctx.state.get("deregistered"), { agentId: "visiting-auto", project: "home", at: 7 });
  assert.deepEqual(env, {}, "its shell is no longer the agent");
  // The prompt no longer names an agent.
  const read = { snapshot: async () => ({ values: { deregistered: await ctx.state.get("deregistered") } }) };
  assert.equal(await identitySection().render({ read }, {}), undefined);

  // Auto-registration is on, and the session runs again: nothing registers it.
  const registrations = () => caco.calls.filter((call) => call[2] === "register").length;
  assert.equal(registrations(), 1);
  await module.observe({ type: "agent_start" }, info);
  await module.observe({ type: "agent_start" }, info);
  assert.equal(registrations(), 1, "no automatic registration after the operator's deregistration");
  assert.deepEqual(env, {});
  await module.commands["caco-runtime"].run("", ctx);
  assert.equal(notices.at(-1), "not registered (was visiting-auto in home, deregistered 1970-01-01T00:00:00.007Z); it stays so until /caco-agent-register");
  // Again: nothing to remove, and caco is not asked.
  const before = caco.calls.length;
  await module.commands["caco-agent-deregister"].run("", ctx);
  assert.equal(notices.at(-1), "Not registered, and it stays so until /caco-agent-register.");
  assert.equal(caco.calls.length, before);

  // The operator's command registers it again, and automatic behaviour is as before.
  await module.commands["caco-agent-register"].run("", ctx);
  assert.equal(registrations(), 2);
  assert.match(notices.at(-1), /^Registered as Cacophony visiting agent visiting-auto in project home/);
  assert.equal(await ctx.state.get("deregistered"), undefined);
  assert.deepEqual(env, { CACO_AGENT_ID: "visiting-auto", CACO_PROJECT: "home" });
});

test("/caco-agent-deregister leaves managed agents alone, marks an unregistered session, and says when caco refuses", async () => {
  // Cacophony no longer knows the agent: the session forgets it all the same.
  const gone = fakeCaco({ deregister: (id) => ({ code: "agent_not_found", message: `daemon error: agent not found: ${id}` }) });
  const module = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: gone.execFileImpl, now: () => 3 });
  const stale = sessionContext("pd-stale");
  await module.commands["caco-agent-register"].run("project=home", stale.ctx);
  await module.commands["caco-agent-deregister"].run("", stale.ctx);
  assert.equal(stale.notices.at(-1), "Deregistered visiting-abc from home (Cacophony no longer knew it); this session stays unregistered until /caco-agent-register.");
  assert.equal(await stale.ctx.state.get("identity"), undefined);
  assert.deepEqual(stale.env, {});

  // Any other refusal: nothing changes here.
  const refusing = fakeCaco({ deregister: () => ({ code: "forbidden", message: "daemon error: managed agents are refused" }) });
  const strict = createCacophonyModule({ env: { HOME: "/nonexistent" }, settings: {}, execFileImpl: refusing.execFileImpl });
  const kept = sessionContext("pd-kept");
  await strict.commands["caco-agent-register"].run("project=home", kept.ctx);
  await strict.commands["caco-agent-deregister"].run("", kept.ctx);
  assert.equal(kept.notices.at(-1), "Cacophony deregistration failed: daemon error: managed agents are refused");
  assert.equal((await kept.ctx.state.get("identity")).agentId, "visiting-abc");
  assert.equal(await kept.ctx.state.get("deregistered"), undefined);
  assert.deepEqual(kept.env, { CACO_AGENT_ID: "visiting-abc", CACO_PROJECT: "home" });

  // A managed agent's identity is Cacophony's.
  const caco = fakeCaco();
  const auto = createCacophonyModule({ env: { PI_CACO_AUTO_REGISTER: "1", CACO_PROJECT: "home", HOME: "/nonexistent" }, settings: {}, execFileImpl: caco.execFileImpl, now: () => 4 });
  const managed = sessionContext("pd-managed-3", { CACO_AGENT_ID: "cluster-ctrl", CACO_PROJECT: "cacophony" });
  await auto.commands["caco-agent-deregister"].run("", managed.ctx);
  assert.equal(managed.notices.at(-1), "This session is a managed Cacophony agent: it is not deregistered here.");
  assert.deepEqual(caco.calls, []);
  assert.deepEqual(managed.env, { CACO_AGENT_ID: "cluster-ctrl", CACO_PROJECT: "cacophony" });

  // A session that never registered: the command keeps it that way.
  const fresh = sessionContext("pd-fresh");
  await auto.commands["caco-agent-deregister"].run("", fresh.ctx);
  assert.equal(fresh.notices.at(-1), "Not registered; it now stays so (no automatic registration) until /caco-agent-register.");
  await auto.observe({ type: "agent_start" }, { sessionId: "pd-fresh", state: fresh.ctx.state, env: fresh.ctx.env, cwd: fresh.ctx.cwd });
  assert.deepEqual(caco.calls, [], "its first run registers nothing");

  // A visitor carried over by /migrate, before or after its first run here.
  const carried = sessionContext("pd-carried", { CACO_AGENT_ID: "visiting-tui", CACO_PROJECT: "home" });
  await auto.commands["caco-agent-deregister"].run("", carried.ctx);
  assert.deepEqual(caco.calls.at(-1).slice(1), ["agent", "deregister", "--id", "visiting-tui", "--json"]);
  assert.deepEqual(carried.env, {});
  await auto.observe({ type: "agent_start" }, { sessionId: "pd-carried", state: carried.ctx.state, env: carried.ctx.env, cwd: carried.ctx.cwd });
  assert.equal(await carried.ctx.state.get("identity"), undefined, "its variables do not bring it back");
  assert.equal(caco.calls.filter((call) => call[2] === "register").length, 0);
});
