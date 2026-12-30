// Cacophony's decision queue as the `caco` CLI shows it, for the tests of async_choice's mirror.

/** `answers`: what the next calls get instead of a reply, in order: "down" (no daemon: `ok: false` with exit 0), "hangs", "busy" (`resolved: false`, still open). */
export function fakeCaco({ answers = [] } = {}) {
  const calls = [];
  const decisions = new Map();
  const reply = (args) => {
    const value = (flag) => args[args.indexOf(flag) + 1];
    const [, verb] = args;
    const now = answers.shift();
    if (now === "down") return { stdout: { ok: false, error: { code: "daemon_down", message: "caco-daemon is not running" } } };
    if (now === "hangs") return { error: "timed out after 30s" };
    const decision = decisions.get(value("--id"));
    if (verb === "file") {
      const id = `decision-${decisions.size + 1}`;
      decisions.set(id, { id, status: "active", question: value("--question"), context: value("--context"), filer: value("--filer"), options: args.filter((_, index) => args[index - 1] === "--option"), filed_at: new Date().toISOString() });
      return { stdout: { ok: true, data: { decision_id: id, inserted: true } } };
    }
    if (verb === "list") return { stdout: { ok: true, data: { decisions: [...decisions.values()].filter((entry) => entry.status === "active") } } };
    if (verb === "show") return { stdout: { ok: true, data: decision ?? { found: false } } };
    const ended = verb === "resolve" ? "resolved" : "discarded";
    if (decision === undefined) return { stdout: { ok: true, data: { [ended]: false, error: `no such decision` } } };
    if (now === "busy" || decision.status !== "active") return { stdout: { ok: true, data: { [ended]: false } } };
    const text = args.find((arg) => arg.startsWith("--freeform-text="))?.slice("--freeform-text=".length);
    decision.status = ended;
    if (verb === "resolve") decision.resolution = text === undefined ? { selected_index: Number(value("--selected-index")) } : { freeform_text: text };
    return { stdout: { ok: true, data: { [ended]: true } } };
  };
  return {
    calls,
    decisions,
    answers,
    verbs: () => calls.map((args) => args[1]),
    /** As node's execFile. */
    execFile(_command, args, _options, callback) {
      calls.push(args);
      const { stdout, error } = reply(args);
      callback(error === undefined ? null : new Error(error), stdout === undefined ? "" : JSON.stringify(stdout), "");
    },
    /** As a session's execution environment, whose own identity is `identity`. */
    env: ({ agentId = "a1", project = "p" } = {}) => ({
      async exec([command, ...args], options) {
        // Who the session is, or its caco with the arguments after the script and its name.
        const [, , name, ...given] = args;
        if (command !== "sh" || (name !== undefined && name !== "caco")) throw new Error(`unexpected command ${command}`);
        if (name === undefined) {
          options.onOutput(`${agentId}\n${project}\n\n`, undefined, { stream: "stdout" });
          return { ok: true, value: { exitCode: 0 } };
        }
        calls.push(given);
        const { stdout, error } = reply(given);
        if (error !== undefined) return { ok: false, error: { message: error } };
        options.onOutput(JSON.stringify(stdout), undefined, { stream: "stdout" });
        return { ok: true, value: { exitCode: 0 } };
      },
    }),
  };
}
