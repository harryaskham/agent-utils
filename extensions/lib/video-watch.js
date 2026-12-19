// The viewer consumes regular files only. 'stream' watches a producer that
// publishes finished segments by atomic replacement, not a camera or screen.
import { stat } from "node:fs/promises";
import { watch } from "node:fs";
import { basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { audioPath } from "./audio-file.js";
import { parseEnvStyleArgs } from "./env-args.js";
import { VIDEO_FILE, VIDEO_MAX_FILE, stageVideo } from "./video.js";

export const VIDEO_USAGE = "/video watch|loop|stream FILE [id=NAME chunk=30s send=steer|queue notice=on|off] | /video list | /video stop|resume|off [ID|all]";
export function videoCommand(args, { cwd }) {
  const { positionals: [verb = "list", file, ...extra], values } = parseEnvStyleArgs(args);
  if (extra.length) throw new Error(VIDEO_USAGE);
  if (["list", "status", "off", "stop", "resume"].includes(verb) && !Object.keys(values).length) {
    return { action: verb === "list" ? "status" : verb, target: file ?? null };
  }
  const { chunk = "30s", send = "steer", notice = "on", id = randomUUID().slice(0, 8), ...unknown } = values;
  const ms = /^\d+s?$/.test(chunk) && Number(chunk.replace(/s$/, "")) * 1000;
  if (!["watch", "loop", "stream"].includes(verb) || !file || !VIDEO_FILE.test(file) || Object.keys(unknown).length ||
      !/^[\w-]{1,32}$/.test(id) || id === "all" || !(ms >= 1000 && ms <= 300000) || !["steer", "queue"].includes(send) || !["on", "off"].includes(notice)) throw new Error(VIDEO_USAGE);
  return { action: verb === "loop" ? "loop" : "stream", video: verb, id, owner: randomUUID(), path: audioPath(file, cwd), ms, send, notice: notice === "on", startedAt: Date.now() };
}

export async function videoRange(path, options) {
  const before = await stat(path);
  if (!before.isFile() || !before.size || before.size > VIDEO_MAX_FILE) throw new Error("Watch a regular video file of at most 512 MiB");
  const result = await stageVideo(path, options);
  const after = await stat(path);
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("Video changed while decoding; retry");
  return result;
}

export function localVideoPut(store) {
  return async (bytes, mime) => {
    const { id, size } = await store.put(bytes, mime);
    return { uri: `voice-audio://${id}`, size };
  };
}

// One pending segment, no queue of model turns. Idle or generation hooks can
// claim it exactly once. A busy agent slows a file watch, never skips ahead.
export async function runVideo(config, { signal, settings, waitForIdle, ready, deliver, put, maxImages, executables = {}, position = 0, sample = videoRange }) {
  let cursor = position, pending, wake, revision = 0, failure, watcher;
  const notify = () => { wake?.(); wake = undefined; };
  const changed = () => new Promise((resolve) => { wake = resolve; if (signal.aborted) notify(); });
  signal.addEventListener("abort", notify, { once: true });
  function flush(boundary) {
    if (!pending || signal.aborted || !settings().monitor || (boundary === "tools" && config.send === "queue")) return;
    const claim = pending;
    pending = undefined;
    return claim(boundary);
  }
  try {
    if (config.video === "stream") {
      watcher = watch(dirname(config.path), (_event, file) => {
        if (!file || file === basename(config.path)) { revision++; notify(); }
      });
      watcher.on("error", (error) => { failure = error; notify(); });
    }
    ready({ head: () => `at ${cursor.toFixed(1)}s`, changed: notify, flush });
    // Keep at most one outstanding wait per task, even across tool boundaries.
    let idleWait;
    function requestIdle() {
      if (idleWait || signal.aborted || !settings().monitor) return;
      idleWait = Promise.resolve().then(waitForIdle).then((ok) => {
        idleWait = undefined;
        if (ok !== false) return flush("idle");
      }).catch((error) => { failure = error; notify(); });
    }
    let last = "";
    while (!signal.aborted) {
      if (failure) throw failure;
      if (!settings().monitor) { await changed(); continue; }
      const version = revision;
      if (watcher) {
        const info = await stat(config.path).catch((error) => { if (error.code !== "ENOENT") throw error; });
        if (signal.aborted) break;
        const stamp = info ? `${info.ino}:${info.mtimeMs}:${info.size}` : "";
        if (!stamp || (stamp === last && !cursor)) { if (revision === version && !failure) await changed(); continue; }
        if (last && last !== stamp) cursor = 0;
        last = stamp;
      }
      const now = Date.now();
      let clip;
      try {
        clip = await sample(config.path, { ...executables, start: cursor, seconds: config.ms / 1000, stream: config.id, captured: now, maxImages, signal });
      } catch (error) {
        if (watcher && version !== revision) { cursor = 0; continue; }
        throw error;
      }
      if (signal.aborted) break;
      const end = cursor + clip.length;
      const next = end >= clip.total - 0.001 ? 0 : end;
      const done = Promise.withResolvers();
      let submitted = false;
      pending = async (boundary) => {
        try {
          const marker = await clip.save(put);
          if (!signal.aborted && settings().monitor) {
            const accepted = await deliver(marker, signal, "", config.send, () => settings().monitor && !signal.aborted,
              { duration: clip.length * 1000, boundary, next });
            submitted = accepted !== false;
          }
          done.resolve();
        } catch (error) { done.reject(error); }
      };
      const cancel = () => done.resolve();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        requestIdle();
        while (pending && !signal.aborted) {
          await Promise.race([changed(), done.promise]);
          if (pending) requestIdle();
          if (failure) throw failure;
        }
        await done.promise;
      } finally { signal.removeEventListener("abort", cancel); }
      if (signal.aborted) break;
      if (!submitted) { last = ""; continue; }
      cursor = next;
      if (!cursor && config.video === "watch") break;
      // A sub-second loop must not drive a fresh model request on every lap.
      const remaining = (config.video === "watch" ? clip.length * 1000 : config.ms) - (Date.now() - now);
      if (remaining > 0) await delay(remaining, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    pending = undefined;
    watcher?.close();
    signal.removeEventListener("abort", notify);
  }
}
