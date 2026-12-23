// A turn an agent ended with nothing to report (bd-00582a): what `end_quietly` is called, and how
// speech tells such an ending. Shared by the tool, Pi's /tts and pi-daemon's.

/** The tool an agent ends a turn with when there is nothing to say. */
export const END_QUIETLY_TOOL = "end_quietly";

/** Whether a reply's tool calls (`{ name }`) only end the turn quietly: nothing of it is spoken. */
export function endsQuietly(calls) {
  return Array.isArray(calls) && calls.length > 0 && calls.every((call) => call?.name === END_QUIETLY_TOOL);
}
