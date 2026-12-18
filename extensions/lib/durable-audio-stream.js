// One conversation-owned task per stream. The session document is the shared control
// surface. Raw PCM and player clocks live only for the capture's lifetime.
import { audioCommand, AUDIO_USAGE, controlStreams, streamReceipt, streamStatus } from "./audio-stream-control.js";
import { runAudioStream } from "./audio-stream.js";
import { DAEMON_SESSION_MEDIA_SYMBOL, DAEMON_SESSION_NOTICE_SYMBOL, modelSupportsAudioInput } from "./voice-audio-input.js";
import { watchedValue } from "./durable-watch.js";
import { AGENT_DOC_READ } from "./durable-voice.js";

const STREAM = { definition: {
  kind: "agent-utils.audio-stream", version: 1, scope: "session",
  initial: () => ({ streams: {}, last: null }), checkpointWhen: () => false,
} };

const INBOX = { definition: {
  kind: "pi.inbox", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ items: [] }), checkpointWhen: (value) => value.items.length === 0,
} };

export function durableAudioStream({ executables, audioModels, run = runAudioStream,
  media = () => globalThis[DAEMON_SESSION_MEDIA_SYMBOL], notice = () => globalThis[DAEMON_SESSION_NOTICE_SYMBOL],
} = {}) {
  const running = new Map();
  // These hooks run off the mutation line, before Durable drains the corresponding
  // inbox. Await the live background task's flush, not the resulting model turn.
  // Match by owner from this session's document: task ids repeat across sessions.
  async function boundary(kind, api, context) {
    if (!running.size) return;
    const doc = await api.snapshot(STREAM, context);
    await Promise.all(Object.values(doc.streams).map((entry) => {
      const live = running.get(entry.config.owner);
      if (!entry.stop && entry.monitor && live?.cid === api.conversationId) return live.buffer.flush(kind);
    }));
  }
  const hook = { task: "pi.generation", handlers: {
    afterTools: (_assistant, _results, api, context) => boundary("tools", api, context),
    onYield: (_answer, api, context) => boundary("answer", api, context),
  } };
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
    const info = (text) => { void notice()?.emit(sessionId, cid, { type: "notice", texts: [text] }).catch(() => {}); };
    const warn = (text) => info(`/audio ${task.input.label}: ${text}`);
    const liveMedia = async () => {
      const model = (await runtime.snapshot(AGENT_DOC_READ, cid, context))?.model;
      return check(model && runtime.models.getModel(model.provider, model.modelId));
    };
    let watch, config, current, reason = "stopped";
    try {
      runtime.signal.throwIfAborted();
      runtime.signal.addEventListener("abort", abort, { once: true });
      watch = await runtime.watchDoc(STREAM, context);
      current = watch.value?.streams[id];
      watch.start((event) => {
        const next = watchedValue(event)?.streams[id];
        if (!next || next.stop) abort();
        current = next;
        if (config && next && !next.stop) running.get(config.owner)?.buffer.changed();
      });
      if (current && !current.stop) {
        config = current.config;
        if (current.monitor) await liveMedia();
        const conversation = await runtime.conversation(cid, context);
        let sent = current.sent;
        if (!stop.signal.aborted) await run(config, {
          executables, warn, signal: stop.signal,
          ready: (buffer) => running.set(config.owner, { cid, buffer }),
          settings: () => ({ ...current?.config, monitor: !!current?.monitor }),
          waitForIdle: () => conversation.waitForIdle(context),
          async interrupt() {
            // Conversation.abort withdraws ordinary queued input. Don't sacrifice a
            // human message or another stream's steer to make room for this one.
            const inbox = await runtime.snapshot(INBOX, cid, context);
            if (inbox.items.length) return;
            if (!stop.signal.aborted && current?.monitor) await conversation.abort(context);
          },
          async deliver(bytes, signal, label, mode, valid, receipt) {
            const bridge = await liveMedia();
            if (signal.aborted || !current?.monitor) return;
            const stored = await bridge.put(sessionId, bytes, "audio/ogg", { temporaryAudio: true });
            const text = bridge.attachmentText({ ...stored, label: `stream-${config.id}-${sent + 1}.ogg` });
            if (signal.aborted || !valid()) return;
            await conversation.submit({ type: "input", whenBusy: mode === "queue" ? "followUp" : "steer", requestId: `audio-${config.owner}-${++sent}`,
              content: [{ type: "text", text: label }, { type: "text", text }],
            }, context);
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(STREAM);
              if (doc.streams[id]) doc.streams[id].sent = sent;
            }, context);
            if (receipt && current?.config.notice) info(streamReceipt(config.id, sent, receipt));
          },
        });
      }
    } catch (error) {
      if (runtime.signal.aborted) throw error;
      reason = `stopped: ${String(error.message || error).slice(0, 300)}`;
      warn(reason);
    } finally {
      if (config) running.delete(config.owner);
      runtime.signal.removeEventListener("abort", abort);
      await watch?.stop().catch(() => {});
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
          const status = controlStreams(config, Object.values(doc.streams), (entry) => running.get(entry.config.owner)?.buffer.head());
          if (status !== null) return status === "Audio off" && doc.last ? `${status} · ${doc.last}` : status;
          const id = await tx.createTask(task, { sessionId, label: config.id }, { ownership: { kind: "conversation" }, conversationId, background: true });
          doc.streams[String(id)] = { config, sent: 0, monitor: true, stop: false };
          return `Starting ${streamStatus(config)}`;
        }, context);
        ctx.notify(result);
      } catch (error) { ctx.notify(`/audio: ${error.message}`); }
    },
  };
  return { task, hook, command };
}
