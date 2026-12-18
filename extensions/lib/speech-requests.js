// Session-owned request lifetimes. A shared local player may need serialized
// access; remote playback daemons still own their queue order and output.
export function speechReplacesPrevious(options = {}) {
  return options.provider !== "daemon" || options.playback === "local" || options.interrupt === true;
}

export function createSpeechRequests({ interruptPlayback = () => {}, maxPending = 64 } = {}) {
  const active = new Set();
  let latest = null;
  // The insertion order is the order callers asked to speak, even if a later
  // mute check finishes first. Only local controllers sharing one player opt in.
  const firstLocal = () => {
    for (const r of active) if (r.serial && !r.controller.signal.aborted) return r;
  };
  const cancel = ({ kind } = {}, reason = "stopped") => {
    const pending = [...active].filter(request => !kind || request.kind === kind);
    for (const request of pending) {
      request.reason ??= reason;
      request.controller.abort();
      try { request.cancelOwner?.(); } catch {}
    }
    if (!kind) { try { interruptPlayback(); } catch {} }
    return Promise.all(pending.map(request => request.done));
  };
  return {
    start(options = {}, { replace = speechReplacesPrevious(options), serial = false, preparing = false, urgent = false } = {}) {
      if (replace) void cancel({}, "replaced");
      if (active.size >= maxPending) throw new Error("speech: too many pending requests; stop speech or wait for earlier lines to finish");
      const controller = new AbortController();
      let resolve;
      const request = { controller, serial, cancelOwner: options.cancelOwner, kind: options.speechKind ?? String(options.streamName || "").replace(/^\//, ""), done: new Promise(done => { resolve = done; }) };
      // A model edit can take seconds. Reserve the local player's place for an
      // urgent line ahead of unfinished edits, never ahead of a playing line.
      request.preparing = preparing;
      const local = urgent && serial ? [...active] : [];
      const at = local.findIndex(r => r.serial && r.preparing);
      active.add(request);
      if (at >= 0) for (const r of local.slice(at)) { active.delete(r); active.add(r); }
      latest = request;
      return {
        signal: controller.signal,
        isLatest: () => latest === request,
        get stopReason() { return request.reason; },
        // A stopped or muted line must be able to leave the middle immediately,
        // without waiting for an unrelated kind or letting its successor jump ahead.
        async waitTurn(signal) {
          request.preparing = false;
          if (!serial || signal.aborted || firstLocal() === request) return;
          await new Promise(wake => {
            request.wake = wake;
            signal.addEventListener("abort", wake, { once: true });
          });
          signal.removeEventListener("abort", request.wake);
          delete request.wake;
        },
        finish() {
          active.delete(request);
          resolve();
          if (serial) firstLocal()?.wake?.();
        },
      };
    },
    cancel,
    get size() { return active.size; },
  };
}
