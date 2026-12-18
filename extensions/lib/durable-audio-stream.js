// One conversation-owned task per stream. The session document is the shared control
// surface. The process only holds the running players' read-only Pulse clock probes.
import { audioCommand, AUDIO_USAGE, controlStreams, streamStatus } from "./audio-stream-control.js";
import { runAudioStream } from "./audio-stream.js";
import { DAEMON_SESSION_MEDIA_SYMBOL, DAEMON_SESSION_NOTICE_SYMBOL, modelSupportsAudioInput } from "./voice-audio-input.js";
import { watchedValue } from "./durable-watch.js";
import { AGENT_DOC_READ } from "./durable-voice.js";

const STREAM = { definition: {
  kind: "agent-utils.audio-stream", version: 1, scope: "session",
  initial: () => ({ streams: {}, last: null }), checkpointWhen: () => false,
} };

export function durableAudioStream({ executables, audioModels, run = runAudioStream,
  media = () => globalThis[DAEMON_SESSION_MEDIA_SYMBOL], notice = () => globalThis[DAEMON_SESSION_NOTICE_SYMBOL],
} = {}) {
  const clocks = new Map();
  function check(model) {
    const bridge = media();
    if (!bridge?.put) throw new Error("Native audio requires pi-daemon session media");
    if (!(model && (bridge.supportsAudio?.(model) ?? modelSupportsAudioInput(model, audioModels)))) throw new Error("Select a native audio model such as gpt-6.3-astra first");
    return bridge;
  }
  const finish = (runtime, context, reason) => runtime.commit(async (tx) => {
    const doc = await tx.doc(STREAM);
    const id = String(runtime.taskId);
    const entry = doc.streams[id];
    if (entry) {
      doc.last = `${entry.config.id} ${reason} · ${entry.sent} sent`;
      delete doc.streams[id];
    }
    return { status: "terminal", outcome: { status: "completed", result: { reason } } };
  }, context);

  async function live(task, runtime, context) {
    const { sessionId } = task.input;
    const id = String(runtime.taskId), cid = runtime.conversationId;
    const stop = new AbortController();
    const abort = () => stop.abort();
    const warn = (text) => { void notice()?.emit(sessionId, cid, { type: "notice", texts: [`/audio ${task.input.label}: ${text}`] }).catch(() => {}); };
    const liveMedia = async () => {
      const model = (await runtime.snapshot(AGENT_DOC_READ, cid, context))?.model;
      return check(model && runtime.models.getModel(model.provider, model.modelId));
    };
    let watch, queued, config, current, reason = "stopped";
    try {
      runtime.signal.throwIfAborted();
      runtime.signal.addEventListener("abort", abort, { once: true });
      watch = await runtime.watchDoc(STREAM, context);
      current = watch.value?.streams[id];
      watch.start((event) => {
        const next = watchedValue(event)?.streams[id];
        if (!next || next.stop) abort();
        if (current?.monitor && !next?.monitor) void queued?.abort(context).catch(() => {});
        current = next;
      });
      if (current && !current.stop) {
        config = current.config;
        if (current.monitor) await liveMedia();
        const conversation = await runtime.conversation(cid, context);
        let sent = current.sent;
        if (!stop.signal.aborted) await run(config, {
          executables, warn, signal: stop.signal,
          ready: (head) => clocks.set(config.owner, head),
          settings: () => ({ monitor: !!current?.monitor, ms: current?.config.ms ?? config.ms }),
          async deliver(bytes, signal, label) {
            const bridge = await liveMedia();
            if (signal.aborted || !current?.monitor) return;
            const stored = await bridge.put(sessionId, bytes, "audio/ogg");
            const text = bridge.attachmentText({ ...stored, label: `stream-${config.id}-${sent + 1}.ogg` });
            // Submission.abort only withdraws this task's unplaced steer. It never interrupts
            // the agent, or touches a human's steering or another stream.
            await queued?.abort(context);
            if (signal.aborted || !current?.monitor) return;
            queued = await conversation.submit({ type: "input", whenBusy: "steer", requestId: `audio-${config.owner}-${++sent}`,
              content: [{ type: "text", text: label }, { type: "text", text }],
            }, context);
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(STREAM);
              if (doc.streams[id]) doc.streams[id].sent = sent;
            }, context);
          },
        });
      }
    } catch (error) {
      if (runtime.signal.aborted) throw error;
      reason = `stopped: ${String(error.message || error).slice(0, 300)}`;
      warn(reason);
    } finally {
      if (config) clocks.delete(config.owner);
      runtime.signal.removeEventListener("abort", abort);
      await watch?.stop().catch(() => {});
      await queued?.abort(context).catch(() => {});
    }
    if (!runtime.signal.aborted) await finish(runtime, context, reason);
  }
  const task = { definition: {
    name: STREAM.definition.kind, version: 1, initial: () => ({ phase: "live" }), phases: { live },
    abort: (_task, runtime, context) => finish(runtime, context, "aborted"),
  } };
  const command = {
    description: `Native music input. ${AUDIO_USAGE}`,
    async run(args, ctx) {
      ctx.keep?.(false);
      try {
        const { sessionId, conversationId, harness, context } = ctx;
        const config = audioCommand(args, { cwd: ctx.cwd, agent: await ctx.getSessionName?.() || sessionId });
        if (["stream", "loop", "resume"].includes(config.action)) {
          const model = (await harness.snapshot(AGENT_DOC_READ, conversationId, context))?.model;
          check(model && (ctx.modelRegistry?.find(model.provider, model.modelId) ?? model));
        }
        const result = await harness.commit(async (tx) => {
          const doc = await tx.doc(STREAM);
          const status = controlStreams(config, Object.values(doc.streams), (entry) => clocks.get(entry.config.owner)?.());
          if (status !== null) return status === "Audio off" && doc.last ? `${status} · ${doc.last}` : status;
          const id = await tx.createTask(task, { sessionId, label: config.id }, { ownership: { kind: "conversation" }, conversationId, background: true });
          doc.streams[String(id)] = { config, sent: 0, monitor: true, stop: false };
          return `Starting ${streamStatus(config)}`;
        }, context);
        ctx.notify(result);
      } catch (error) { ctx.notify(`/audio: ${error.message}`); }
    },
  };
  return { task, command };
}
