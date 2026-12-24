import { randomUUID } from "node:crypto";
import { audioCommand, controlStreams, streamReceipt, streamStatus } from "./audio-stream-control.js";
import { runVideo, localVideoPut, videoCommand } from "./video-watch.js";
import { supportsVideoInput } from "./video.js";
import { runAudioStream } from "./audio-stream.js";
import { localAudioMarkerText, modelSupportsAudioInput } from "./voice-audio-input.js";

export function localAudioStream(pi, models, getStore, run = runAudioStream, video = false) {
  const kind = video ? "video" : "audio";
  const streams = new Set();
  const flush = async (boundary) => {
    await Promise.all([...streams].map((entry) => entry.buffer?.flush(boundary)));
  };
  pi.on?.("turn_end", (event) => flush(event.message?.content?.some?.((c) => c.type === "toolCall") ? "tools" : "answer"));
  pi.on?.("agent_end", () => flush("idle"));
  const stop = async (entries = [...streams]) => {
    for (const entry of entries) entry.controller.abort();
    await Promise.all(entries.map((entry) => entry.done));
  };
  return {
    stop,
    async handler(args, ctx) {
      const notify = (text, level = "info") => ctx.ui.notify(text, level);
      try {
        // In pi-client the worker owns the streams even across pane changes.
        if (ctx.chord?.call) {
          await ctx.chord.call("conversation.submit", { requestId: `${kind}-${randomUUID()}`, content: `/${kind} ${args}` });
          return;
        }
        const config = (video ? videoCommand : audioCommand)(args, { cwd: ctx.cwd, agent: pi.getSessionName?.() || ctx.sessionManager?.getSessionId?.() });
        const check = () => {
          if (video && !(ctx.model && supportsVideoInput(ctx.model))) throw new Error("Watching needs GPT-6.3 Astra: this model takes no video");
          if (!modelSupportsAudioInput(ctx.model, models)) throw new Error("Select a native audio model such as gpt-6.3-astra first");
        };
        if (["stream", "loop", "resume"].includes(config.action)) check();
        const status = controlStreams(config, [...streams], (entry) => entry.buffer?.head());
        if (status !== null) {
          await stop([...streams].filter((entry) => entry.stop));
          for (const entry of streams) entry.buffer?.changed();
          return notify(video && status === "Audio off" ? "Video off" : status);
        }
        const state = { config, controller: new AbortController(), sent: 0, monitor: true, stop: false };
        streams.add(state);
        const warn = (text) => notify(`/${kind} ${config.id}: ${text}`, "warning");
        state.done = (video ? runVideo : run)(config, {
          ...(video ? { put: localVideoPut(getStore(ctx)) } : {}),
          signal: state.controller.signal, warn,
          ready(buffer) { state.buffer = buffer; notify(streamStatus(config)); },
          settings: () => ({ ...config, monitor: state.monitor }),
          waitForIdle: () => ctx.isIdle(),
          async interrupt() {
            if (!ctx.isIdle() && !ctx.hasPendingMessages?.()) {
              ctx.abort();
              await ctx.waitForIdle();
            }
          },
          async deliver(bytes, signal, label, mode, valid, receipt) {
            check();
            const text = video ? bytes : localAudioMarkerText({
              ...await getStore(ctx).put(bytes, "audio/ogg"), label: `stream-${config.id}-${state.sent + 1}.ogg`,
            });
            if (signal.aborted || !valid()) return false;
            const content = video ? [{ type: "text", text }] : [{ type: "text", text: label }, { type: "text", text }];
            await pi.sendUserMessage(content, { deliverAs: mode === "queue" ? "followUp" : "steer" });
            state.sent++;
            if (receipt && config.notice) notify(streamReceipt(config.id, state.sent, receipt, kind));
          },
        }).catch((error) => warn(`stopped: ${error.message}`)).finally(() => streams.delete(state));
      } catch (error) { notify(`/${kind}: ${error.message}`, "warning"); }
    },
  };
}
