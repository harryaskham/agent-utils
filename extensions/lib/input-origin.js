// Who an input is from, said to the host as the input is submitted (pi-daemon bd-535684).
//
// Every input a module submits reaches the model as a user message. A host that shows a
// conversation (pi-daemon over AHP) shows each one by AHP's own message origin, and reads it
// from the input's entry: Durable's `conversation.submit({ type: "input", entry })`, here a
// user entry whose data names the origin. A host that does not know it places the same user
// entry and ignores the data. Nothing here imports Durable or Pi.

/** AHP's message origins for input no person typed. */
export const INPUT_ORIGINS = ["agent", "tool", "automation", "systemNotification"];

/**
 * The entry an input of that origin is placed as: `automation` for a schedule's prompt (a
 * loop, a cron, a goal's nudge), `systemNotification` for news the session is told (an answer
 * that arrived, a job's end), `agent` for another agent's message, `tool` for a prompt a tool
 * starts a conversation with.
 */
export function inputOrigin(kind) {
  if (!INPUT_ORIGINS.includes(kind)) throw new TypeError(`input origin must be one of ${INPUT_ORIGINS.join(", ")}`);
  return { kind: "pi.user", data: { origin: { kind } } };
}
