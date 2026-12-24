// Pi extension: the `end_quietly` tool (bd-00582a).
//
// A loop or a watcher often wakes an agent that then finds nothing to say. Every turn ended in a
// reply all the same, so Harry was shown, and read aloud, that nothing had changed (23 Dec 2026:
// "a way for agents to issue silence, maybe even with a text reason"). This tool's result ends
// the turn (`terminate`): the model is asked for no reply, so there is none to show, speak or
// send. The tool's row in the transcript says why, for whoever looks.
//
// Pi ends a turn early only when every call of the batch asks for it, so it has to be called alone.
// A new tool changes the tool list, so agents are offered it from the next Pi update
// (lib/next-tools.js). PI_END_QUIETLY_TOOL=0 leaves it out. pi-daemon sessions get it through
// durable/tools.mjs.
import { nextTools } from "./lib/next-tools.js";
import { END_QUIETLY_TOOL } from "./lib/quiet-turn.js";
import { ToolSchema } from "./lib/tool-schema.js";

const FALSE_RE = /^(0|false|off|no|disabled)$/i;

/** Registers the tool, whatever Pi runs. */
export function registerEndQuietly(pi) {
  if (FALSE_RE.test(String(process.env.PI_END_QUIETLY_TOOL ?? "").trim())) return;
  pi.registerTool({
    name: END_QUIETLY_TOOL,
    label: "End quietly",
    description:
      "End this turn without a reply, when there is nothing the user needs to know: a loop, a timer, a watch or a background job woke you, and nothing changed. " +
      "Call it alone: beside another call, or from a codemode script, the turn goes on. The user can read `why` in the transcript; it is not read aloud. " +
      "Text you write earlier in the turn is shown and may already have been read aloud, so write none in a turn you may end this way. " +
      "Never use it when something failed, finished, changed or waits for the user, or when the user or another agent expects an answer: say so instead.",
    parameters: ToolSchema.object({
      why: ToolSchema.optional(ToolSchema.string({ description: "The reason in a few words, such as \"no new mail since 12:15\"." })),
    }),
    async execute(_id, params = {}) {
      const why = String(params?.why ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
      return {
        content: [{ type: "text", text: why ? `Nothing to report: ${why.replace(/\.$/, "")}.` : "Nothing to report." }],
        details: { quiet: true, ...(why && { why }) },
        terminate: true,
      };
    },
  });
}

export default function endQuietly(pi) {
  if (nextTools("tui")) registerEndQuietly(pi);
}
