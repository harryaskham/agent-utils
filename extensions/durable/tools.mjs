// Durable adaptor: agent-utils' TUI tool extensions in pi-daemon sessions (bd-74502e).
//
// List this file in a pi-daemon profile's `extensions:`. It runs these TUI
// extensions against a capturing `pi` (../lib/durable-tui-tools.js) and exposes
// the tools they register as one Durable extension, so pi-daemon sessions get the
// same tools as TUI Pi: search_web, xvfb_* and android_* (and the macOS-native
// tools on macOS). Slack's slack_* tools ship with Slick
// (share/slick/pi/pi-daemon/slick.mjs). Their commands, hooks and widgets are TUI
// behaviour and are not carried over; tool calls run in the session's directory,
// `pi.exec` through the session's own environment, and UI prompts are answered
// headlessly (confirmations decline).
//
// Every tool's schema is in each request's context. AGENT_UTILS_DURABLE_TOOLS edits the
// default families: `+name` (or a bare name) adds one and `-name` removes one, comma- or
// space-separated, e.g. `+macos-native,-android`. xvfb and android are seldom used, so from the
// next Pi update they are found with tool_search instead of declared (../lib/on-demand-tools.js);
// naming one (`+android`) declares it. end_quietly is new, so it too is offered from the next Pi
// update, or at once where the host names it (`+end-quietly`).
//
// Configuration comes from the worker's environment and the files each tool
// already reads (e.g. Pi's auth.json for search_web's Copilot token).

import { adaptTuiToolExtension } from "../lib/durable-tui-tools.js";
import { nextTools } from "../lib/next-tools.js";
import { defersModuleTools } from "../lib/on-demand-tools.js";

/** Every family this module can adapt, by name; loaded only when selected. */
export const TOOL_FAMILIES = {
  "web-search": () => import("../web-search.js"),
  "xvfb": () => import("../xvfb.js"),
  "android": () => import("../android.js"),
  "macos-native": () => import("../macos-native.js"),
  "end-quietly": async () => ({ default: (await import("../end-quietly.js")).registerEndQuietly }),
};

/** The families pi-daemon sessions get without AGENT_UTILS_DURABLE_TOOLS. */
export function defaultToolFamilies(platform = process.platform, next = nextTools("durable")) {
  return ["web-search", "xvfb", "android", ...(platform === "darwin" ? ["macos-native"] : []), ...(next ? ["end-quietly"] : [])];
}

/** Found with tool_search rather than declared, where the host can. */
export const ON_DEMAND_FAMILIES = new Set(["xvfb", "android"]);

/** The selected families, in TOOL_FAMILIES order, those `spec` names itself, and the unknown names it gave. */
export function selectToolFamilies(spec = "", platform = process.platform) {
  const selected = new Set(defaultToolFamilies(platform));
  const named = new Set();
  const unknown = [];
  for (const token of String(spec).split(/[\s,]+/).filter(Boolean)) {
    const remove = token.startsWith("-");
    const name = token.replace(/^[+-]/, "");
    if (!Object.hasOwn(TOOL_FAMILIES, name)) unknown.push(name);
    else if (remove) selected.delete(name);
    else {
      selected.add(name);
      named.add(name);
    }
  }
  return { families: Object.keys(TOOL_FAMILIES).filter((name) => selected.has(name)), named, unknown };
}

const { families, named, unknown } = selectToolFamilies(process.env.AGENT_UTILS_DURABLE_TOOLS);
const deferring = defersModuleTools();
const tools = [];
const failures = unknown.map((name) => `${name}: unknown tool family`);
for (const name of families) {
  try {
    const { default: factory } = await TOOL_FAMILIES[name]();
    const adapted = await adaptTuiToolExtension(factory);
    const onDemand = deferring && ON_DEMAND_FAMILIES.has(name) && !named.has(name);
    tools.push(...(onDemand ? adapted.map((tool) => ({ ...tool, deferred: true })) : adapted));
  } catch (error) {
    // One extension failing to load leaves the others' tools.
    failures.push(`${name}: ${error?.message ?? error}`);
  }
}
if (failures.length) {
  try { process.stderr.write(`agent-utils durable tools: not loaded: ${failures.join("; ")}\n`); } catch {}
}

export const extension = { name: "agent-utils-tools", tools };
