// Shared command grammar and transitions for standalone Pi and the Durable task document.
import { randomUUID } from "node:crypto";
import { parseEnvStyleArgs } from "./env-args.js";
import { audioPath, audioType } from "./audio-file.js";
import { pulseServer, validateSinkName } from "./pulse-sinks.js";

export const AUDIO_USAGE = "/audio stream [id=NAME] [source=NAME] [sink=LISTEN] [server=HOST] [chunk=10s] | /audio loop FILE [rate=24000 channels=1 format=s16le] | /audio stream list | /audio stream set ID chunk=30s | /audio stream stop|resume [ID] | /audio off [ID|all]";
const MAX_STREAMS = 4;

function chunkMs(value) {
  const chunk = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(value);
  const ms = chunk && Number(chunk[1]) * (chunk[2] === "ms" ? 1 : 1000);
  if (!Number.isInteger(ms) || ms < 1000 || ms > 60000) throw new Error("chunk must be 1s…60s");
  return ms;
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
  if (mode === "stream" && verb === "set" && keys.length === 1 && keys[0] === "chunk") {
    return { action: "set", target, ms: chunkMs(values.chunk) };
  }
  if (extra || keys.some((key) => !["id", "source", "sink", "server", "chunk", "rate", "channels", "format"].includes(key))) throw new Error(AUDIO_USAGE);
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
  return { action: mode, id, path, raw, format, rate, channels, ms: chunkMs(values.chunk ?? "10s"), name, source, sink, server: pulseServer(values.server, env), owner };
}

export function streamStatus(config, sent = 0, head = "") {
  return `${config.id} · ${config.action}${config.path ? ` ${config.path}` : ""} · ${config.name ? `route to ${config.name} · ` : ""}source=${config.source}${config.sink ? ` · listen=${config.sink}` : ""} · chunk=${config.ms / 1000}s · ${sent} sent${head ? ` · ${head}` : ""}`;
}

// A stream stop detaches monitoring from a player; off ends the whole task. Never
// guess which stream to change, and never apply a command to an unrelated task.
export function controlStreams(command, entries, head = () => "") {
  const { action, target } = command;
  if (action === "stream" || action === "loop") {
    if (entries.some((e) => e.config.id === command.id)) throw new Error(`Stream ${command.id} already exists`);
    if (entries.length >= MAX_STREAMS) throw new Error(`At most ${MAX_STREAMS} streams; /audio stream list`);
    return null;
  }
  const selected = entries.filter((e) => (!command.loopsOnly || e.config.path) && (!target || target === "all" || target === e.config.id));
  if (!selected.length) return target && target !== "all" ? `No such stream: ${target}` : "Audio off";
  const list = () => selected.map((e) => `${streamStatus(e.config, e.sent, head(e))} · ${e.stop ? "stopping" : e.monitor ? "monitoring" : "playback only"}`).join("\n");
  if (action === "status") return list();
  if (!target && selected.length > 1) return `Specify a stream id or all:\n${list()}`;
  for (const entry of selected) {
    if (action === "set") entry.config.ms = command.ms;
    else if (action === "resume") entry.monitor = true;
    else if (action === "stop" && (entry.config.path || entry.config.sink)) entry.monitor = false;
    else entry.stop = true;
  }
  return list();
}
