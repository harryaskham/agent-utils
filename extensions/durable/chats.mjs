// Search over what was said (bd-571b63), for pi-daemon sessions: this chat from before it was
// compacted, and the other chats of this machine and the rest. See docs/chat-search.md.
//
// List this file in a pi-daemon profile's `extensions:`. Its two tools are not declared to the
// model: the `codemode` section names them in one line, scripts call them, and tool_search loads
// them. `/search` is the same for a person.
import { SEARCH_USAGE, runSearch } from "../lib/chat-search-command.js";
import { readFleetChat, searchFleet } from "../lib/chat-search-fleet.js";
import { execInSession } from "../lib/durable-tui-tools.js";
import { fleetHosts } from "../lib/fleet-models.js";

const string = (description) => ({ type: "string", description });
const number = (description) => ({ type: "integer", minimum: 0, description });
const answer = (value) => ({ output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value });

const MESSAGE = { entry: { type: "integer" }, role: string("user (a person, or another agent) or assistant"), at: { type: "string" } };

/** The module's parts, with the hosts and how they are asked injectable for tests. */
export function createChatSearch({ all = fleetHosts, ask, env = process.env } = {}) {
  // The conversation that asks: its session is in the variables its own commands get.
  const hereOf = async (api, context) => {
    if (api.conversationId === undefined || typeof api.env?.exec !== "function") return undefined;
    const session = (await execInSession(api.env, context, "printenv", ["PI_DAEMON_SESSION_ID"])).stdout.trim();
    return session === "" ? undefined : { session, conversation: Number(api.conversationId) };
  };
  const deps = (context) => ({ all: all({ env }), ...(ask === undefined ? {} : { ask }), signal: context?.abortSignal });

  const search = {
    name: "chats__search",
    deferred: true,
    replay: "safe",
    description: "Search the words of messages in this chat from before it was compacted, and in other chats. Best matches first, each with an excerpt; read around one with chats__read.",
    parameters: {
      type: "object",
      required: ["query"],
      additionalProperties: false,
      properties: {
        query: string('Words that must all be there, in any order. "Words in quotes" stand beside each other; word* finds its endings.'),
        where: { type: "string", enum: ["this chat", "this machine", "everywhere"], description: "Default: this machine. everywhere asks each of client.hosts over SSH, a few seconds. This chat's messages since its last compaction are left out: you still have them." },
        hosts: { type: "array", items: { type: "string" }, description: "Only these machines, by name or glob, instead of `where`." },
        session: string("Only this session."),
        role: { type: "string", enum: ["user", "assistant"], description: "Only what was written to the agent, or only its answers." },
        since: string("Only from this date on, such as 2026-12-24 or 2026-12-24T09:00Z."),
        until: string("Only before this date."),
        newest: { type: "boolean", description: "Newest first, instead of best first." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Default 10." },
      },
    },
    structuredOutputSchema: {
      type: "object",
      required: ["hits", "more"],
      properties: {
        hits: {
          type: "array",
          items: { type: "object", properties: { host: { type: "string" }, session: { type: "string" }, conversation: { type: "integer" }, ...MESSAGE, title: { type: "string" }, cwd: { type: "string" }, excerpt: { type: "string" } } },
        },
        more: { type: "boolean", description: "Whether there are more than `limit`." },
        incomplete: { type: "array", items: { type: "string" }, description: "Machines or sessions that were not searched, and why." },
      },
    },
    async execute({ where = "this machine", hosts, ...request }, api, context) {
      const here = await hereOf(api, context);
      if (where === "this chat" && hosts === undefined) {
        if (here === undefined) throw new Error("this session's own id is not known here: give `session`");
        Object.assign(request, here);
      }
      return answer(await searchFleet({ ...request, hosts: hosts ?? (where === "everywhere" ? ["*"] : undefined), ...(here === undefined ? {} : { here }) }, deps(context)));
    },
  };

  const read = {
    name: "chats__read",
    deferred: true,
    replay: "safe",
    description: "Read the messages around one that chats__search found, oldest first.",
    parameters: {
      type: "object",
      required: ["session", "entry"],
      additionalProperties: false,
      properties: {
        host: string("The hit's host. Default: this machine."),
        session: string("The hit's session."),
        entry: number("The hit's entry."),
        before: number("How many messages before it. Default 3."),
        after: number("How many after it. Default 3."),
      },
    },
    structuredOutputSchema: {
      type: "object",
      required: ["messages"],
      properties: { host: { type: "string" }, session: { type: "string" }, conversation: { type: "integer" }, title: { type: "string" }, messages: { type: "array", items: { type: "object", properties: { ...MESSAGE, text: { type: "string" } } } } },
    },
    async execute(request, _api, context) {
      return answer(await readFleetChat(request, deps(context)));
    },
  };

  return {
    extension: {
      name: "agent-utils-chats",
      namespace: { name: "chats", description: "What was said in this chat before it was compacted, and in other chats on every machine: search it, read it" },
      tools: [search, read],
    },
    commands: {
      search: {
        description: "What was said, in every chat of every machine: /search WORDS [--here] [--user] [--since 7d] [--new]",
        async run(args, ctx) {
          try {
            ctx.notify((await runSearch(args, deps())).report);
          } catch (error) {
            ctx.notify(`/search: ${error.message}\n\n\`\`\`text\n${SEARCH_USAGE}\n\`\`\``);
          }
        },
      },
    },
  };
}

export const { extension, commands } = createChatSearch();
