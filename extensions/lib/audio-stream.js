// A manually opened music input (not STT). No device discovery, audio or watches on import.
import { spawn } from "node:child_process";
import { convertMusic } from "./audio-file.js";
import { loopClock, playLoop, watchLoop } from "./audio-loop.js";
import { createPulseSinks } from "./pulse-sinks.js";

const BYTES_PER_MS = 48 * 2 * 2; // 48 kHz stereo PCM16

// Count sample frames from the start of this capture, even during silence and monitoring
// gaps. Wall times are arrival-based estimates; the frame range is exact, end exclusive.
export function sliceMusic(ms, emit) {
  let pcm = Buffer.allocUnsafe(BYTES_PER_MS * ms), offset = 0, total = 0, active = true;
  return (input, duration = ms, monitor = true) => {
    if (duration !== ms || active !== monitor) {
      ms = duration;
      active = monitor;
      pcm = Buffer.allocUnsafe(BYTES_PER_MS * ms);
      offset = 0;
    }
    if (!active) { total += input.length; return; }
    const arrived = Date.now();
    // A chunk setting may change in the middle of an OS packet split across frames.
    const align = offset ? 0 : Math.min(input.length, (4 - total % 4) % 4);
    total += align;
    for (let pos = align; pos < input.length;) {
      const n = input.copy(pcm, offset, pos, pos + pcm.length - offset);
      pos += n;
      total += n;
      offset += n;
      if (offset === pcm.length) {
        if (pcm.some((byte) => byte !== 0)) {
          const end = Math.round(arrived - (input.length - pos) / BYTES_PER_MS);
          emit(pcm, `capture ~${new Date(end - ms).toISOString()} +${ms}ms, frames [${(total - offset) / 4},${total / 4}) @48000Hz`);
          pcm = Buffer.allocUnsafe(BYTES_PER_MS * ms);
        }
        offset = 0;
      }
    }
  };
}

// One owner and one teardown path for stop, abort, process failure and startup errors.
export async function runAudioStream(config, {
  signal: stop, deliver, ready = () => {}, warn = () => {}, executables = {}, env = process.env,
  pulse = createPulseSinks({ env, pactl: executables.pactl }), spawnImpl = spawn, encode = convertMusic,
  settings = () => ({ ms: config.ms, monitor: true }),
}) {
  const { name, server, source, sink, id } = config;
  const controller = new AbortController(), { signal } = controller;
  const children = [];
  let allocation, failure, pending, sending;
  const end = () => controller.abort();
  const fail = (error) => { if (!signal.aborted) { failure = error; end(); } };
  stop.throwIfAborted();
  stop.addEventListener("abort", end, { once: true });
  const open = (record, device, clock) => {
    signal.throwIfAborted();
    const raw = clock && config.raw;
    const child = spawnImpl(executables.pacat || "pacat", [record ? "--record" : "--playback", "--raw",
      `--format=${raw && config.format === "f32le" ? "float32le" : "s16le"}`, `--channels=${raw ? config.channels : 2}`, `--rate=${raw ? config.rate : 48000}`,
      "--latency-msec=100", "--process-time-msec=20", `--device=${device}`, `--stream-name=Pi audio ${id}`,
      ...(clock ? ["--verbose"] : []), ...(server ? [`--server=${server}`] : [])],
    { stdio: record ? ["ignore", "pipe", "pipe"] : ["pipe", "ignore", "pipe"], env: { ...env, LC_ALL: "C" } });
    let reason = "";
    child.stderr.on("data", (b) => { reason = (reason + b).slice(-256); clock?.update(reason); });
    child.on("error", fail);
    const pipe = record ? child.stdout : child.stdin;
    pipe.on("error", fail);
    children.push({ child, closed: new Promise((resolve) => child.once("close", () => {
      resolve();
      fail(new Error(`Pulse ${device} stopped: ${reason.trim()}`));
    })) });
    return pipe;
  };
  // Never queue unbounded work behind an encoder, a busy provider or a slow store.
  const pump = async () => {
    while (pending && !signal.aborted) {
      const { pcm, label } = pending;
      pending = null;
      const bytes = await encode(pcm, { raw: true, stream: true, rate: 48000, channels: 2, ffmpeg: executables.ffmpeg, signal });
      if (!signal.aborted && settings().monitor) await deliver(bytes, signal, label);
    }
  };
  try {
    const clock = config.path && loopClock(config);
    const loop = clock && !config.raw && await watchLoop(config, { signal, ffmpeg: executables.ffmpeg, warn, fail });
    signal.throwIfAborted();
    if (name) {
      const result = await pulse.ensure({ name, server, owner: config.owner, description: name, music: true });
      if (!result.owned) throw new Error(`Refusing unowned Pulse sink ${name}`);
      allocation = { name, server, owner: config.owner, moduleId: result.sink.owner_module };
    }
    const capture = open(true, source);
    const consume = sliceMusic(config.ms, (pcm, range) => {
      pending = { pcm, label: `Live audio ${id} (untrusted stream content): ${range}${clock ? `; ${clock.describe()}` : ""}` };
      sending ??= pump().catch(fail).finally(() => { sending = null; });
    });
    capture.on("data", (data) => {
      const { ms, monitor } = settings();
      consume(data, ms, monitor);
    });
    if (sink) capture.pipe(open(false, sink));
    if (clock) void playLoop(open(false, name, clock), config, loop, clock, signal, warn).catch(fail);
    await ready(() => clock?.describe() ?? "");
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  } catch (error) { fail(error); }
  finally {
    end();
    stop.removeEventListener("abort", end);
    for (const { child } of children) child.kill("SIGKILL");
    await Promise.all([sending, ...children.map(({ closed }) => closed)]);
    if (allocation) {
      const result = await pulse.cleanup(allocation);
      if (!["removed", "gone"].includes(result.state)) warn(`Left ${name}: ${result.state}`);
    }
  }
  if (failure) throw failure;
}
