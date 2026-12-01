import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const DEFAULT_FIELDS = Object.freeze({
  topLeft: [],
  topRight: ["model", "effort"],
  topCenter: [],
  bottomRight: ["mcp", "cost", "context"],
  bottomLeft: ["directory"],
  bottomCenter: ["branch", "diff"],
});
const KNOWN_FIELDS = new Set(["model", "effort", "mcp", "loops", "cost", "context", "cache", "directory", "agent", "lane", "branch", "diff", "speech", "meter", "working", "scrollUp", "scrollDown"]);
// What the editor itself writes into its borders (pi-client's embedded working status, the
// "↑ N more" / "↓ N more" scroll markers) becomes chips; unless placed explicitly, they go here.
const BORDER_FIELDS = Object.freeze([["working", "topLeft", "start"], ["scrollUp", "topRight", "end"], ["scrollDown", "bottomRight", "end"]]);
const BORDER_RE = /^[─━═]/;
const SCROLL_RE = /([↑↓])\s*(\d+)\s*more/;
const FIELD_ALIASES = Object.freeze({ cwd: "directory", caco: "agent", cacophony: "agent", fork: "lane", thinking: "effort", stt: "speech", ptt: "speech", mic: "speech", recording: "speech", volume: "meter", level: "meter", db: "meter" });
// Chip text that display aliases may rewrite (view only: colours, compaction and logic keep the
// real values). "provider" and "model" are the model chip's two halves.
const ALIAS_FIELDS = Object.freeze(["provider", "model", "effort", "directory", "branch"]);
const MAX_ALIASES = 256;
const METER_RAMP = "▁▂▃▄▅▆▇█";
const POWERLINE = Object.freeze({ left: "", right: "", chevron: "", vertical: "▌" });

function bool(value, fallback = false) {
  if (value == null) return fallback;
  if (typeof value === "boolean") return value;
  return !/^(0|false|off|no|disabled)$/i.test(String(value).trim());
}

function fields(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  for (const item of value) {
    const key = FIELD_ALIASES[String(item || "").trim().toLowerCase()] || String(item || "").trim().toLowerCase();
    if (KNOWN_FIELDS.has(key) && !out.includes(key)) out.push(key);
  }
  return out;
}

export function resolveEditorChipsConfig(settings = {}, env = process.env) {
  const config = resolveConfiguredChips(settings, env);
  // The editor's own border labels always have a chip: where configured, else their default place.
  const placed = editorChipFieldSet(config);
  for (const [field, group, at] of BORDER_FIELDS) {
    if (placed.has(field)) continue;
    config[group] = at === "start" ? [field, ...config[group]] : [...config[group], field];
  }
  // A Cacophony agent's chip has a place of its own where a directory is shown and it is not
  // placed: just before the git branch, else before the directory. (It used to stand in for the
  // directory, and the two then swapped as the agent's state came and went.)
  if (!placed.has("agent") && placed.has("directory")) {
    const before = CHIP_GROUPS.some((group) => config[group].includes("branch")) ? "branch" : "directory";
    const group = CHIP_GROUPS.find((name) => config[name].includes(before));
    const at = config[group].indexOf(before);
    config[group] = [...config[group].slice(0, at), "agent", ...config[group].slice(at)];
  }
  // A fork's lane (bd-fd98a3) has a place of its own unless placed: just after the working chip.
  if (!placed.has("lane")) {
    const group = CHIP_GROUPS.find((name) => config[name].includes("working")) ?? "topLeft";
    const at = config[group].indexOf("working") + 1;
    config[group] = [...config[group].slice(0, at), "lane", ...config[group].slice(at)];
  }
  return config;
}

const CHIP_GROUPS = Object.freeze(["bottomCenter", "bottomLeft", "bottomRight", "topLeft", "topCenter", "topRight"]);

function resolveConfiguredChips(settings, env) {
  const raw = settings?.agentUtils?.editorChips || settings?.editorChips || {};
  const envEnabled = String(env.PI_EDITOR_CHIPS_ENABLED ?? "").trim();
  const enabled = envEnabled === ""
    ? bool(raw.enabled ?? raw.enable, false)
    : bool(envEnabled, false);
  return {
    enabled,
    topLeft: fields(raw.topLeft, DEFAULT_FIELDS.topLeft),
    topRight: fields(raw.topRight, DEFAULT_FIELDS.topRight),
    topCenter: fields(raw.topCenter, DEFAULT_FIELDS.topCenter),
    bottomRight: fields(raw.bottomRight, DEFAULT_FIELDS.bottomRight),
    bottomLeft: fields(raw.bottomLeft, DEFAULT_FIELDS.bottomLeft),
    bottomCenter: fields(raw.bottomCenter, DEFAULT_FIELDS.bottomCenter),
    editorPaddingX: Math.max(0, Math.min(8, Math.trunc(Number(raw.editorPaddingX ?? settings.editorPaddingX ?? 0) || 0))),
    hideFooter: bool(raw.hideFooter, true),
    // Footer status keys moved out of the residual footer (e.g. "jev"). A
    // hidden status that reports a failure is surfaced once as a warning.
    // (BORDER_FIELDS are added below unless placed.)
    hiddenStatuses: Array.isArray(raw.hiddenStatuses)
      ? [...new Set(raw.hiddenStatuses.map((key) => String(key || "").trim()).filter(Boolean))].slice(0, 64)
      : [],
    aliases: resolveChipAliases(raw.aliases),
  };
}

/**
 * Display aliases: exact chip text → what the chip shows. `{ "github-copilot": "ghcp" }`
 * rewrites that text in any chip (provider, model, effort, directory, branch);
 * `{ provider: { "github-copilot": "ghcp" } }` only in that field (field aliases such as
 * `cwd` and `thinking` work). A field's own alias wins; "" hides the provider half or the
 * effort chip.
 */
export function resolveChipAliases(raw) {
  const resolved = { any: new Map(), fields: new Map(ALIAS_FIELDS.map((field) => [field, new Map()])) };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return resolved;
  let count = 0;
  const add = (map, from, to) => {
    if (typeof to !== "string" || count >= MAX_ALIASES) return;
    const key = String(from);
    if (!key || /[\x00-\x1f\x7f]/.test(key + to)) return;
    map.set(key, to);
    count += 1;
  };
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") { add(resolved.any, key, value); continue; }
    const name = String(key).trim().toLowerCase();
    const field = resolved.fields.get(FIELD_ALIASES[name] || name);
    if (!field || !value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const [from, to] of Object.entries(value)) add(field, from, to);
  }
  return resolved;
}

/** The values with display aliases applied; effort's alias is its label only (its colour stays). */
export function applyChipAliases(values, aliases) {
  if (!aliases || (aliases.any.size === 0 && [...aliases.fields.values()].every((map) => map.size === 0))) return values;
  const out = { ...values };
  for (const field of ALIAS_FIELDS) {
    const text = values?.[field];
    if (typeof text !== "string") continue;
    const own = aliases.fields.get(field);
    const shown = own?.has(text) ? own.get(text) : aliases.any.has(text) ? aliases.any.get(text) : undefined;
    if (shown === undefined) continue;
    if (field === "effort") out.effortLabel = shown;
    else out[field] = shown;
  }
  return out;
}

export function editorChipFieldSet(config) {
  return new Set([
    ...(config?.topLeft || []),
    ...(config?.topRight || []),
    ...(config?.topCenter || []),
    ...(config?.bottomRight || []),
    ...(config?.bottomLeft || []),
    ...(config?.bottomCenter || []),
  ]);
}

export function stripAnsi(text) {
  return String(text || "").replace(ANSI_RE, "");
}

export function visibleCells(text) {
  return [...stripAnsi(text)].length;
}

export function prettyDirectory(cwd, home = homedir()) {
  const target = resolve(String(cwd || "."));
  const root = resolve(String(home || ""));
  const rel = root ? relative(root, target) : "";
  if (root && (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !resolve(rel).startsWith(`${sep}..`)))) {
    return rel ? `~/${rel.split(sep).join("/")}` : "~";
  }
  return target.split(sep).join("/");
}

/** A path segment as its first character; a dot-directory keeps its dot (.herdr → .h). */
function shortSegment(segment) {
  const chars = Array.from(segment);
  if (chars[0] !== ".") return chars[0] ?? "";
  const first = chars.find((char) => char !== ".");
  return first === undefined ? segment : `.${first}`;
}

/**
 * A directory's forms, longest first: in full; every segment but the last as its first character
 * (/h/h/.h/w/p/pi-client, as the footer shortens it); the last segment alone. Two steps only, so
 * a row whose width changes a little (a working timer) does not walk the path through many forms.
 */
export function directoryCollapseCandidates(directory) {
  const text = String(directory || "");
  const prefix = text.startsWith("~/") ? "~/" : text.startsWith("/") ? "/" : "";
  const parts = text.slice(prefix.length).split("/").filter(Boolean);
  if (parts.length === 0) return [text || prefix || "."];
  const candidates = [text];
  const add = (candidate) => {
    if (candidate !== candidates.at(-1)) candidates.push(candidate);
  };
  if (parts.length > 1) add(`${prefix}${[...parts.slice(0, -1).map(shortSegment), parts.at(-1)].join("/")}`);
  add(parts.at(-1));
  return candidates;
}

/** Spare cells a shortened directory needs before it is shown longer again. */
export const DIRECTORY_SLACK = 4;

export function collapseDirectoryToWidth(directory, maxWidth) {
  const candidates = directoryCollapseCandidates(directory);
  const limit = Math.max(0, Math.trunc(Number(maxWidth) || 0));
  return candidates.find((candidate) => visibleCells(candidate) <= limit) || candidates[candidates.length - 1];
}

export function summarizeUsage(entries = []) {
  let cost = 0;
  for (const entry of entries || []) {
    const usage = entry?.type === "message" ? entry?.message?.usage : entry?.usage;
    const total = Number(usage?.cost?.total ?? usage?.cost ?? 0);
    if (Number.isFinite(total)) cost += total;
  }
  return { cost };
}

export function parseMcpCount(statuses) {
  const values = statuses instanceof Map ? [...statuses.values()] : Array.isArray(statuses) ? statuses : [];
  for (const value of values) {
    const text = stripAnsi(value);
    const match = /\bMCP\s*\(?\s*(\d+)\s*\)?/i.exec(text) || /\b(\d+)\s*\|?\s*MCP\b/i.exec(text);
    if (match) return Number(match[1]);
  }
  return 0;
}

export function formatChipTokens(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number <= 0) return "0";
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1)}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 100_000 ? 0 : 1)}k`;
  return `${Math.round(number)}`;
}

function rgb(theme, token, fallback) {
  try {
    const ansi = theme?.getFgAnsi?.(token) || "";
    let match = /\x1b\[38;2;(\d+);(\d+);(\d+)m/.exec(ansi);
    if (match) return [Number(match[1]), Number(match[2]), Number(match[3])];
    match = /\x1b\[38;5;(\d+)m/.exec(ansi);
    if (match) return ansi256(Number(match[1]));
  } catch {}
  return fallback;
}

function ansi256(index) {
  if (index >= 232) {
    const v = 8 + (index - 232) * 10;
    return [v, v, v];
  }
  if (index >= 16) {
    const c = index - 16;
    const scale = (v) => (v === 0 ? 0 : 55 + v * 40);
    return [scale(Math.floor(c / 36)), scale(Math.floor((c % 36) / 6)), scale(c % 6)];
  }
  const base = [[0,0,0],[205,0,0],[0,205,0],[205,205,0],[0,0,238],[205,0,205],[0,205,205],[229,229,229],[127,127,127],[255,0,0],[0,255,0],[255,255,0],[92,92,255],[255,0,255],[0,255,255],[255,255,255]];
  return base[index] || [127,127,127];
}

function darken(color, factor = 0.62) {
  return color.map((value) => Math.max(0, Math.min(255, Math.round(value * factor))));
}

function fg(color) { return `\x1b[38;2;${color[0]};${color[1]};${color[2]}m`; }
function bg(color) { return `\x1b[48;2;${color[0]};${color[1]};${color[2]}m`; }
function reset() { return "\x1b[0m"; }
function contrast(color) {
  const luminance = (0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]) / 255;
  return luminance > 0.58 ? [0, 0, 0] : [248, 248, 248];
}

function part(text, background, foreground = contrast(background)) {
  return { text: String(text ?? ""), background, foreground };
}

function renderParts(parts, { divider = "chevron" } = {}) {
  const safe = parts.filter((entry) => entry && entry.text !== "");
  if (safe.length === 0) return "";
  let out = `${fg(safe[0].background)}${POWERLINE.left}`;
  safe.forEach((entry, index) => {
    if (index > 0) {
      if (divider === "vertical") out += `${fg(safe[index - 1].background)}${bg(entry.background)}${POWERLINE.vertical}`;
      else if (divider === "rounded") out += `${fg(safe[index - 1].background)}${bg(entry.background)}${POWERLINE.right}`;
      else out += `${fg(safe[index - 1].background)}${bg(entry.background)}${POWERLINE.chevron}`;
    }
    const leading = index > 0 && divider === "vertical" ? "" : " ";
    const trailing = index < safe.length - 1 && divider === "vertical" ? "" : " ";
    out += `${fg(entry.foreground)}${bg(entry.background)}${leading}${entry.text}${trailing}`;
  });
  out += `${reset()}${fg(safe[safe.length - 1].background)}${POWERLINE.right}${reset()}`;
  return out;
}

function palette(theme, effort, contextPct) {
  const colors = {
    nord3: rgb(theme, "borderMuted", [76, 86, 106]),
    blue: rgb(theme, "borderAccent", [94, 129, 172]),
    magenta: rgb(theme, "thinkingHigh", [180, 142, 173]),
    green: rgb(theme, "success", [163, 190, 140]),
    yellow: rgb(theme, "warning", [235, 203, 139]),
    red: rgb(theme, "error", [191, 97, 106]),
    grey: rgb(theme, "muted", [129, 161, 193]),
    white: rgb(theme, "text", [236, 239, 244]),
    effort: rgb(theme, "thinkingOff", [76, 86, 106]),
  };
  // Deliberately distinct semantic ramp. Pi themes often map several thinking
  // tokens into the same cool family; chips need glanceable level changes.
  if (effort === "minimal") colors.effort = rgb(theme, "thinkingMinimal", colors.grey);
  colors.dark = darken(colors.nord3, 0.68);
  colors.orange = colors.yellow.map((value, index) => Math.round((value + colors.red[index]) / 2));
  if (effort === "low") colors.effort = colors.blue;
  if (effort === "medium") colors.effort = colors.yellow;
  if (effort === "high") colors.effort = colors.orange;
  if (effort === "xhigh") colors.effort = colors.red;
  if (effort === "max") colors.effort = rgb(theme, "thinkingXhigh", colors.magenta);
  const pct = Number(contextPct || 0);
  colors.context = pct < 40 ? darken(colors.green) : pct < 60 ? darken(colors.orange) : pct <= 80 ? colors.orange : colors.red;
  return colors;
}

function chipFor(field, values, theme) {
  const p = palette(theme, values.effort, values.contextPct);
  switch (field) {
    case "model": return renderParts([
      ...(values.provider === "" ? [] : [part(values.provider || "model", p.nord3)]),
      part(values.model || "n/a", p.white, p.dark),
    ]);
    case "effort": return values.effortLabel === "" ? "" : renderParts([part(values.effortLabel ?? (values.effort || "off"), p.effort)]);
    // A Cacophony agent's chip is its own (by default just before the branch): see resolveEditorChipsConfig.
    case "directory": return renderParts([part("", p.blue), part(values.directory || ".", p.nord3)], { divider: "rounded" });
    case "agent": return values.agent ? agentChip(values, p) : "";
    // A fork's lane (bd-fd98a3): `⑂ qa▌harbour-qs`, qa (read-only) in the warning colour, work in green.
    case "lane": return values.lane ? laneChip(values, p) : "";
    case "branch": return values.inGitRepo ? renderParts([part("", p.blue), ...(values.branchCollapsed ? [] : [part(values.branch, p.nord3)])], { divider: "rounded" }) : "";
    case "diff": return values.inGitRepo ? renderParts([part(`+${values.additions || 0}`, p.green), part(`-${values.deletions || 0}`, p.red)], { divider: "vertical" }) : "";
    // No MCP servers: no chip (a 0 only takes room).
    case "mcp": return Number(values.mcpCount) > 0 ? renderParts([part(`${values.mcpCount}`, p.magenta), part("MCP", p.nord3)], { divider: "vertical" }) : "";
    // The session's loops (pi-daemon's /loop, through loop.mjs's client part): how many, and the
    // time to the next one; none: no chip.
    case "loops": return values.loopsCount > 0
      ? renderParts([part(`⟳ ${values.loopsCount}`, p.blue), ...(values.loopsNext ? [part(values.loopsNext, p.nord3)] : [])], { divider: "vertical" })
      : "";
    case "cost": return renderParts([part(`$${Number(values.cost || 0).toFixed(2)}`, darken(p.green), [248, 248, 248])]);
    case "context": {
      const pct = Number(values.contextPct || 0);
      // A /context limit: the share of it, then the limit (≤500k) in the override colour, not the window.
      const limited = Number(values.contextLimit) > 0;
      const size = limited ? `≤${formatChipTokens(values.contextLimit)}` : formatChipTokens(values.contextMax);
      if (pct > 80) return renderParts([
        part(`${pct.toFixed(1)}%`, p.white, darken(p.red, 0.7)),
        part(size, limited ? p.orange : p.red, [0, 0, 0]),
      ], { divider: "vertical" });
      return renderParts([
        part(`${pct.toFixed(1)}%`, pct < 40 ? p.green : p.context, pct < 40 ? darken(p.green, 0.42) : undefined),
        limited ? part(size, p.orange, [0, 0, 0]) : part(size, p.grey, p.dark),
      ], { divider: "vertical" });
    }
    case "cache": return cacheChip(values.cache, p, values.cacheCompact);
    // The editor's own border labels: its working status (pi-client), and how much is scrolled off.
    case "working": return workingChip(values.working, p);
    case "scrollUp": return values.scrollUp > 0 ? renderParts([part(`↑ ${values.scrollUp} more`, p.nord3)]) : "";
    case "scrollDown": return values.scrollDown > 0 ? renderParts([part(`↓ ${values.scrollDown} more`, p.nord3)]) : "";
    case "speech": return speechChip(values.speech, p, values.speechCompact);
    case "meter": return meterChip(values.speech, p, values.meterCompact);
    default: return "";
  }
}

// How many of the conversation's newest requests read the prompt cache (pi-client's
// `ctx.cacheStats()`, pi-daemon bd-131824): `19/20▌cache`, the count on green while every one
// read and on the warning colour while any did not. Nothing while there is none to judge (a first request, the
// first after a compaction, a provider that reports no cache, TUI Pi), nor for a share that
// cannot be: a wrong one is worse than none. compact 1 drops the label, 2 the chip.
export function cacheShare(stats) {
  const requests = stats?.requests;
  const read = stats?.read;
  if (!Number.isInteger(requests) || !Number.isInteger(read) || requests < 1 || read < 0 || read > requests) return undefined;
  return { requests, read };
}
function cacheChip(stats, p, compact = 0) {
  const share = cacheShare(stats);
  if (!share || compact >= 2) return "";
  const all = share.read === share.requests;
  const count = part(`${share.read}/${share.requests}`, all ? p.green : p.yellow, all ? darken(p.green, 0.42) : undefined);
  return compact >= 1 ? renderParts([count]) : renderParts([count, part("cache", p.nord3)], { divider: "vertical" });
}

// The editor's working status as its spinner alone, coloured by activity as pi-client's sidebar
// colours sessions: working yellow, compacting blue, retrying orange.
export function workingActivity(label) {
  const text = String(label || "");
  if (!text.trim()) return undefined;
  const glyph = [...text.trim()][0];
  const kind = /compact/i.test(text) ? "compacting" : /retr/i.test(text) ? "retrying" : "working";
  return { glyph, kind };
}
const WORKING_COLOR = Object.freeze({ working: "yellow", compacting: "blue", retrying: "orange" });
function workingChip(label, p) {
  const activity = workingActivity(label);
  if (!activity) return "";
  return renderParts([part(activity.glyph, p[WORKING_COLOR[activity.kind]], p.dark)]);
}

// Speech state: grey dot when no voice mode is enabled; blue (Nord frost,
// the theme's muted token) ready, red on
// air, amber while transcribing/finishing, green after a successful send.
// compact 1 drops the hint, 2 also drops the surface label (glyph only).
const SPEECH_STYLE = Object.freeze({
  armed: ["grey", "○"], listening: ["grey", "○"], "on-air": ["red", "●"], transcribing: ["yellow", "◐"],
  sent: ["green", "✓"], muted: ["nord3", "◌"], error: ["red", "!"],
});
function speechChip(speech, p, compact = 0) {
  if (!speech) return "";
  if (speech.phase === "disabled") return renderParts([part("●", p.dark, p.grey)]);
  const [color, glyph] = SPEECH_STYLE[speech.phase] || ["nord3", "●"];
  const parts = [part(compact >= 2 ? glyph : `${glyph} ${speech.surface || "MIC"}`, p[color])];
  if (speech.hint && compact < 1) parts.push(part(speech.hint, p.nord3));
  return renderParts(parts, { divider: "rounded" });
}

// Input level, only while capturing: below the VAD threshold stays grey, speech
// green, near clipping orange/red. A fixed-width dB label and transcription
// glyph keep the rail from jittering as values change.
function meterChip(speech, p, compact = 0) {
  if (!speech?.meter) return "";
  const cells = METER_RAMP.length;
  const filled = Math.round(Math.max(0, Math.min(1, Number(speech.level) || 0)) * cells);
  let bars = "";
  for (let index = 0; index < cells; index += 1) {
    if (index >= filled) { bars += `${fg(p.grey)}·`; continue; }
    const position = (index + 1) / cells;
    const color = position > 0.88 ? p.red : position > 0.7 ? p.orange : Number.isFinite(speech.threshold) && position <= speech.threshold ? p.grey : p.green;
    bars += `${fg(color)}${METER_RAMP[index]}`;
  }
  const mark = speech.transcribing ? "✎" : " ";
  if (compact >= 1) return renderParts([part(bars, p.dark), ...(speech.transcribing ? [part(mark, p.nord3)] : [])], { divider: "vertical" });
  const db = Number.isFinite(speech.db) ? `${String(Math.max(-99, Math.round(speech.db))).padStart(3, " ")}dB` : "  -dB";
  return renderParts([part(bars, p.dark), part(`${db} ${mark}`, p.nord3)], { divider: "vertical" });
}

/// One-line fallback for when no editor rail renders the speech fields.
export function renderSpeechIndicatorLine({ speech, theme, separator = " " } = {}) {
  if (!speech || speech.phase === "disabled") return "";
  const p = palette(theme, "off", 0);
  return [speechChip(speech, p), meterChip(speech, p)].filter(Boolean).join(separator);
}

/** `project▌name`, as the MCP chip's `3▌MCP`; the name alone once compacted or without a project. */
function agentChip(values, p) {
  const { project, name } = values.agent;
  return renderParts([...(project && !values.agentCompact ? [part(project, p.blue)] : []), part(name, p.nord3)], { divider: "vertical" });
}

/** Longest focus a lane chip shows before it is cut with "…". */
export const LANE_FOCUS_CELLS = 28;

/** The lane chip: its mode, then its focus (dropped once compacted), cut to LANE_FOCUS_CELLS. */
function laneChip(values, p) {
  const { mode, focus } = values.lane;
  const chars = [...String(focus || "")];
  const shown = chars.length > LANE_FOCUS_CELLS ? `${chars.slice(0, LANE_FOCUS_CELLS - 1).join("")}…` : chars.join("");
  const color = mode === "qa" ? p.orange : darken(p.green);
  return renderParts([part(`⑂ ${mode}`, color, mode === "qa" ? [0, 0, 0] : [248, 248, 248]), ...(shown && !values.laneCompact ? [part(shown, p.nord3)] : [])], { divider: "vertical" });
}

function groupFor(fieldNames, values, theme, separator) {
  return fieldNames.map((field) => chipFor(field, values, theme)).filter(Boolean).join(separator);
}

function rail(theme, effort, width) {
  if (width <= 0) return "";
  const color = palette(theme, effort, 0).effort;
  return `${fg(color)}${"─".repeat(width)}${reset()}`;
}

function fitValues(width, config, initialValues, theme, separator, memo) {
  const values = { ...initialValues };
  const candidates = directoryCollapseCandidates(values.directory);
  let candidateIndex = 0;
  const totalWidth = (leftFields, centerFields, rightFields) => {
    const left = groupFor(leftFields, values, theme, separator);
    const center = groupFor(centerFields, values, theme, separator);
    const right = groupFor(rightFields, values, theme, separator);
    return visibleCells(left) + visibleCells(center) + visibleCells(right) + 2;
  };
  const rows = [
    [config.topLeft || [], config.topCenter, config.topRight],
    [config.bottomLeft, config.bottomCenter, config.bottomRight],
  ];
  const exceeds = () => rows.some((row) => totalWidth(...row) > width);
  // Only the row that actually carries a chip may compact it.
  const exceedsFor = (field) => rows.some((row) => row.some((group) => group.includes(field)) && totalWidth(...row) > width);
  // The cache chip sheds its label first of all; a lane chip its focus, an agent chip its project;
  // a directory shortens step by step.
  if (values.cache && exceedsFor("cache")) values.cacheCompact = 1;
  if (values.lane && exceedsFor("lane")) values.laneCompact = true;
  if (values.agent && exceedsFor("agent")) values.agentCompact = true;
  while (exceeds() && candidateIndex + 1 < candidates.length) {
    candidateIndex += 1;
    values.directory = candidates[candidateIndex];
  }
  // A directory shortened at the last draw (`memo`, the editor's own) stays so until the longer
  // form has room to spare: a ticking working status or timer must not flip it at every draw.
  if (memo && memo.directory === initialValues.directory && memo.level > candidateIndex) {
    const roomy = rows.every((row) => !row.some((group) => group.includes("directory")) || totalWidth(...row) + DIRECTORY_SLACK <= width);
    if (!roomy) {
      candidateIndex = Math.min(memo.level, candidates.length - 1);
      values.directory = candidates[candidateIndex];
    }
  }
  if (memo) {
    memo.directory = initialValues.directory;
    memo.level = candidateIndex;
  }
  // Live speech keeps its state colour longest: shed its hint and the dB label
  // before the branch name, and its surface label last.
  if (values.speech && exceedsFor("speech")) values.speechCompact = 1;
  if (values.speech && exceedsFor("meter")) values.meterCompact = 1;
  if (exceeds()) values.branchCollapsed = true;
  if (values.speech && exceedsFor("speech")) values.speechCompact = 2;
  // And goes when its row still has no room for it.
  if (values.cache && exceedsFor("cache")) values.cacheCompact = 2;
  return values;
}

function composeRailRow({ width, padding, left, center, right, theme, effort }) {
  const edge = Math.min(Math.max(0, padding), Math.floor(width / 2));
  const innerWidth = Math.max(0, width - edge * 2);
  const lw = visibleCells(left), cw = visibleCells(center), rw = visibleCells(right);
  const totalFits = lw + cw + rw <= innerWidth;
  const rightStart = Math.max(lw + cw, innerWidth - rw);
  // Keep center visually centered when possible, but slide it left before ever
  // overlapping the right group. This is the actual reflow step narrow panes
  // need after directory/branch compaction.
  const idealCenter = Math.floor((innerWidth - cw) / 2);
  const centerStart = totalFits
    ? Math.max(lw, Math.min(idealCenter, rightStart - cw))
    : lw;
  const overlapping = !totalFits;
  const inner = overlapping
    ? `${left}${center}${right}`
    : `${left}${rail(theme, effort, centerStart - lw)}${center}${rail(theme, effort, rightStart - centerStart - cw)}${right}${rail(theme, effort, innerWidth - rightStart - rw)}`;
  return { line: `${rail(theme, effort, edge)}${inner}${rail(theme, effort, edge)}`, overlapping };
}

export function buildEditorChipRails({ width, config, values, theme, memo }) {
  const safeWidth = Math.max(1, Math.trunc(Number(width) || 1));
  const padding = Math.max(0, Math.trunc(Number(config.editorPaddingX) || 0));
  const innerWidth = Math.max(1, safeWidth - padding * 2);
  const separator = rail(theme, values.effort, 1);
  const placed = { ...values };
  const fittedValues = fitValues(innerWidth, config, applyChipAliases(placed, config.aliases), theme, separator, memo);
  const top = composeRailRow({
    width: safeWidth,
    padding,
    left: groupFor(config.topLeft || [], fittedValues, theme, separator),
    center: groupFor(config.topCenter, fittedValues, theme, separator),
    right: groupFor(config.topRight, fittedValues, theme, separator),
    theme,
    effort: fittedValues.effort,
  });
  const bottom = composeRailRow({
    width: safeWidth,
    padding,
    left: groupFor(config.bottomLeft, fittedValues, theme, separator),
    center: groupFor(config.bottomCenter, fittedValues, theme, separator),
    right: groupFor(config.bottomRight, fittedValues, theme, separator),
    theme,
    effort: fittedValues.effort,
  });
  return { top: top.line, bottom: bottom.line, values: fittedValues, overlapping: top.overlapping || bottom.overlapping };
}

/**
 * The editor's border rows and what it wrote into them: its first and last rows when they are
 * borders (they start with a rule, labelled or not), the working status embedded in the top one
 * (its plain text), and the scroll markers ("↑ N more", "↓ N more").
 */
export function editorBorderInfo(lines) {
  const info = { top: undefined, bottom: undefined, working: "", scrollUp: 0, scrollDown: 0 };
  if (!Array.isArray(lines) || lines.length === 0) return info;
  const isBorder = (line) => BORDER_RE.test(stripAnsi(line).trimStart());
  const label = (line) => stripAnsi(line).replace(/^[\s─━═]+|[\s─━═]+$/g, "").replace(/[─━═]{2,}/g, " ").trim();
  if (isBorder(lines[0])) info.top = 0;
  if (lines.length > 1 && isBorder(lines[lines.length - 1])) info.bottom = lines.length - 1;
  for (const [index, key] of [[info.top, "up"], [info.bottom, "down"]]) {
    if (index === undefined) continue;
    let text = label(lines[index]);
    const scroll = SCROLL_RE.exec(text);
    if (scroll) {
      if (scroll[1] === "↑") info.scrollUp = Number(scroll[2]);
      else info.scrollDown = Number(scroll[2]);
      text = text.replace(SCROLL_RE, "").trim();
    }
    if (key === "up" && text) info.working = text;
  }
  return info;
}

export function replaceEditorRails(baseLines, renderedLines, rails) {
  if (!Array.isArray(baseLines) || !Array.isArray(renderedLines)) return renderedLines;
  // The editor's first and last rows, labelled or not; else every bare rule row, as before.
  const borders = editorBorderInfo(baseLines);
  const indices = [borders.top, borders.bottom].filter((index) => index !== undefined);
  if (indices.length === 0) {
    for (let index = 0; index < baseLines.length; index += 1) {
      const plain = stripAnsi(baseLines[index]).trim();
      if (plain && /^[\s─━═]+$/.test(plain)) indices.push(index);
    }
  }
  if (indices.length === 1 && borders.top === undefined && borders.bottom !== undefined) {
    // Only a bottom rule: the bottom chips go there, the top ones have no row.
    const next = [...renderedLines];
    next[indices[0]] = rails.bottom;
    return next;
  }
  // Custom editors may replace Pi's textual dash rails with graphics/placeholder
  // rows. They still preserve the editor contract that the first and last rows
  // are chrome, so chips deliberately become the final rail layer.
  if (indices.length === 0 && renderedLines.length >= 2) indices.push(0, renderedLines.length - 1);
  if (indices.length === 0) return renderedLines;
  const next = [...renderedLines];
  next[indices[0]] = rails.top;
  if (indices.length > 1) next[indices[indices.length - 1]] = rails.bottom;
  return next;
}
