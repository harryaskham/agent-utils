// Tools seldom needed, loaded only when an agent looks for them (bd-238139).
//
// A declared tool is in every request of every conversation, used or not. An on-demand one is
// found and loaded with `tool_search`, which both hosts have:
// - TUI Pi: registered with `exposure: "deferred"`, by onDemandTools() here;
// - pi-daemon: marked `deferred: true`, by durable/tools.mjs, where the host's tool_search finds
//   a module's tools (`Symbol.for("pi-daemon.moduleToolSearch")`; an earlier host would leave
//   them out of reach, so there they are declared as before).
// Both from the next Pi update (next-tools.js), since it changes the tool list.
import { nextTools } from "./next-tools.js";

const TOOL_SEARCH = "tool_search";

/** Whether this pi-daemon's tool_search finds the tools a module defers, and they are to be deferred. */
export function defersModuleTools({ next = nextTools("durable"), host = globalThis } = {}) {
  return next && host[Symbol.for("pi-daemon.moduleToolSearch")] === true;
}

/**
 * How a TUI extension registers its on-demand tools: `register(definition)`. tool_search is
 * switched on for them when the session starts; where there is none (it was disabled), they are
 * declared after all rather than lost.
 */
export function onDemandTools(pi, { next = nextTools("tui") } = {}) {
  if (!next) return (definition) => pi.registerTool?.(definition);
  const names = [];
  pi.on?.("session_start", () => {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const active = pi.getActiveTools();
    const searchable = (pi.getAllTools?.() ?? []).some((tool) => tool.name === TOOL_SEARCH);
    const missing = (searchable ? [TOOL_SEARCH] : names).filter((name) => !active.includes(name));
    if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
  });
  return (definition) => {
    names.push(definition.name);
    pi.registerTool?.({ ...definition, exposure: "deferred" });
  };
}
