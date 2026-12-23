// The live call in the session's UI slots, for clients that follow a session over AHP and see none
// of its documents: Culture on a phone draws its call controls from it (paratenic bd-d42bbb).
//
// `call` = { kind: "call", mode, phase, muted, open?, alias?, startedAt, error? }, in the slots of
// docs/design/session-ui-slots.md. It is written in the same transaction as the voice document, so
// it is there from a call's first commit to its last, however it ends. Only for /call, not for
// dictation, and with none of what was heard.
import { VOICE_DOC } from "./voice-doc.js";

/** pi-daemon's session UI document. The host's `ui.set` is not within a task's reach, so the stamp is made here. */
export const UI_DOC = {
  definition: {
    kind: "pi.ui", version: 1, scope: "session",
    initial: () => ({ slots: {}, rev: 0 }),
    checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
  },
};
export const CALL_SLOT = "call";
export const CALL_SLOT_OWNER = "agent-utils/voice";

/** What clients see of `call` (the voice document's), or null for none and for dictation. */
export function callSlot(call) {
  if (!call || call.end || call.kind !== "call") return null;
  const alias = call.overlay?.alias;
  return {
    kind: "call",
    mode: call.mode === "ptt" ? "ptt" : "vad",
    phase: String(call.muted ? "muted" : call.phase ?? "listening"),
    muted: call.muted === true,
    ...(typeof call.open === "boolean" ? { open: call.open } : {}),
    ...(typeof alias === "string" ? { alias } : {}),
    startedAt: call.startedAt,
    ...(call.error ? { error: String(call.error).slice(0, 240) } : {}),
  };
}

const said = ({ owner, rev, updatedAt, ...slot }) => JSON.stringify(Object.entries(slot).sort(([a], [b]) => (a < b ? -1 : 1)));

/** `commit`, whose transactions leave the slot as the call then is. */
export function showingCall(commit, { now = () => Date.now() } = {}) {
  return (change, ...rest) => commit(async (tx, ...more) => {
    const result = await change(tx, ...more);
    const next = callSlot((await tx.doc(VOICE_DOC)).call);
    const ui = await tx.doc(UI_DOC);
    const shown = ui.slots[CALL_SLOT];
    if (shown && shown.owner !== CALL_SLOT_OWNER) return result;
    if (next === null) {
      if (shown) { ui.rev += 1; delete ui.slots[CALL_SLOT]; }
    } else if (!shown || said(shown) !== said(next)) {
      ui.rev += 1;
      ui.slots[CALL_SLOT] = { ...next, owner: CALL_SLOT_OWNER, rev: ui.rev, updatedAt: new Date(now()).toISOString() };
    }
    return result;
  }, ...rest);
}
