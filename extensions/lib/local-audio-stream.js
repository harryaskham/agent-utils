import { randomUUID } from "node:crypto";
import { audioCommand, controlStreams, streamReceipt, streamStatus } from "./audio-stream-control.js";
import { runAudioStream } from "./audio-stream.js";
import { localAudioMarkerText, modelSupportsAudioInput } from "./voice-audio-input.js";

export function localAudioStream(pi, models, getStore, run = runAudioStream) {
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
          await ctx.chord.call("conversation.submit", { requestId: `audio-${randomUUID()}`, content: `/audio ${args}` });
          return;
        }
        const config = audioCommand(args, { cwd: ctx.cwd, agent: pi.getSessionName?.() || ctx.sessionManager?.getSessionId?.() });
        const check = () => {
          if (!modelSupportsAudioInput(ctx.model, models)) throw new Error("Select a native audio model such as gpt-6.3-astra first");
        };
        if (["stream", "loop", "resume"].includes(config.action)) check();
        const status = controlStreams(config, [...streams], (entry) => entry.buffer?.head());
        if (status !== null) {
          await stop([...streams].filter((entry) => entry.stop));
          for (const entry of streams) entry.buffer?.changed();
          return notify(status);
        }
        const state = { config, controller: new AbortController(), sent: 0, monitor: true, stop: false };
        streams.add(state);
        const warn = (text) => notify(`/audio ${config.id}: ${text}`, "warning");
        state.done = run(config, {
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
            const stored = await getStore(ctx).put(bytes, "audio/ogg");
            if (signal.aborted || !valid()) return;
            const text = localAudioMarkerText({ ...stored, label: `stream-${config.id}-${++state.sent}.ogg` });
            await pi.sendUserMessage([{ type: "text", text: label }, { type: "text", text }], { deliverAs: mode === "queue" ? "followUp" : "steer" });
            if (receipt && config.notice) notify(streamReceipt(config.id, state.sent, receipt));
          },
        }).catch((error) => warn(`stopped: ${error.message}`)).finally(() => streams.delete(state));
      } catch (error) { notify(`/audio: ${error.message}`, "warning"); }
    },
  };
}
