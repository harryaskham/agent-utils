// Shared command grammar and transitions for standalone Pi and the Durable task document.
import { randomUUID } from "node:crypto";
import { parseEnvStyleArgs } from "./env-args.js";
import { audioPath, audioType } from "./audio-file.js";
import { pulseServer, validateSinkName } from "./pulse-sinks.js";

export const AUDIO_USAGE = "/audio stream [id=NAME] [source=NAME] [sink=LISTEN] [server=HOST] [chunk=30s backlog=120s send=steer|queue overflow=latest|interrupt|steering notice=on|off] | /audio loop FILE [rate=24000 channels=1 format=s16le] | /audio stream list | /audio stream set ID chunk=30s | /audio stream stop|resume [ID] | /audio off [ID|all]";
const MAX_STREAMS = 4;

function durationMs(key, value) {
  const chunk = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(value);
  const ms = chunk && Number(chunk[1]) * (chunk[2] === "ms" ? 1 : 1000);
  if (!Number.isInteger(ms) || ms < 1000 || ms > 300000) throw new Error(`${key} must be 1s…300s`);
  return ms;
}

const deliveryKeys = ["chunk", "backlog", "send", "overflow", "notice"];
function delivery(values) {
  const result = {};
  if (values.chunk != null) result.ms = durationMs("chunk", values.chunk);
  if (values.backlog != null) result.backlog = durationMs("backlog", values.backlog);
  if (values.send != null) {
    if (!["queue", "steer"].includes(values.send)) throw new Error("send must be steer or queue");
    result.send = values.send;
  }
  if (values.overflow != null) {
    if (!["latest", "interrupt", "steering"].includes(values.overflow)) throw new Error("overflow must be latest, interrupt or steering");
    result.overflow = values.overflow;
  }
  if (values.notice != null) {
    if (!["on", "off"].includes(values.notice)) throw new Error("notice must be on or off");
    result.notice = values.notice === "on";
  }
  return result;
}

function checked(config) {
  if (config.ms > config.backlog) throw new Error("backlog must be at least chunk");
  return config;
}

export function audioCommand(args, { cwd, agent, env = process.env } = {}) {
  const { positionals, values } = parseEnvStyleArgs(args);
  const [mode = "status", file, extra] = positionals;
  const keys = Object.keys(values);
  const sub = mode === "stream" || mode === "loop";
  const verb = sub ? file : mode;
  if (positionals.length > (sub ? 3 : 2)) throw new Error(AUDIO_USAGE);
  const target = (sub ? extra : file) ?? null;
  if (!keys.length && ["list", "status", "off", "stop", "resume"].includes(verb)) {
    const action = verb === "list" ? "status" : verb === "stop" && mode !== "stream" ? "off" : verb;
    return { action, target, loopsOnly: mode === "loop" };
  }
  if (mode === "stream" && verb === "set" && keys.length && keys.every((key) => deliveryKeys.includes(key))) {
    return { action: "set", target, patch: delivery(values) };
  }
  if (extra || keys.some((key) => !["id", "source", "sink", "server", ...deliveryKeys, "rate", "channels", "format"].includes(key))) throw new Error(AUDIO_USAGE);
  if (!(mode === "stream" && (!file || file === "start") || mode === "loop" && file && !values.source)) throw new Error(AUDIO_USAGE);
  const path = mode === "loop" ? audioPath(file, cwd) : null;
  const raw = !!path && (audioType(path) === "audio/pcm" || /\.raw$/i.test(path));
  const rate = Number(values.rate ?? 24000), channels = Number(values.channels ?? 1), format = values.format ?? "s16le";
  if ((!raw && (values.rate != null || values.channels != null || values.format != null)) || !Number.isInteger(rate) || rate < 8000 || rate > 192000 || ![1, 2].includes(channels) || !["s16le", "f32le"].includes(format)) throw new Error("Use rate=8000…192000 channels=1|2 format=s16le|f32le only for raw .pcm or .raw");
  const owner = randomUUID();
  const id = values.id ?? owner.slice(0, 8);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(id) || id === "all") throw new Error("Use a short alphanumeric stream id (not all)");
  const label = String(agent || "pi").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64);
  const name = values.source ? null : `vsink_agent_stream_${label}_${id}`;
  const source = name ? `${name}.monitor` : validateSinkName(values.source);
  const sink = values.sink ? validateSinkName(values.sink) : null;
  if (sink && source === `${sink}.monitor`) throw new Error("Cannot play a monitor back into its own sink");
  const options = delivery(values);
  // A short explicit backlog used to work without a chunk override.
  const ms = Math.min(30000, options.backlog ?? 120000);
  return { action: mode, id, path, raw, format, rate, channels, ...checked({ ms, backlog: 120000, send: "steer", overflow: "latest", notice: true, ...options }), name, source, sink, server: pulseServer(values.server, env), startedAt: Date.now(), owner };
}

function elapsed(start) {
  const seconds = Math.floor((Date.now() - start) / 1000);
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

export function streamStatus(config, sent = 0, head = "") {
  if (config.video) return [`${config.id} · ${config.video} ${config.path}`, `chunk=${config.ms / 1000}s send=${config.send}`, `${sent} sent`, elapsed(config.startedAt), head].filter(Boolean).join(" · ");
  return [
    `${config.id} · ${config.action}${config.path ? ` ${config.path}` : ""}`,
    config.name && `route to ${config.name}`, `source=${config.source}`,
    config.sink && `listen=${config.sink}`, config.server && `server=${config.server}`,
    `chunk=${config.ms / 1000}s backlog=${config.backlog / 1000}s send=${config.send} overflow=${config.overflow} notice=${config.notice ? "on" : "off"}`,
    `${sent} sent`, elapsed(config.startedAt), head,
  ].filter(Boolean).join(" · ");
}

// Display only: never put acknowledgements into the model's transcript.
export function streamReceipt(id, count, { duration, lost, boundary }, kind = "audio") {
  const seconds = (ms) => `${Number((ms / 1000).toFixed(2))}s`;
  return [
    `${kind}:${id}`, `sent #${count}`, seconds(duration),
    boundary === "steering" ? "overflow steer" : boundary === "interrupt" ? "overflow" : "",
    lost && `dropped ${seconds(lost)}`,
  ].filter(Boolean).join(" · ");
}

// A stream stop detaches monitoring from a player; off ends the whole task. Never
// guess which stream to change, and never apply a command to an unrelated task.
export function controlStreams(command, entries, head = () => "") {
  const { action, target } = command;
  if (action === "stream" || action === "loop") {
    if (entries.some((e) => e.config.id === command.id)) throw new Error(`Stream ${command.id} already exists`);
    if (entries.length >= MAX_STREAMS) throw new Error(`At most ${MAX_STREAMS} streams; ${command.video ? "/video list" : "/audio stream list"}`);
    return null;
  }
  const selected = entries.filter((e) => (!command.loopsOnly || e.config.path) && (!target || target === "all" || target === e.config.id));
  if (!selected.length) return target && target !== "all" ? `No such stream: ${target}` : "Audio off";
  const list = () => selected.map((e) => `${streamStatus(e.config, e.sent, head(e))} · ${e.stop ? "stopping" : e.monitor ? "monitoring" : e.config.video ? "paused" : "playback only"}`).join("\n");
  if (action === "status") return list();
  if (!target && selected.length > 1) return `Specify a stream id or all:\n${list()}`;
  if (action === "set") for (const entry of selected) checked({ ...entry.config, ...command.patch });
  for (const entry of selected) {
    if (action === "set") Object.assign(entry.config, command.patch);
    else if (action === "resume") entry.monitor = true;
    else if (action === "stop" && (entry.config.path || entry.config.sink)) entry.monitor = false;
    else entry.stop = true;
  }
  return list();
}
