// Entry preferences are separate from microphone settings and call aliases. Snapshot
// them once on transition into /call; editing the next call never opens the mic.
import { validateSinkName } from "./pulse-sinks.js";

const levels = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh"];

function namedSinks(values) {
  if (!Array.isArray(values)) throw new Error("mute_sinks needs named sinks");
  const sinks = new Set();
  for (const value of values) {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || /^(-|\d+$)/.test(name)) throw new Error("mute_sinks needs sink names, not indexes or options");
    sinks.add(validateSinkName(name));
  }
  if (sinks.size > 16) throw new Error("mute_sinks accepts up to 16 sinks");
  return [...sinks];
}

export function callSettings(profile, saved) {
  const level = saved?.thinkingLevel ?? profile?.thinkingLevel;
  let muteSinks = [];
  try { muteSinks = namedSinks(saved?.muteSinks ?? profile?.muteSinks ?? []); }
  catch { /* A malformed profile must never prevent calls or change a mixer. */ }
  return { thinkingLevel: levels.includes(level) ? level : "inherit", muteSinks };
}

export function changeCallSettings(saved, values) {
  const next = { ...saved };
  for (const [key, value] of Object.entries(values)) {
    if (key === "thinking") {
      if (value === "default") delete next.thinkingLevel;
      else if (levels.includes(value)) next.thinkingLevel = value;
      else throw new Error(`thinking must be ${levels.join("|")}|default`);
    } else if (key === "mute_sinks") {
      if (value === "default") delete next.muteSinks;
      else next.muteSinks = value === "off" ? [] : namedSinks(value.split(","));
    } else throw new Error("use /call settings thinking=low mute_sinks=music,radio (or off); default resets a preference");
  }
  return next;
}

export function describeCallSettings({ thinkingLevel, muteSinks }) {
  return `thinking=${thinkingLevel ?? "inherit"} · mute_sinks=${muteSinks?.join(",") || "off"}`;
}
