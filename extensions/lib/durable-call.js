// Optional pi-daemon call scope. The daemon owns admission, including already queued
// work. Waiting here *also* means a long call costs a periodic task just one tick.
// Never infer a call from the presence of a client, a microphone or a TTS override.
const bridge = () => globalThis[Symbol.for("pi-daemon.call")];

/** In the transaction that changes the voice document. A stale task cannot close a replacement. */
export async function setCallScope(tx, call, active) {
  if (call.kind !== "call" || call.conversationId == null) return;
  await bridge()?.set?.(tx, {
    conversationId: call.conversationId, taskId: String(call.taskId), active,
    thinkingLevel: call.thinkingLevel === "inherit" ? undefined : call.thinkingLevel,
  });
}

export function waitForCallEnd(runtime, context) {
  return bridge()?.wait?.(runtime, context);
}

export function callActive(tx, conversationId) {
  return bridge()?.active?.(tx, conversationId);
}

// A call can start between waiting and submit. Keep the original request ID and
// origin through the daemon's admission check; voice input itself never comes here.
export function submitBackground(runtime, conversation, draft, context) {
  const host = bridge();
  return host?.submit ? host.submit(runtime, conversation, draft, context) : conversation.submit(draft, context);
}
