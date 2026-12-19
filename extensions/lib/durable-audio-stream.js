// One conversation-owned task per stream. The session document is the shared control
// surface. Raw PCM and player clocks live only for the capture's lifetime.
import { audioCommand, AUDIO_USAGE, controlStreams, streamReceipt, streamStatus } from "./audio-stream-control.js";
import { runVideo, videoCommand, VIDEO_USAGE } from "./video-watch.js";
import { runAudioStream } from "./audio-stream.js";
import { DAEMON_SESSION_MEDIA_SYMBOL, DAEMON_SESSION_NOTICE_SYMBOL, modelSupportsAudioInput } from "./voice-audio-input.js";
import { watchedValue } from "./durable-watch.js";
import { AGENT_DOC_READ } from "./durable-voice.js";

const AUDIO_STREAM = { definition: {
  kind: "agent-utils.audio-stream", version: 1, scope: "session",
  initial: () => ({ streams: {}, last: null }), checkpointWhen: () => false,
} };

const INBOX = { definition: {
  kind: "pi.inbox", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ items: [] }), checkpointWhen: (value) => value.items.length === 0,
} };

export function durableAudioStream({ executables, audioModels, video = false, run = video ? runVideo : runAudioStream,
  media = () => globalThis[DAEMON_SESSION_MEDIA_SYMBOL], notice = () => globalThis[DAEMON_SESSION_NOTICE_SYMBOL],
} = {}) {
  const STREAM = video ? { definition: { ...AUDIO_STREAM.definition, kind: "agent-utils.video-stream" } } : AUDIO_STREAM;
  const kind = video ? "video" : "audio";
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
    if (video && (!bridge?.video || !model?.input?.includes("image"))) throw new Error("Watching needs a video-aware daemon and an image + audio model");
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
    const warn = (text) => info(`/${kind} ${task.input.label}: ${text}`);
    let maxImages;
    const liveMedia = async () => {
      const model = (await runtime.snapshot(AGENT_DOC_READ, cid, context))?.model;
      const selected = model && runtime.models.getModel(model.provider, model.modelId);
      maxImages = selected?.inputLimits?.images?.maxPerRequest;
      return check(selected);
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
        if (current.monitor || video) await liveMedia();
        const conversation = await runtime.conversation(cid, context);
        let sent = current.sent;
        if (!stop.signal.aborted) await run(config, {
          executables, warn, signal: stop.signal, position: current.position, maxImages,
          async put(bytes, mime) {
            const bridge = await liveMedia();
            const { uri, size } = await bridge.put(sessionId, bytes, mime, mime === "image/jpeg" ? { temporaryVideo: true } : { temporaryAudio: true });
            return { uri, size };
          },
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
            if (signal.aborted || !current?.monitor) return false;
            const text = video ? bytes : bridge.attachmentText({
              ...await bridge.put(sessionId, bytes, "audio/ogg", { temporaryAudio: true }), label: `stream-${config.id}-${sent + 1}.ogg`,
            });
            if (signal.aborted || !valid()) return false;
            await conversation.submit({ type: "input", whenBusy: mode === "queue" ? "followUp" : "steer", requestId: `${kind}-${config.owner}-${++sent}`,
              content: video ? [{ type: "text", text }] : [{ type: "text", text: label }, { type: "text", text }],
            }, context);
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(STREAM);
              if (doc.streams[id]) {
                doc.streams[id].sent = sent;
                if (video) doc.streams[id].position = receipt.next;
              }
            }, context);
            if (receipt && current?.config.notice) info(streamReceipt(config.id, sent, receipt, kind));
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
    description: video ? VIDEO_USAGE : `Native music input. ${AUDIO_USAGE}`,
    async run(args, ctx) {
      ctx.keep?.(false);
      try {
        const { sessionId, conversationId, harness, context } = ctx;
        const config = (video ? videoCommand : audioCommand)(args, { cwd: ctx.cwd, agent: await ctx.getSessionName?.() || sessionId });
        if (["stream", "loop", "resume"].includes(config.action)) {
          const model = (await harness.snapshot(AGENT_DOC_READ, conversationId, context))?.model;
          check(model && (ctx.modelRegistry?.find(model.provider, model.modelId) ?? model));
        }
        const result = await harness.commit(async (tx) => {
          const doc = await tx.doc(STREAM);
          const status = controlStreams(config, Object.values(doc.streams), (entry) => running.get(entry.config.owner)?.buffer.head());
          if (status !== null) {
            if (status !== "Audio off") return status;
            return [video ? "Video off" : "Audio off", doc.last].filter(Boolean).join(" · ");
          }
          const id = await tx.createTask(task, { sessionId, label: config.id }, { ownership: { kind: "conversation" }, conversationId, background: true });
          doc.streams[String(id)] = { config, sent: 0, monitor: true, stop: false };
          return `Starting ${streamStatus(config)}`;
        }, context);
        ctx.notify(result);
      } catch (error) { ctx.notify(`/${kind}: ${error.message}`); }
    },
  };
  return { task, hook, command };
}
