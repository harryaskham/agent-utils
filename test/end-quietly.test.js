// end_quietly (bd-00582a): a turn with nothing to report ends without a reply, and without speech.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import endQuietly, { registerEndQuietly } from "../extensions/end-quietly.js";
import { adaptTuiToolExtension } from "../extensions/lib/durable-tui-tools.js";
import { endsQuietly } from "../extensions/lib/quiet-turn.js";

const tools = (register) => { const found = []; register({ registerTool: (tool) => found.push(tool) }); return found; };
/** Runs `body` with `env` set, then puts the environment back. */
const withEnv = (env, body) => {
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  try { return body(); } finally {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
};

test("end_quietly ends the turn and keeps the reason on one line, for whoever reads it", async () => {
  const [tool] = tools(registerEndQuietly);
  const said = await tool.execute("t1", { why: " no new mail\nsince 12:15. " });
  assert.equal(said.terminate, true);
  assert.deepEqual(said.content, [{ type: "text", text: "Nothing to report: no new mail since 12:15." }]);
  assert.deepEqual(said.details, { quiet: true, why: "no new mail since 12:15." });
  const bare = await tool.execute("t2");
  assert.deepEqual([bare.content[0].text, bare.details], ["Nothing to report.", { quiet: true }]);
  assert.ok(!(tool.parameters.required ?? []).includes("why"));
});

test("in pi-daemon its result asks Durable to end the run, as no other adapted tool does", async () => {
  const [tool] = await adaptTuiToolExtension(registerEndQuietly);
  const said = await tool.execute({ why: "quiet" }, { callId: "c1" }, {});
  assert.deepEqual(said.control, { terminate: true });
  assert.equal(said.output[0].text, "Nothing to report: quiet.");
  const [plain] = await adaptTuiToolExtension((pi) => pi.registerTool({ name: "plain", execute: async () => ({ content: [], terminate: false }) }));
  assert.equal("control" in await plain.execute({}, {}, {}), false);
});

test("Pi offers it from the next Pi update, and PI_END_QUIETLY_TOOL=0 leaves it out", () => {
  const offered = (env) => withEnv(env, () => tools(endQuietly).length);
  assert.equal(offered({ AGENT_UTILS_NEXT_TOOLS: "0" }), 0);
  assert.equal(offered({ AGENT_UTILS_NEXT_TOOLS: "1" }), 1);
  assert.equal(offered({ AGENT_UTILS_NEXT_TOOLS: "1", PI_END_QUIETLY_TOOL: "0" }), 0);
  assert.ok(JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).pi.extensions.includes("./extensions/end-quietly.js"));
});

test("only a reply whose every call is end_quietly ends the turn quietly", () => {
  const call = (name) => ({ name });
  assert.equal(endsQuietly([call("end_quietly")]), true);
  for (const calls of [[], undefined, [call("bash")], [call("bash"), call("end_quietly")]]) assert.equal(endsQuietly(calls), false);
});
