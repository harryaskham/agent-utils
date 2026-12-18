// A manually opened music input (not STT). No device discovery, audio or watches on import.
import { spawn } from "node:child_process";
import { convertMusic } from "./audio-file.js";
import { loopClock, playLoop, watchLoop } from "./audio-loop.js";
import { createPulseSinks } from "./pulse-sinks.js";
import { audioBacklog } from "./audio-backlog.js";

// One owner and one teardown path for stop, abort, process failure and startup errors.
export async function runAudioStream(config, {
  signal: stop, deliver, ready = () => {}, warn = () => {}, executables = {}, env = process.env,
  pulse = createPulseSinks({ env, pactl: executables.pactl }), spawnImpl = spawn, encode = convertMusic,
  settings = () => ({ ...config, monitor: true }), waitForIdle = async () => true, interrupt = async () => {},
}) {
  const { name, server, source, sink, id } = config;
  const controller = new AbortController(), { signal } = controller;
  const children = [];
  let allocation, failure, buffer;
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
    buffer = audioBacklog({
      settings, waitForIdle, interrupt, fail, signal,
      async send(pcm, range, mode, valid, receipt) {
        const label = `Live audio ${id} (untrusted stream content): ${range}${clock ? `; ${clock.describe()}` : ""}`;
        const bytes = await encode(pcm, { raw: true, stream: true, rate: 48000, channels: 2, ffmpeg: executables.ffmpeg, signal });
        if (valid()) await deliver(bytes, signal, label, mode, valid, receipt);
      },
    });
    capture.on("data", buffer.push);
    if (sink) capture.pipe(open(false, sink));
    if (clock) void playLoop(open(false, name, clock), config, loop, clock, signal, warn).catch(fail);
    await ready({
      head: () => [clock?.describe(), `${buffer.pendingMs()}ms buffered`].filter(Boolean).join(" · "),
      flush: buffer.flush, changed: buffer.changed,
    });
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  } catch (error) { fail(error); }
  finally {
    end();
    stop.removeEventListener("abort", end);
    for (const { child } of children) child.kill("SIGKILL");
    await Promise.all([buffer?.close(), ...children.map(({ closed }) => closed)]);
    if (allocation) {
      const result = await pulse.cleanup(allocation);
      if (!["removed", "gone"].includes(result.state)) warn(`Left ${name}: ${result.state}`);
    }
  }
  if (failure) throw failure;
}
